// Closing call → Stripe deposit invoice, as a DRAFT the owner reviews and sends.
// Never calls invoices.sendInvoice or invoices.finalizeInvoice. Never throws to the caller.

import crypto from "node:crypto";
import { evaluateDealTerms } from "./deal-math.js";

const lc = (s) => String(s || "").trim().toLowerCase();
const usd = (n) => `$${Number(n).toLocaleString("en-US")}`;
const GENERIC_FAILURE = "I couldn't finish the invoice; the team will follow up.";
const IN_PROGRESS = "Invoice generation already in progress.";
const filled = (v) => { const s = String(v ?? "").trim(); return /^\{.*\}$/.test(s) ? "" : s; };
const FINISHED = ["invoice_drafted", "invoice_error", "deposit_paid"];
const STALE_MS = 5 * 60 * 1000;
// Same request → same key; changed parameters → new key (Stripe rejects a reused key with new params).
const keyFor = (prefix, dealId, params) =>
  `${prefix}-${dealId}-${crypto.createHash("sha256").update(JSON.stringify(params)).digest("hex").slice(0, 12)}`;
// No HTTP status means the request may have reached Stripe and the response was lost.
const mayHaveSucceeded = (err) => !err?.statusCode;

export function createDraftInvoice({ db, stripe, alert, env = process.env }) {
  async function safeAlert(msg) {
    try { await alert(msg); } catch (err) { console.error(`[invoice] alert failed: ${err?.message || err}`); }
  }

  return async function draftInvoice(deal, args = {}) {
    const confirmed = args.prospect_confirmed === true || lc(args.prospect_confirmed) === "true";
    // Default to the email on file (the address the prospect typed when booking); the PAL reads it back.
    // Tavus can forward an omitted parameter as its literal "{name}" placeholder.
    const spoken = filled(args.billing_email);
    const billingEmail = (spoken.includes("@") ? spoken : String(deal.prospect_email || "")).trim();
    const company = filled(args.company_name);
    if (!confirmed || !billingEmail || !company) {
      return { ok: false, error: "Require explicit verbal confirmation of company name, billing email, and final terms first." };
    }
    if (deal.stripe_invoice_id) {
      if (FINISHED.includes(deal.status)) {
        return { ok: true, already_drafted: true, message: "The deposit invoice is already prepared; the team will review and send it." };
      }
      const started = new Date(deal.invoicing_started_at || 0).getTime();
      if (deal.status === "invoicing" && Date.now() - started > STALE_MS) {
        if (await db.markStaleInvoicingError(deal.deal_id, `stale draft ${deal.stripe_invoice_id}`)) {
          await safeAlert({
            subject: `Invoice error: ${deal.deal_id}`,
            text: `Preparing the deposit invoice for ${deal.company_name} stopped part-way. Stripe draft ${deal.stripe_invoice_id} exists but may be incomplete (no line item). Check it in Stripe before sending.`,
          });
        }
        return { ok: false, error: GENERIC_FAILURE };
      }
      return { ok: false, error: IN_PROGRESS };
    }
    const offer = evaluateDealTerms(deal, args);
    if (!offer.approved) return { ok: false, violations: offer.violations, best_approved_offer: offer };

    if (!(await db.lockForInvoicing(deal.deal_id))) return { ok: false, error: IN_PROGRESS };

    let invoice = null;
    let invoiceUncertain = false;
    try {
      let customerId = deal.stripe_customer_id;
      if (!customerId) {
        const params = { email: billingEmail, name: company, metadata: { deal_id: deal.deal_id } };
        customerId = (await stripe.customers.create(params, { idempotencyKey: keyFor("deal-cus", deal.deal_id, params) })).id;
        await db.saveStripeCustomer(deal.deal_id, customerId);
      }
      const scheduleText = offer.milestones.map((m) => `${m.name}: ${usd(m.amount_usd)} (${m.pct}%)`).join(" | ");
      const invParams = {
        customer: customerId, collection_method: "send_invoice", auto_advance: false, days_until_due: offer.net_days,
        description: `${company} — ${offer.deposit_pct}% Deposit (Total Scope: ${usd(offer.final_total_usd)})`,
        footer: `Net ${offer.net_days} deposit invoice. Remaining milestones: ${scheduleText}`,
        metadata: { deal_id: deal.deal_id, discount_pct: String(offer.discount_pct), dropped_optional_phase: offer.dropped_optional_phase || "none" },
      };
      try {
        invoice = await stripe.invoices.create(invParams, { idempotencyKey: keyFor("deal-inv", deal.deal_id, invParams) });
      } catch (err) {
        invoiceUncertain = mayHaveSucceeded(err);
        throw err;
      }
      await db.saveDraftInvoice(deal.deal_id, { customerId, invoiceId: invoice.id, hostedUrl: invoice.hosted_invoice_url || null });

      const itemParams = {
        customer: customerId, invoice: invoice.id, amount: offer.deposit_usd * 100, currency: "usd",
        description: `${offer.deposit_pct}% Deposit — ${company} AI Workflow Build${offer.dropped_optional_phase ? ` (Excl. ${offer.dropped_optional_phase})` : ""}`,
      };
      await stripe.invoiceItems.create(itemParams, { idempotencyKey: keyFor("deal-item", deal.deal_id, itemParams) });

      const agreedTerms = { ...offer, billing_email: billingEmail, company_name: company };
      await db.finishInvoice(deal.deal_id, { agreedTerms });

      const differs = lc(billingEmail) !== lc(deal.prospect_email);
      await safeAlert({
        subject: `Draft invoice ready: ${company} (${deal.deal_id})`,
        text: [
          `The closing call agreed terms. A DRAFT deposit invoice is waiting in Stripe for you to review and send.`,
          `Invoice: ${invoice.id} (${invoice.livemode ? "LIVE" : "TEST"} mode)`,
          `Total scope: ${usd(offer.final_total_usd)} | discount ${offer.discount_pct}% | deposit ${offer.deposit_pct}%: ${usd(offer.deposit_usd)} | Net ${offer.net_days}`,
          `Milestones: ${scheduleText}`,
          `Billing email (as heard on the call): ${billingEmail}`,
          ...(differs ? [`Billing email differs from the prospect email on file (${deal.prospect_email || "none"}). Check it before sending.`] : []),
        ].join("\n"),
      });
      return {
        ok: true, drafted: true, deposit_usd: offer.deposit_usd, final_total_usd: offer.final_total_usd, net_days: offer.net_days,
        message: `The ${offer.deposit_pct}% deposit invoice is prepared. The team will review it and send it to ${billingEmail} shortly.`,
      };
    } catch (err) {
      const detail = String(err?.message || err).slice(0, 300);
      console.error(`[invoice] ${deal.deal_id}: ${detail}`);
      try {
        if (invoice || invoiceUncertain) await db.markInvoiceError(deal.deal_id, detail);
        else await db.releaseInvoicing(deal.deal_id);
      } catch (dbErr) {
        console.error(`[invoice] ${deal.deal_id}: could not record failure: ${dbErr?.message || dbErr}`);
      }
      await safeAlert({
        subject: `Invoice error: ${deal.deal_id}`,
        text: `Preparing the deposit invoice for ${company} failed${invoice ? ` after Stripe draft ${invoice.id} was created (check it in Stripe)` : invoiceUncertain ? `; Stripe may have created a draft anyway (connection lost), so check Stripe for metadata.deal_id = ${deal.deal_id}` : ""}.\nError: ${detail}`,
      });
      return { ok: false, error: GENERIC_FAILURE };
    }
  };
}
