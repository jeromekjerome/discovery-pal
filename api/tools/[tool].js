// Tavus PAL tool calls for the closing PAL: one function, routed by the last path segment
// (/api/tools/lookup-deal, /api/tools/evaluate-terms, /api/tools/send-invoice).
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

const json = (body, status = 200) => Response.json(body, { status });
const DEAL_ID = /^deal-[0-9a-f]{8}$/;
const NOT_FOUND = { found: false, message: "No open deal matched. Ask for the email address the proposal was sent to." };
const lc = (s) => String(s || "").trim().toLowerCase();

// The closing booking happening now (Tavus runs one conversation at a time) names the prospect:
// the first guest who is not the owner, a room, or the PAL and has an open deal.
async function dealFromCalendar(google, db, closerEmail, at) {
  const closer = lc(closerEmail);
  if (!google || !closer) return null;
  const event = findMatchingEvent(await google.listEventsAround(at, 30), closer, at, 30);
  for (const a of event?.attendees || []) {
    const email = lc(a.email);
    if (a.self || a.resource || !email || email === closer) continue;
    const deal = await db.findOpenDealByEmail(email);
    if (deal) return deal;
  }
  return null;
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
} = {}) {
  // Order: exact deal id → the closing booking in progress → the exact spoken email.
  // Never a fuzzy company search.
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
      }
    }
    if (!dealsDb.isOpenDeal(deal)) return json(NOT_FOUND);
    // The approved proposal's scope, phases and ROI, so the PAL never has to invent them.
    let brief = "";
    try {
      const session = deal.discovery_conversation_id ? await (db.getSession || defaultGetSession)(deal.discovery_conversation_id) : null;
      brief = buildDealBrief(session?.proposal_json, session?.roi_metrics);
    } catch (err) {
      console.error(`[tools] proposal brief unavailable for ${deal.deal_id}: ${String(err?.message || err).slice(0, 200)}`);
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

  const routes = { "lookup-deal": lookup, "evaluate-terms": evaluate, "send-invoice": invoice, "prepare-deposit-invoice": invoice };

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
