import Stripe from "stripe";
import { getSql, recordWebhookEvent } from "../../lib/db.js";
import { sendAlert } from "../../lib/alert.js";

export async function POST(request) {
  const rawBody = await request.text();
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  let event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, request.headers.get("stripe-signature"), process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return Response.json({ error: `Stripe signature failed: ${err.message}` }, { status: 400 });
  }

  const invoice = event.data?.object;
  const dealId = invoice?.metadata?.deal_id || null;
  const inserted = await recordWebhookEvent({ eventId: `stripe:${event.id}`, conversationId: dealId, source: "stripe", eventType: event.type, payload: event });
  if (!inserted) return Response.json({ ok: true, duplicate: true });

  if (dealId && event.type === "invoice.paid") {
    await getSql()`UPDATE deals SET status = 'paid', updated_at = NOW() WHERE deal_id = ${dealId};`;
    await sendAlert({
      subject: `Deal paid: ${dealId}`,
      text: `Stripe invoice ${invoice.id} (${invoice.livemode ? "LIVE" : "TEST"}) for deal ${dealId} was paid ($${((invoice.amount_paid || 0) / 100).toLocaleString("en-US")}).`,
    });
  }
  return Response.json({ ok: true, event_type: event.type, deal_id: dealId });
}
