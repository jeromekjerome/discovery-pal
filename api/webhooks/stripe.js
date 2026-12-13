// Stripe webhook: a paid deposit invoice moves its deal to deposit_paid.
// Applies the (idempotent) update BEFORE recording the event, so a failed update is retried by Stripe.
import Stripe from "stripe";
import { recordWebhookEvent } from "../../lib/db.js";
import * as dealsDb from "../../lib/deals-db.js";
import { sendAlert } from "../../lib/alert.js";

function defaultVerify(rawBody, signature, env = process.env) {
  const stripe = new Stripe(env.STRIPE_SECRET_KEY || "sk_unset");
  return stripe.webhooks.constructEvent(rawBody, signature, env.STRIPE_WEBHOOK_SECRET || "");
}

export function createStripeWebhookHandler({
  verify = defaultVerify,
  db = dealsDb,
  recordWebhookEvent: record = recordWebhookEvent,
  alert = (m) => sendAlert(m),
} = {}) {
  return async function POST(request) {
    const rawBody = await request.text();
    let event;
    try {
      event = verify(rawBody, request.headers.get("stripe-signature"));
    } catch {
      return Response.json({ error: "Stripe signature verification failed" }, { status: 400 });
    }
    const invoice = event.data?.object || {};
    const dealId = invoice.metadata?.deal_id || null;
    const paid = event.type === "invoice.paid" && dealId && invoice.id;
    try {
      if (paid) await db.setDealStatusByInvoice(invoice.id, "deposit_paid");
      const inserted = await record({ eventId: `stripe:${event.id}`, conversationId: dealId, source: "stripe", eventType: event.type, payload: event });
      if (paid && inserted) {
        await alert({
          subject: `Deposit paid: ${dealId}`,
          text: `Stripe invoice ${invoice.id} (${invoice.livemode ? "LIVE" : "TEST"}) for deal ${dealId} was paid ($${((invoice.amount_paid || 0) / 100).toLocaleString("en-US")}).`,
        });
      }
      return Response.json({ ok: true, event_type: event.type, deal_id: dealId, duplicate: !inserted });
    } catch (err) {
      console.error(`[stripe-webhook] ${event.id}: ${err?.message || err}`);
      return Response.json({ error: "Processing failed; retry" }, { status: 500 });
    }
  };
}

export const POST = createStripeWebhookHandler();
