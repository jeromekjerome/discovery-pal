import { getSql } from "../../lib/db.js";
import { readToolArgs, verifyToolBearer } from "../../lib/tool-auth.js";
import { evaluateDealTerms } from "../../lib/deal-math.js";

export async function POST(request) {
  if (!verifyToolBearer(request)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const args = await readToolArgs(request);
  const sql = getSql();
  const rows = await sql`SELECT * FROM deals WHERE deal_id = ${args.deal_id} LIMIT 1;`;
  if (!rows.length) return Response.json({ approved: false, error: "Deal not found." }, { status: 404 });
  const result = evaluateDealTerms(rows[0], args);
  await sql`UPDATE deals SET status = CASE WHEN status = 'ready_to_close' THEN 'negotiating' ELSE status END, updated_at = NOW() WHERE deal_id = ${args.deal_id};`;
  return Response.json(result);
}
