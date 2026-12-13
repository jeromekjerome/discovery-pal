import crypto from "node:crypto";
import { getSession, getSql } from "../lib/db.js";
import { startTokenOk } from "../lib/limits.js";

export async function GET(request) {
  const id = new URL(request.url).searchParams.get("id");
  const sql = getSql();
  if (id) {
    const rows = await sql`SELECT * FROM deals WHERE deal_id = ${id} LIMIT 1;`;
    return rows.length ? Response.json({ deal: rows[0] }) : Response.json({ error: "Deal not found" }, { status: 404 });
  }
  const deals = await sql`SELECT * FROM deals ORDER BY updated_at DESC LIMIT 20;`;
  return Response.json({ deals });
}

export async function POST(request) {
  if (!startTokenOk(request)) return Response.json({ error: "Requires start token." }, { status: 403 });
  const body = await request.json().catch(() => ({}));
  const session = body.discovery_conversation_id ? await getSession(body.discovery_conversation_id) : null;
  const dealId = body.deal_id || `deal-${crypto.randomBytes(4).toString("hex")}`;
  const listPrice = Number(body.list_price_usd ?? session?.roi_metrics?.metrics?.estimated_build_cost_usd ?? 22000);
  const summary = body.proposal_summary || [session?.proposal_json?.title, session?.proposal_json?.executive_summary].filter(Boolean).join(" — ") || "Approved AI Workflow Proposal";
  const email = body.prospect_email || session?.draft_recipient || session?.objectives?.["04_scope_and_handoff"]?.variables?.prospect_email || null;
  const company = body.company_name || session?.proposal_json?.title || "Client";

  const sql = getSql();
  const rows = await sql`
    INSERT INTO deals (deal_id, discovery_conversation_id, company_name, prospect_name, prospect_email, proposal_summary, list_price_usd, optional_phase_name, optional_phase_price_usd)
    VALUES (${dealId}, ${body.discovery_conversation_id || null}, ${company}, ${body.prospect_name || null}, ${email}, ${summary}, ${listPrice}, ${body.optional_phase_name || null}, ${Number(body.optional_phase_price_usd || 0)})
    RETURNING *;
  `;
  return Response.json({ deal: rows[0] }, { status: 201 });
}
