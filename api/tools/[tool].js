// Tavus PAL tool calls: one function, routed by the last path segment. Closing PAL:
// lookup-deal, evaluate-terms, prepare-deposit-invoice (send-invoice). Discovery PAL: lookup-prospect.
import * as dealsDb from "../../lib/deals-db.js";
import { readToolArgs, verifyToolBearer } from "../../lib/tool-auth.js";
import { evaluateDealTerms } from "../../lib/deal-math.js";
import { createDraftInvoice } from "../../lib/invoice.js";
import { sendAlert } from "../../lib/alert.js";
import Stripe from "stripe";
import { findMatchingEvent } from "../../lib/draft.js";
import { buildDealBrief } from "../../lib/deal-brief.js";
import { getSession as defaultGetSession } from "../../lib/db.js";
import { createGoogleClient, googleConfigured } from "../../lib/google.js";
import * as researchDb from "../../lib/research-db.js";
import { bookingFacts } from "../../lib/booking.js";
import { formatProspectBrief, formatCall1Facts } from "../../lib/prospect-brief.js";

const json = (body, status = 200) => Response.json(body, { status });
const DEAL_ID = /^deal-[0-9a-f]{8}$/;
const NOT_FOUND = { found: false, message: "No open deal matched. Ask for the email address the proposal was sent to." };
const lc = (s) => String(s || "").trim().toLowerCase();

const NO_BACKGROUND = "No background available; run discovery as usual.";

// The booking happening now that this PAL was invited to (Tavus runs one conversation at a time):
// one that has started and not ended wins over a nearer start, so a late join on back-to-back
// bookings never gets the next prospect's details.
async function bookingInProgress(google, palEmail, at) {
  const pal = lc(palEmail);
  if (!google || !pal) return null;
  const events = await google.listEventsAround(at, 30);
  const t = at.getTime();
  const running = (events || []).find((ev) => {
    const start = Date.parse(ev?.start?.dateTime);
    const end = Date.parse(ev?.end?.dateTime);
    return start <= t && t < end && (ev.attendees || []).some((a) => lc(a.email) === pal);
  });
  return running || findMatchingEvent(events, pal, at, 30);
}

// The closing booking in progress names the prospect: the first guest who is not the owner,
// a room, or the PAL and has an open deal.
async function dealFromCalendar(google, db, closerEmail, at) {
  const closer = lc(closerEmail);
  const event = await bookingInProgress(google, closer, at);
  for (const a of event?.attendees || []) {
    const email = lc(a.email);
    if (a.self || a.resource || !email || email === closer) continue;
    const deal = await db.findOpenDealByEmail(email);
    if (deal) return deal;
  }
  return null;
}

// Speech often adds or drops a dot, hyphen or space in an address ("common ground dot bio dot com").
// Every letter and digit must still match, and only one prospect may fit.
async function dealFromSpokenEmail(db, spoken) {
  const key = lc(spoken).replace(/[^a-z0-9@]/g, "");
  if (!/^[a-z0-9]+@[a-z0-9]+$/.test(key) || !db.findOpenDealsByEmailKey) return null;
  const deals = await db.findOpenDealsByEmailKey(key);
  return new Set(deals.map((d) => lc(d.prospect_email))).size === 1 ? deals[0] : null;
}

// Built per call so a missing key fails that call only, never module load.
async function defaultSendInvoice(deal, args) {
  const env = process.env;
  if (!env.STRIPE_SECRET_KEY) return { ok: false, error: "Invoicing is not configured; the team will follow up." };
  const draft = createDraftInvoice({ db: dealsDb, stripe: new Stripe(env.STRIPE_SECRET_KEY), alert: (m) => sendAlert(m, { env }), env });
  return draft(deal, args);
}

