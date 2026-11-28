import { neon } from "@neondatabase/serverless";

let cachedSql = null;

export function getSql() {
  if (!cachedSql) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("Missing DATABASE_URL in environment.");
    cachedSql = neon(url);
  }
  return cachedSql;
}

export async function ensureSession(conversationId, fields = {}) {
  const sql = getSql();
  const { conversationUrl = null, meetingUrl = null, status = "active" } = fields;

  const rows = await sql`
    INSERT INTO discovery_sessions (conversation_id, conversation_url, meeting_url, status)
    VALUES (${conversationId}, ${conversationUrl}, ${meetingUrl}, ${status})
    ON CONFLICT (conversation_id) DO UPDATE
      SET conversation_url = COALESCE(EXCLUDED.conversation_url, discovery_sessions.conversation_url),
          meeting_url = COALESCE(EXCLUDED.meeting_url, discovery_sessions.meeting_url),
          updated_at = NOW()
    RETURNING *;
  `;
  return rows[0];
}

export async function recordWebhookEvent({ eventId, conversationId, source, eventType, payload }) {
  const sql = getSql();
  const rows = await sql`
    INSERT INTO webhook_events (event_id, conversation_id, source, event_type, payload)
    VALUES (${eventId}, ${conversationId}, ${source}, ${eventType}, ${JSON.stringify(payload)}::jsonb)
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id;
  `;
  return rows.length > 0;
}

export async function mergeObjectiveOutput(conversationId, objectiveName, outputVariables) {
  const sql = getSql();
  await ensureSession(conversationId);
  const patch = {
    [objectiveName]: {
      completed_at: new Date().toISOString(),
      variables: outputVariables || {},
    },
  };
  await sql`
    UPDATE discovery_sessions
    SET objectives = objectives || ${JSON.stringify(patch)}::jsonb,
        updated_at = NOW()
    WHERE conversation_id = ${conversationId};
  `;
}

export async function appendGuardrailEvent(conversationId, guardrailEvent) {
  const sql = getSql();
  await ensureSession(conversationId);
  await sql`
    UPDATE discovery_sessions
    SET guardrail_events = guardrail_events || ${JSON.stringify([guardrailEvent])}::jsonb,
        updated_at = NOW()
    WHERE conversation_id = ${conversationId};
  `;
}

export async function getSession(conversationId) {
  const sql = getSql();
  const rows = await sql`
    SELECT * FROM discovery_sessions
    WHERE conversation_id = ${conversationId}
    LIMIT 1;
  `;
  return rows[0] || null;
}

export async function listRecentSessions(limit = 20) {
  const sql = getSql();
  return sql`
    SELECT conversation_id, status, objectives, guardrail_events, roi_metrics, created_at, updated_at
    FROM discovery_sessions
    ORDER BY created_at DESC
    LIMIT ${limit};
  `;
}
