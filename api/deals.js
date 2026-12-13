// Owner-only deals API: create a deal from a discovery proposal, list/read deals,
// and start a closing call (POST ?action=start-closing).
import crypto from "node:crypto";
import { getSession } from "../lib/db.js";
import * as dealsDb from "../lib/deals-db.js";
import { evaluateDealTerms } from "../lib/deal-math.js";
import { buildDealBrief } from "../lib/deal-brief.js";
import { formatProspectBrief, formatCall1Facts } from "../lib/prospect-brief.js";
import { findFreshBriefByEmail } from "../lib/research-db.js";
import { ownerTokenOk, conversationProperties, meetingUrlRefused, isBusyRefusal, BUSY_MESSAGE } from "../lib/limits.js";

const json = (body, status = 200) => Response.json(body, { status });
const usd = (n) => `$${Number(n).toLocaleString("en-US")}`;

class TavusError extends Error {
  constructor(status, text) {
    super(`Tavus error (${status})`);
    this.status = status;
    this.text = text;
  }
}

async function defaultStartTavus(body, env = process.env) {
  const res = await fetch("https://tavusapi.com/v2/conversations", {
    method: "POST",
    headers: { "x-api-key": env.TAVUS_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new TavusError(res.status, text);
  return JSON.parse(text);
}

function closingContext(d, session, research) {
  const base = evaluateDealTerms(d, { discount_pct: 0, drop_optional_phase: false });
  const brief = buildDealBrief(session?.proposal_json, session?.roi_metrics);
  return [
    `Deal ID: ${d.deal_id} | Company: ${d.company_name} | Prospect: ${d.prospect_name || "Client"} | Email: ${d.prospect_email || "confirm on call"}`,
    `Approved Proposal: ${d.proposal_summary}`,
    `Standard Offer: ${usd(base.final_total_usd)} total | ${base.deposit_pct}% deposit: ${usd(base.deposit_usd)} (Net ${base.net_days}) | Milestones: ${JSON.stringify(base.milestones)}`,
    d.optional_phase_name ? `Droppable Optional Phase: ${d.optional_phase_name} (${usd(d.optional_phase_price_usd)})` : "No optional phase to drop.",
    `Limits: Max ${d.max_discount_pct}% discount, min ${d.deposit_pct}% deposit, Net ${d.invoice_net_days}. Always call evaluate_deal_terms before quoting adjusted pricing.`,
    brief,
    formatCall1Facts(session?.objectives),
    formatProspectBrief(research?.brief, null, { maxChars: 1200 }),
  ].filter(Boolean).join("\n");
}

export function createDealsHandler({
  db = dealsDb,
  getSession: loadSession = getSession,
  findResearchByEmail = findFreshBriefByEmail,
  startTavus,
  env = () => process.env,
} = {}) {
  async function createDeal(body) {
    const convId = String(body.discovery_conversation_id || "").trim();
    if (!convId) return json({ error: "discovery_conversation_id required" }, 400);
    const session = await loadSession(convId);
    if (!session?.proposal_json) return json({ error: "No discovery proposal for that session" }, 409);
    const company = String(body.company_name || "").trim();
    if (!company) return json({ error: "company_name required" }, 400);
    const listPrice = Number(body.list_price_usd ?? session.roi_metrics?.metrics?.estimated_build_cost_usd);
    if (!Number.isFinite(listPrice) || listPrice <= 0) return json({ error: "list_price_usd required" }, 400);
    const p = session.proposal_json;
    const deal = await db.insertDeal({
      deal_id: `deal-${crypto.randomBytes(4).toString("hex")}`,
      discovery_conversation_id: convId,
      company_name: company,
      prospect_name: body.prospect_name || null,
      // draft_recipient can hold several comma-separated addresses; the first is the prospect.
      prospect_email: String(body.prospect_email || String(session.draft_recipient || "").split(/[,;]/)[0]).trim().toLowerCase() || null,
      proposal_summary: body.proposal_summary || [p.title, p.executive_summary].filter(Boolean).join(" — ") || "Approved AI Workflow Proposal",
      list_price_usd: Math.round(listPrice),
      optional_phase_name: body.optional_phase_name || null,
      optional_phase_price_usd: Number(body.optional_phase_price_usd || 0),
    });
    return json({ deal }, 201);
  }

  async function startClosing(body) {
    const e = env();
    if (!e.TAVUS_CLOSING_PAL_ID) return json({ error: "Closing PAL not provisioned" }, 503);
    const meetingUrl = String(body.meetingUrl || "").trim() || undefined;
    if (meetingUrl && meetingUrlRefused(e)) return json({ error: "Outside meetings are disabled." }, 400);
    const d = await db.getDeal(body.deal_id);
    if (!d) return json({ error: "Deal not found" }, 404);
    if (!dealsDb.isOpenDeal(d)) return json({ error: "Deal is not open" }, 409);

    const baseUrl = String(e.APP_BASE_URL || "").replace(/\/$/, "");
    const properties = conversationProperties(e);
    let data;
    try {
      data = await (startTavus || ((b) => defaultStartTavus(b, e)))({
        pal_id: e.TAVUS_CLOSING_PAL_ID,
        conversation_name: `Closing - ${d.company_name}`,
        conversational_context: closingContext(
          d,
          await loadSession(d.discovery_conversation_id).catch(() => null),
          d.prospect_email ? await findResearchByEmail(d.prospect_email).catch(() => null) : null,
        ),
        ...(meetingUrl ? { meeting_url: meetingUrl } : {}),
        ...(properties ? { properties } : {}),
        ...(baseUrl ? { callback_url: `${baseUrl}/api/webhooks/tavus-closing`, ...(e.TAVUS_CALLBACK_SECRET ? { callback_secret: e.TAVUS_CALLBACK_SECRET } : {}) } : {}),
      });
    } catch (err) {
      if (err instanceof TavusError && isBusyRefusal(err.status, err.text)) return json({ error: BUSY_MESSAGE, busy: true }, 409);
      return json({ error: err instanceof TavusError ? err.message : "Could not start the closing call" }, 502);
    }
    await db.linkClosingConversation(d.deal_id, data.conversation_id);
    return json({ conversation_id: data.conversation_id, room_url: data.room_url || data.conversation_url });
  }

  return {
    async GET(request) {
      if (!ownerTokenOk(request, env())) return json({ error: "Requires the owner token." }, 403);
      const id = new URL(request.url).searchParams.get("id");
      if (id) {
        const deal = await db.getDeal(id);
        return deal ? json({ deal }) : json({ error: "Deal not found" }, 404);
      }
      return json({ deals: await db.listDeals(20) });
    },
    async POST(request) {
      if (!ownerTokenOk(request, env())) return json({ error: "Requires the owner token." }, 403);
      const body = await request.json().catch(() => ({}));
      const action = new URL(request.url).searchParams.get("action");
      if (action === "start-closing") return startClosing(body);
      if (action) return json({ error: "Unknown action" }, 400);
      return createDeal(body);
    },
  };
}

const handler = createDealsHandler();
export const GET = handler.GET;
export const POST = handler.POST;
