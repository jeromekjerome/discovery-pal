import Stripe from "stripe";
import { getSql } from "../../lib/db.js";
import { readToolArgs, verifyToolBearer } from "../../lib/tool-auth.js";
import { evaluateDealTerms } from "../../lib/deal-math.js";

export async function POST(request) {
  if (!verifyToolBearer(request)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const args = await readToolArgs(request);
  const okConfirm = args.prospect_confirmed === true || String(args.prospect_confirmed).toLowerCase() === "true";
  if (!okConfirm || !args.billing_email || !args.company_name) {
    return Response.json({ ok: false, error: "Require explicit verbal confirmation of company name, billing email, and final terms first." });
  }
  const sql = getSql();
  const rows = await sql`SELECT * FROM deals WHERE deal_id = ${args.deal_id} LIMIT 1;`;
  if (!rows.length) return Response.json({ ok: false, error: "Deal not found." }, { status: 404 });
  const deal = rows[0];
  if (deal.stripe_invoice_id) {
    return Response.json({ ok: true, already_sent: true, invoice_id: deal.stripe_invoice_id, hosted_invoice_url: deal.stripe_hosted_invoice_url });
  }
  const offer = evaluateDealTerms(deal, args);
  if (!offer.approved) return Response.json({ ok: false, violations: offer.violations, best_approved_offer: offer });

  const lock = await sql`UPDATE deals SET status = 'invoicing', updated_at = NOW() WHERE deal_id = ${deal.deal_id} AND stripe_invoice_id IS NULL AND status IN ('ready_to_close', 'negotiating') RETURNING deal_id;`;
  if (!lock.length) return Response.json({ ok: false, error: "Invoice generation already in progress." });

  try {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const list = await stripe.customers.list({ email: args.billing_email, limit: 1 });
    const customer = list.data[0] || await stripe.customers.create({ email: args.billing_email, name: args.company_name });
    const scheduleText = offer.milestones.map((m) => `${m.name}: $${m.amount_usd.toLocaleString("en-US")} (${m.pct}%)`).join(" | ");
    const draft = await stripe.invoices.create({
      customer: customer.id, collection_method: "send_invoice", days_until_due: offer.net_days,
      description: `${args.company_name} — ${offer.deposit_pct}% Deposit (Total Scope: $${offer.final_total_usd.toLocaleString("en-US")})`,
      footer: `Net ${offer.net_days} deposit invoice. Remaining milestones: ${scheduleText}`,
      metadata: { deal_id: deal.deal_id, discount_pct: String(offer.discount_pct), dropped_optional_phase: offer.dropped_optional_phase || "none" },
    }, { idempotencyKey: `deal-inv-${deal.deal_id}` });

    await stripe.invoiceItems.create({
      customer: customer.id, invoice: draft.id, amount: offer.deposit_usd * 100, currency: "usd",
      description: `${offer.deposit_pct}% Deposit — ${args.company_name} AI Workflow Build${offer.dropped_optional_phase ? ` (Excl. ${offer.dropped_optional_phase})` : ""}`,
    }, { idempotencyKey: `deal-item-${deal.deal_id}` });

    const sent = await stripe.invoices.sendInvoice(draft.id);
    await sql`UPDATE deals SET status = 'invoiced', prospect_email = ${args.billing_email}, agreed_terms = ${JSON.stringify(offer)}::jsonb, stripe_customer_id = ${customer.id}, stripe_invoice_id = ${sent.id}, stripe_hosted_invoice_url = ${sent.hosted_invoice_url}, updated_at = NOW() WHERE deal_id = ${deal.deal_id};`;
    return Response.json({ ok: true, invoice_id: sent.id, deposit_usd: offer.deposit_usd, final_total_usd: offer.final_total_usd, net_days: offer.net_days, hosted_invoice_url: sent.hosted_invoice_url, test_mode: !sent.livemode });
  } catch (err) {
    await sql`UPDATE deals SET status = 'negotiating', updated_at = NOW() WHERE deal_id = ${deal.deal_id};`;
    return Response.json({ ok: false, error: err.message }, { status: 500 });
  }
}
