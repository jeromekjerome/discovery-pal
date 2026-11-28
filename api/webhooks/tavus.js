import {
  ensureSession,
  recordWebhookEvent,
  savePerceptionAnalysis,
  saveTranscript,
  updateSessionStatus,
} from "../../lib/db.js";
import { buildEventId, verifyTavusSignature } from "../../lib/webhook-auth.js";

export async function POST(request) {
  const rawBody = await request.text();
  const sigHeader = request.headers.get("x-tavus-signature");
  const auth = verifyTavusSignature(rawBody, sigHeader);

  if (!auth.ok) {
    return Response.json({ error: auth.reason }, { status: 401 });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  const eventType = payload.event_type || "unknown";
  const conversationId = payload.conversation_id || payload.properties?.conversation_id || null;
  const eventId = buildEventId("tavus", payload, rawBody);

  const inserted = await recordWebhookEvent({
    eventId,
    conversationId,
    source: "tavus",
    eventType,
    payload,
  });

  if (!inserted) {
    return Response.json({ ok: true, duplicate: true, event_id: eventId });
  }

  if (conversationId) {
    await ensureSession(conversationId);

    if (eventType === "application.transcription_ready") {
      const transcript = payload.properties?.transcript ?? payload.transcript ?? [];
      await saveTranscript(conversationId, transcript);
    } else if (eventType === "application.perception_analysis") {
      const analysis = payload.properties?.analysis ?? payload.properties ?? payload;
      await savePerceptionAnalysis(conversationId, analysis);
    } else if (eventType === "system.shutdown") {
      await updateSessionStatus(conversationId, "ended");
    }
  }

  return Response.json({ ok: true, event_id: eventId, event_type: eventType });
}
