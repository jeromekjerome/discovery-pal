import { mergeObjectiveOutput, recordWebhookEvent } from "../../lib/db.js";
import { buildEventId, verifyWebhookToken } from "../../lib/webhook-auth.js";

export async function POST(request) {
  const auth = verifyWebhookToken(request.url);
  if (!auth.ok) return Response.json({ error: auth.reason }, { status: 401 });

  const rawBody = await request.text();
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  const props = payload.properties || payload;
  const conversationId = payload.conversation_id || props.conversation_id || null;
  const objectiveName = props.objective_name || payload.objective_name || "unknown_objective";
  const outputVariables = props.output_variables || payload.output_variables || {};
  const eventId = buildEventId("objective", payload, rawBody);

  const inserted = await recordWebhookEvent({
    eventId,
    conversationId,
    source: "objectives",
    eventType: objectiveName,
    payload,
  });

  if (!inserted) return Response.json({ ok: true, duplicate: true });
  if (conversationId) {
    await mergeObjectiveOutput(conversationId, objectiveName, outputVariables);
  }

  return Response.json({ ok: true, conversation_id: conversationId, objective_name: objectiveName });
}
