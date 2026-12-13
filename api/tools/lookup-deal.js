import { getSql } from "../../lib/db.js";
import { readToolArgs, verifyToolBearer } from "../../lib/tool-auth.js";
import { evaluateDealTerms } from "../../lib/deal-math.js";

export async function POST(request) {
  if (!verifyToolBearer(request)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const args = await readToolArgs(request);
  const q = String(args.query || "").trim();
  const sql = getSql();
  const rows = q
    ? await sql`SELECT * FROM deals WHERE deal_id = ${q} OR LOWER(prospect_email) = LOWER(${q}) OR company_name ILIKE ${"%" + q + "%"} ORDER BY updated_at DESC LIMIT 1;`
    : await sql`SELECT * FROM deals WHERE status IN ('ready_to_close', 'negotiating') ORDER BY updated_at DESC LIMIT 1;`;
  if (!rows.length) return Response.json({ found: false, message: "No approved deal matched. Ask for company name or email." });
  const d = rows[0];
  return Response.json({
    found: true, deal_id: d.deal_id, company_name: d.company_name, prospect_name: d.prospect_name,
    prospect_email: d.prospect_email, proposal_summary: d.proposal_summary,
    standard_offer: evaluateDealTerms(d, { discount_pct: 0, drop_optional_phase: false }),
    rules: { max_discount_pct: d.max_discount_pct, deposit_pct: d.deposit_pct, net_days: d.invoice_net_days },
  });
}
