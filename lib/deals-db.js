// Data access for closing deals. One query per function, no business logic:
// handlers receive this module as `db` so tests can inject fakes.

import { getSql } from "./db.js";

export const OPEN_STATUSES = ["ready_to_close", "negotiating"];
const open = (status) => OPEN_STATUSES.includes(status);
export const isOpenDeal = (deal) => Boolean(deal && open(deal.status));

export async function getDeal(dealId) {
  const rows = await getSql()`SELECT * FROM deals WHERE deal_id = ${dealId} LIMIT 1;`;
  return rows[0] || null;
}

export async function listDeals(limit = 20) {
  return getSql()`SELECT * FROM deals ORDER BY updated_at DESC LIMIT ${limit};`;
}

export async function insertDeal(f) {
  const rows = await getSql()`
    INSERT INTO deals (deal_id, discovery_conversation_id, company_name, prospect_name, prospect_email,
                       proposal_summary, list_price_usd, optional_phase_name, optional_phase_price_usd)
    VALUES (${f.deal_id}, ${f.discovery_conversation_id}, ${f.company_name}, ${f.prospect_name ?? null},
            ${f.prospect_email ?? null}, ${f.proposal_summary}, ${f.list_price_usd},
            ${f.optional_phase_name ?? null}, ${f.optional_phase_price_usd ?? 0})
    RETURNING *;`;
  return rows[0];
}

export async function findOpenDealByEmail(email) {
  const rows = await getSql()`
    SELECT * FROM deals
    WHERE LOWER(prospect_email) = LOWER(${String(email || "").trim()})
      AND status IN ('ready_to_close', 'negotiating')
    ORDER BY updated_at DESC LIMIT 1;`;
  return rows[0] || null;
}

// Open deals whose email equals key once everything but letters, digits and @ is removed.
export async function findOpenDealsByEmailKey(key) {
  return getSql()`
    SELECT * FROM deals
    WHERE regexp_replace(LOWER(prospect_email), '[^a-z0-9@]', '', 'g') = ${key}
      AND status IN ('ready_to_close', 'negotiating')
    ORDER BY updated_at DESC LIMIT 20;`;
}

export async function markNegotiating(dealId) {
  await getSql()`UPDATE deals SET status = 'negotiating', updated_at = NOW()
                 WHERE deal_id = ${dealId} AND status = 'ready_to_close';`;
}

// Takes the invoicing lock; a lock older than 5 minutes is treated as abandoned.
export async function lockForInvoicing(dealId) {
  const rows = await getSql()`
    UPDATE deals SET status = 'invoicing', invoicing_started_at = NOW(), updated_at = NOW()
    WHERE deal_id = ${dealId} AND stripe_invoice_id IS NULL
      AND (status IN ('ready_to_close', 'negotiating')
           OR (status = 'invoicing' AND invoicing_started_at < NOW() - interval '5 minutes'))
    RETURNING deal_id;`;
  return rows.length > 0;
}

export async function saveDraftInvoice(dealId, { customerId, invoiceId, hostedUrl }) {
  await getSql()`UPDATE deals SET stripe_customer_id = ${customerId}, stripe_invoice_id = ${invoiceId},
                 stripe_hosted_invoice_url = ${hostedUrl ?? null}, updated_at = NOW() WHERE deal_id = ${dealId};`;
}

export async function finishInvoice(dealId, { agreedTerms }) {
  await getSql()`UPDATE deals SET status = 'invoice_drafted', agreed_terms = ${JSON.stringify(agreedTerms)}::jsonb,
                 invoice_error = NULL, updated_at = NOW() WHERE deal_id = ${dealId};`;
}

export async function markInvoiceError(dealId, message) {
  await getSql()`UPDATE deals SET status = 'invoice_error', invoice_error = ${String(message).slice(0, 500)},
                 updated_at = NOW() WHERE deal_id = ${dealId};`;
}

export async function releaseInvoicing(dealId) {
  await getSql()`UPDATE deals SET status = 'negotiating', invoicing_started_at = NULL, updated_at = NOW()
                 WHERE deal_id = ${dealId} AND status = 'invoicing' AND stripe_invoice_id IS NULL;`;
}

export async function setDealStatusByInvoice(invoiceId, status) {
  await getSql()`UPDATE deals SET status = ${status}, updated_at = NOW() WHERE stripe_invoice_id = ${invoiceId};`;
}

export async function linkClosingConversation(dealId, conversationId) {
  await getSql()`UPDATE deals SET closing_conversation_id = ${conversationId}, updated_at = NOW() WHERE deal_id = ${dealId};`;
}

export async function saveClosingTranscript(conversationId, transcript) {
  const rows = await getSql()`
    UPDATE deals SET closing_transcript = ${JSON.stringify(transcript)}::jsonb, updated_at = NOW()
    WHERE closing_conversation_id = ${conversationId} RETURNING deal_id;`;
  return rows.length;
}

export async function firstSeenAt(conversationId) {
  const rows = await getSql()`SELECT MIN(received_at) AS t FROM webhook_events WHERE conversation_id = ${conversationId};`;
  return rows[0]?.t ? new Date(rows[0].t) : null;
}

export async function saveStripeCustomer(dealId, customerId) {
  await getSql()`UPDATE deals SET stripe_customer_id = ${customerId}, updated_at = NOW() WHERE deal_id = ${dealId};`;
}

// A deal stuck in 'invoicing' with a draft already saved (the function died mid-way): hand it to the owner.
export async function markStaleInvoicingError(dealId, message) {
  const rows = await getSql()`
    UPDATE deals SET status = 'invoice_error', invoice_error = ${String(message).slice(0, 500)}, updated_at = NOW()
    WHERE deal_id = ${dealId} AND status = 'invoicing' AND stripe_invoice_id IS NOT NULL
      AND invoicing_started_at < NOW() - interval '5 minutes'
    RETURNING deal_id;`;
  return rows.length > 0;
}

// For attaching a finished closing call's transcript: by then the deal is usually past "open"
// (invoice drafted, errored or paid). Only deals no closing call has claimed yet.
export async function findUnlinkedDealByEmail(email) {
  const rows = await getSql()`
    SELECT * FROM deals
    WHERE LOWER(prospect_email) = LOWER(${String(email || "").trim()})
      AND status IN ('ready_to_close', 'negotiating', 'invoicing', 'invoice_drafted', 'invoice_error', 'deposit_paid')
      AND closing_conversation_id IS NULL
    ORDER BY updated_at DESC LIMIT 1;`;
  return rows[0] || null;
}
