import { getSql } from "../lib/db.js";
import { evaluateDealTerms } from "../lib/deal-math.js";
import { startTokenOk, conversationProperties, meetingUrlRefused, isBusyRefusal, BUSY_MESSAGE } from "../lib/limits.js";

export async function POST(request) {
  if (!startTokenOk(request)) return Response.json({ error: "Starting a session needs the start token." }, { status: 403 });
  const { deal_id, meetingUrl } = await request.json().catch(() => ({}));
  const trimmedUrl = meetingUrl?.trim() || undefined;
  if (trimmedUrl && meetingUrlRefused()) return Response.json({ error: "Outside meetings are disabled." }, { status: 400 });

  const sql = getSql();
  const rows = await sql`SELECT * FROM deals WHERE deal_id = ${deal_id} LIMIT 1;`;
  if (!rows.length) return Response.json({ error: "Deal not found" }, { status: 404 });
  const d = rows[0];
  const base = evaluateDealTerms(d, { discount_pct: 0, drop_optional_phase: false });
  const baseUrl = (process.env.APP_BASE_URL || "").replace(/\/$/, "");
  const properties = conversationProperties();

  const context = [
    `Deal ID: ${d.deal_id} | Company: ${d.company_name} | Prospect: ${d.prospect_name || "Client"} | Email: ${d.prospect_email || "confirm on call"}`,
    `Approved Proposal: ${d.proposal_summary}`,
    `Standard Offer: $${base.list_price_usd.toLocaleString("en-US")} total | 20% Deposit: $${base.deposit_usd.toLocaleString("en-US")} (Net 7) | Milestones: ${JSON.stringify(base.milestones)}`,
    d.optional_phase_name ? `Droppable Optional Phase: ${d.optional_phase_name} ($${d.optional_phase_price_usd})` : "No optional phase to drop.",
    `Limits: Max ${d.max_discount_pct}% discount, min ${d.deposit_pct}% deposit, Net ${d.invoice_net_days}. Always call evaluate_deal_terms before quoting adjusted pricing.`,
  ].join("\n");

  const res = await fetch("https://tavusapi.com/v2/conversations", {
    method: "POST",
    headers: { "x-api-key": process.env.TAVUS_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      pal_id: process.env.TAVUS_CLOSING_PAL_ID,
      conversation_name: `Closing - ${d.company_name}`,
      conversational_context: context,
      ...(trimmedUrl ? { meeting_url: trimmedUrl } : {}),
      ...(properties ? { properties } : {}),
      ...(baseUrl ? { callback_url: `${baseUrl}/api/webhooks/tavus-closing`, ...(process.env.TAVUS_CALLBACK_SECRET ? { callback_secret: process.env.TAVUS_CALLBACK_SECRET } : {}) } : {}),
    }),
  });
  const text = await res.text();
  if (!res.ok && isBusyRefusal(res.status, text)) return Response.json({ error: BUSY_MESSAGE, busy: true }, { status: 409 });
  if (!res.ok) return Response.json({ error: `Tavus error (${res.status})`, details: text }, { status: 502 });
  const data = JSON.parse(text);
  await sql`UPDATE deals SET closing_conversation_id = ${data.conversation_id}, updated_at = NOW() WHERE deal_id = ${d.deal_id};`;
  return Response.json({ conversation_id: data.conversation_id, room_url: data.room_url || data.conversation_url });
}
