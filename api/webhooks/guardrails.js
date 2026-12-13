import { appendGuardrailEvent as appendDefault, recordWebhookEvent as recordDefault } from "../../lib/db.js";
import { buildEventId, verifyWebhookToken } from "../../lib/webhook-auth.js";

// Closing-PAL guardrails (scope=closing, or a closer_ name from a PAL provisioned before the
// scope existed) are only recorded: adding them to discovery_sessions would create a phantom session.
const isClosing = (url, name) => new URL(url).searchParams.get("scope") === "closing" || /^closer_/.test(name);

export function createGuardrailsHandler({
  verify = (url) => verifyWebhookToken(url),
  recordWebhookEvent = recordDefault,
  appendGuardrailEvent = appendDefault,
} = {}) {
  return async function POST(request) {
    const auth = verify(request.url);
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
    const guardrailName = props.guardrail || props.guardrail_name || payload.guardrail || "unknown_guardrail";
    const eventId = buildEventId("guardrail", payload, rawBody);

    const inserted = await recordWebhookEvent({
      eventId,
      conversationId,
      source: "guardrails",
      eventType: guardrailName,
      payload,
    });

    if (!inserted) return Response.json({ ok: true, duplicate: true });

    if (conversationId && !isClosing(request.url, guardrailName)) {
      await appendGuardrailEvent(conversationId, {
        guardrail: guardrailName,
        guardrail_uuid: props.guardrail_uuid || props.guardrail_id || null,
        reasoning: props.reasoning || props.message || null,
        triggered_at: new Date().toISOString(),
      });
    }

    return Response.json({ ok: true, conversation_id: conversationId, guardrail: guardrailName });
  };
}

export const POST = createGuardrailsHandler();
