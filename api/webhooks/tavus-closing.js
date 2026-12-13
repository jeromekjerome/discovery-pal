// Tavus callbacks for the closing PAL. Saves the closing transcript on its deal. A call the PAL
// joined from a calendar invite is not linked yet: find its calendar event, then the open deal
// of one of its guests. Applies updates BEFORE recording the event, so failures are retried.
import { recordWebhookEvent } from "../../lib/db.js";
import * as dealsDb from "../../lib/deals-db.js";
import { buildEventId, verifyTavusSignature } from "../../lib/webhook-auth.js";
import { findMatchingEvent } from "../../lib/draft.js";
import { createGoogleClient, googleConfigured } from "../../lib/google.js";
import { sendAlert } from "../../lib/alert.js";

const lc = (s) => String(s || "").trim().toLowerCase();
const MATCH_WINDOW_MIN = 90;

export function createTavusClosingHandler({
  verify = (raw, sig) => verifyTavusSignature(raw, sig),
  db = dealsDb,
  google = googleConfigured() ? createGoogleClient() : null,
  recordWebhookEvent: record = recordWebhookEvent,
  alert = (m) => sendAlert(m),
  env = () => process.env,
  now = () => new Date(),
} = {}) {
  async function linkByCalendar(convId) {
    const closer = lc(env().CLOSING_PAL_INVITE_EMAIL);
    if (!google || !closer) return false;
    // Without an early webhook, "at" is the end of the call: allow for calls longer than 30 minutes.
    const at = (await db.firstSeenAt(convId)) || now();
    const event = findMatchingEvent(await google.listEventsAround(at, MATCH_WINDOW_MIN), closer, at, MATCH_WINDOW_MIN);
    if (!event) return false;
    for (const a of event.attendees || []) {
      const email = lc(a.email);
      if (a.self || a.resource || !email || email === closer) continue;
      const deal = await db.findUnlinkedDealByEmail(email);
      if (deal) {
        await db.linkClosingConversation(deal.deal_id, convId);
        return true;
      }
    }
    return false;
  }

  return async function POST(request) {
    const rawBody = await request.text();
    const auth = verify(rawBody, request.headers.get("x-tavus-signature"));
    if (!auth.ok) return Response.json({ error: auth.reason }, { status: 401 });
    let payload;
    try { payload = JSON.parse(rawBody); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }

    const eventType = payload.event_type || "unknown";
    const convId = payload.conversation_id || payload.properties?.conversation_id || null;
    try {
      let unmatched = false;
      let unmatchedReason = "";
      if (convId && eventType === "application.transcription_ready") {
        const transcript = payload.properties?.transcript ?? payload.transcript ?? [];
        if ((await db.saveClosingTranscript(convId, transcript)) === 0) {
          let linked = false;
          try {
            linked = await linkByCalendar(convId);
          } catch (err) {
            // A calendar read failure must not lose the transcript: record it and tell the owner.
            unmatchedReason = `Calendar lookup failed: ${String(err?.message || err).slice(0, 200)}`;
            console.error(`[tavus-closing] ${convId}: ${unmatchedReason}`);
          }
          if (linked) await db.saveClosingTranscript(convId, transcript);
          else unmatched = true;
        }
      }
      const inserted = await record({ eventId: buildEventId("tavus_closing", payload, rawBody), conversationId: convId, source: "tavus_closing", eventType, payload });
      if (unmatched && inserted) {
        await alert({
          subject: `Closing call not matched to a deal: ${convId}`,
          text: `The closing PAL finished conversation ${convId}, but no open deal could be found for it (no calendar event with the closing PAL near the call, or no guest with an open deal). The transcript is stored in webhook_events.${unmatchedReason ? `\n${unmatchedReason}` : ""}`,
        });
      }
      return Response.json({ ok: true, event_type: eventType, duplicate: !inserted });
    } catch (err) {
      console.error(`[tavus-closing] ${convId}: ${err?.message || err}`);
      return Response.json({ error: "Processing failed; retry" }, { status: 500 });
    }
  };
}

export const POST = createTavusClosingHandler();
