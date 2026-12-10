import { ensureSession, recordWebhookEvent, savePerceptionAnalysis, saveTranscript, updateSessionStatus } from "../../lib/db.js";
import { processSession } from "../../lib/pipeline.js";
import { buildEventId, verifyTavusSignature } from "../../lib/webhook-auth.js";

export async function POST(request) {
  const rawBody = await request.text();
  const auth = verifyTavusSignature(rawBody, request.headers.get("x-tavus-signature"));
  if (!auth.ok) return Response.json({ error: auth.reason }, { status: 401 });

  let payload;
  try { payload = JSON.parse(rawBody); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }

  const eventType = payload.event_type || "unknown";
  const conversationId = payload.conversation_id || payload.properties?.conversation_id || null;
  const eventId = buildEventId("tavus", payload, rawBody);
  const inserted = await recordWebhookEvent({ eventId, conversationId, source: "tavus", eventType, payload });
  if (!inserted) return Response.json({ ok: true, duplicate: true, event_id: eventId });

  let proposalGenerated = false;
  let draftOutcome = null;
  if (conversationId) {
    await ensureSession(conversationId);
    if (eventType === "application.transcription_ready") {
      await saveTranscript(conversationId, payload.properties?.transcript ?? payload.transcript ?? []);
      if (process.env.ANTHROPIC_API_KEY) {
        try {
          const result = await processSession(conversationId);
          draftOutcome = result.outcome;
          proposalGenerated = !["failed", "busy", "skipped"].includes(result.outcome);
        } catch (err) { console.error("Draft pipeline failed:", err.message); }
      }
    } else if (eventType === "application.perception_analysis") {
      await savePerceptionAnalysis(conversationId, payload.properties?.analysis ?? payload.properties ?? payload);
    } else if (eventType === "system.shutdown") {
      await updateSessionStatus(conversationId, "ended");
    }
  }
  return Response.json({ ok: true, event_id: eventId, event_type: eventType, proposal_generated: proposalGenerated, draft_outcome: draftOutcome });
}