export function createToolsHandler({
  db = dealsDb,
  sendInvoice = defaultSendInvoice,
  env = () => process.env,
  google = googleConfigured() ? createGoogleClient() : null,
  now = () => new Date(),
  research = researchDb,
} = {}) {
  const logSoft = (what, err) => console.error(`[tools] ${what}: ${String(err?.message || err).slice(0, 200)}`);

  // Discovery PAL: the prospect's booking answers plus unverified research, for the call happening now.
  async function lookupProspect() {
    const palEmail = env().DISCOVERY_PAL_INVITE_EMAIL;
    let event = null;
    try {
      event = await bookingInProgress(google, palEmail, now());
    } catch (err) {
      logSoft("calendar lookup failed", err);
    }
    if (!event) return json({ found: false, brief: NO_BACKGROUND });
    const facts = bookingFacts(event, palEmail);
    let row = null;
    try {
      row = (await research.getResearch(facts.eventId)) || (facts.guestEmail ? await research.findFreshBriefByEmail(facts.guestEmail) : null);
    } catch (err) {
      logSoft("research lookup failed", err);
    }
    const brief = formatProspectBrief(row?.brief || null, facts);
    return json(brief ? { found: true, brief } : { found: false, brief: NO_BACKGROUND });
  }
  // Order: exact deal id → the closing booking in progress → the spoken email, exact
  // first, then ignoring punctuation. Never a fuzzy company search.
  async function lookup(args) {
    const q = String(args.query || "").trim().replace(/^\{.*\}$/, "");
    let deal = null;
    let source = null;
    if (DEAL_ID.test(q)) {
      deal = await db.getDeal(q);
      source = "deal_id";
    } else {
      try {
        deal = await dealFromCalendar(google, db, env().CLOSING_PAL_INVITE_EMAIL, now());
        if (deal) source = "calendar";
      } catch (err) {
        console.error(`[tools] calendar lookup failed: ${String(err?.message || err).slice(0, 200)}`);
      }
      if (!deal && q.includes("@")) {
        deal = await db.findOpenDealByEmail(q.toLowerCase());
        source = "email";
        if (!deal) {
          deal = await dealFromSpokenEmail(db, q);
          source = "spoken_email";
        }
      }
    }
    if (!dealsDb.isOpenDeal(deal)) return json(NOT_FOUND);
    // The approved proposal's scope, phases and ROI, so the PAL never has to invent them.
    let brief = "";
    try {
      const session = deal.discovery_conversation_id ? await (db.getSession || defaultGetSession)(deal.discovery_conversation_id) : null;
      brief = buildDealBrief(session?.proposal_json, session?.roi_metrics);
      // What the prospect said on Call 1, then unverified research on them.
      const call1 = formatCall1Facts(session?.objectives);
      let prospect = "";
      try {
        const row = deal.prospect_email ? await research.findFreshBriefByEmail(deal.prospect_email) : null;
        prospect = formatProspectBrief(row?.brief, null, { maxChars: 1200 });
      } catch (err) {
        logSoft(`research unavailable for ${deal.deal_id}`, err);
      }
      brief = [brief, call1, prospect].filter(Boolean).join("\n\n");
    } catch (err) {
      logSoft(`proposal brief unavailable for ${deal.deal_id}`, err);
    }
    return json({
      brief,
      found: true, source, deal_id: deal.deal_id, company_name: deal.company_name, prospect_name: deal.prospect_name,
      prospect_email: deal.prospect_email, proposal_summary: deal.proposal_summary,
      standard_offer: evaluateDealTerms(deal, { discount_pct: 0, drop_optional_phase: false }),
      rules: { max_discount_pct: deal.max_discount_pct, deposit_pct: deal.deposit_pct, net_days: deal.invoice_net_days },
    });
  }

  async function evaluate(args) {
    const deal = await db.getDeal(args.deal_id);
    if (!deal) return json({ approved: false, error: "Deal not found." }, 404);
    if (!dealsDb.isOpenDeal(deal)) return json({ approved: false, error: "Deal is not open" });
    const result = evaluateDealTerms(deal, args);
    await db.markNegotiating(deal.deal_id);
    return json(result);
  }

  async function invoice(args) {
    const deal = await db.getDeal(args.deal_id);
    if (!deal) return json({ ok: false, error: "Deal not found." }, 404);
    return json(await sendInvoice(deal, args));
  }

  const routes = { "lookup-prospect": lookupProspect, "lookup-deal": lookup, "evaluate-terms": evaluate, "send-invoice": invoice, "prepare-deposit-invoice": invoice };

  return async function POST(request) {
    if (!verifyToolBearer(request, env())) return json({ error: "Unauthorized" }, 401);
    // Vercel may pass the dynamic segment as ?tool= instead of in the path.
    const url = new URL(request.url);
    const name = url.searchParams.get("tool") || url.pathname.split("/").filter(Boolean).pop();
    const route = routes[name];
    if (!route) return json({ error: "Unknown tool" }, 404);
    return route(await readToolArgs(request));
  };
}

export const POST = createToolsHandler();
