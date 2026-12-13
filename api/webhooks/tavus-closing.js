import { getSql, recordWebhookEvent } from "../../lib/db.js";
import { buildEventId, verifyTavusSignature } from "../../lib/webhook-auth.js";

export async function POST(request) {
  const rawBody = await request.text();
  const auth = verifyTavusSignature(rawBody, request.headers.get("x-tavus-signature"));
  if (!auth.ok) return Response.json({ error: auth.reason }, { status: 401 });

  let payload;
  try { payload = JSON.parse(rawBody); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }

  const eventType = payload.event_type || "unknown";
  const convId = payload.conversation_id || payload.properties?.conversation_id || null;
  const eventId = buildEventId("tavus_closing", payload, rawBody);
  const inserted = await recordWebhookEvent({ eventId, conversationId: convId, source: "tavus_closing", eventType, payload });
  if (!inserted) return Response.json({ ok: true, duplicate: true });

  if (convId && eventType === "application.transcription_ready") {
    const transcript = payload.properties?.transcript ?? payload.transcript ?? [];
    await getSql()`UPDATE deals SET closing_transcript = ${JSON.stringify(transcript)}::jsonb, updated_at = NOW() WHERE closing_conversation_id = ${convId};`;
  }
  return Response.json({ ok: true, event_type: eventType });
}
