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
    SELECT conversation_id, status, objectives, guardrail_events, roi_metrics, created_at, updated_at,
           gmail_draft_id, last_error, draft_skipped_reason, attempts
    FROM discovery_sessions
    ORDER BY created_at DESC
    LIMIT ${limit};
  `;
}

export async function updateSessionStatus(conversationId, status) {
  const sql = getSql();
  await ensureSession(conversationId, { status });
  await sql`
    UPDATE discovery_sessions
    SET status = CASE
          WHEN ${status}::text = 'ended' AND status IN ('draft_ready', 'proposal_ready') THEN status
          ELSE ${status}::text
        END,
        updated_at = NOW()
    WHERE conversation_id = ${conversationId};
  `;
}

export async function saveTranscript(conversationId, transcript) {
  const sql = getSql();
  await ensureSession(conversationId);
  await sql`
    UPDATE discovery_sessions
    SET transcript = ${JSON.stringify(transcript)}::jsonb,
        status = CASE WHEN status IN ('proposal_ready', 'draft_ready') THEN status ELSE 'transcript_ready' END,
        updated_at = NOW()
    WHERE conversation_id = ${conversationId};
  `;
}

export async function savePerceptionAnalysis(conversationId, analysis) {
  const sql = getSql();
  await ensureSession(conversationId);
  await sql`
    UPDATE discovery_sessions
    SET perception_analysis = ${JSON.stringify(analysis)}::jsonb,
        updated_at = NOW()
    WHERE conversation_id = ${conversationId};
  `;
}

export async function saveProposal(conversationId, { roiMetrics, proposalMarkdown, proposalJson }) {
  const sql = getSql();
  await ensureSession(conversationId);
  await sql`
    UPDATE discovery_sessions
    SET roi_metrics = ${JSON.stringify(roiMetrics)}::jsonb,
        proposal_markdown = ${proposalMarkdown},
        proposal_json = ${JSON.stringify(proposalJson)}::jsonb,
        status = CASE WHEN status = 'draft_ready' THEN status ELSE 'proposal_ready' END,
        updated_at = NOW()
    WHERE conversation_id = ${conversationId};
  `;
}

export async function acquireLease(conversationId) {
  const sql = getSql();
  const rows = await sql`
    UPDATE discovery_sessions
    SET lease_until = NOW() + interval '5 minutes',
        lease_token = gen_random_uuid()::text,
        attempts = attempts + 1,
        updated_at = NOW()
    WHERE conversation_id = ${conversationId}
      AND gmail_draft_id IS NULL
      AND draft_skipped_reason IS NULL
      AND attempts < 5
      AND (lease_until IS NULL OR lease_until < NOW())
    RETURNING *;
  `;
  return rows[0] || null;
}

export async function refundAttempt(conversationId, leaseToken) {
  const sql = getSql();
  const rows = await sql`
    UPDATE discovery_sessions
    SET attempts = GREATEST(attempts - 1, 0),
        lease_until = NULL,
        lease_token = NULL,
        updated_at = NOW()
    WHERE conversation_id = ${conversationId}
      AND lease_token = ${leaseToken}
    RETURNING conversation_id;
  `;
  return rows.length > 0;
}

export async function releaseLease(conversationId, leaseToken, error) {
  const sql = getSql();
  const rows = await sql`
    UPDATE discovery_sessions
    SET last_error = ${error ?? null},
        lease_until = NULL,
        lease_token = NULL,
        updated_at = NOW()
    WHERE conversation_id = ${conversationId}
      AND lease_token = ${leaseToken}
    RETURNING conversation_id;
  `;
  return rows.length > 0;
}

// Returns 'recorded' | 'lease_lost' | 'event_conflict'.
export async function recordDraft(conversationId, leaseToken, { gmailDraftId, calendarEventId, recipient }) {
  const sql = getSql();
  try {
    const rows = await sql`
      UPDATE discovery_sessions
      SET gmail_draft_id = ${gmailDraftId},
          calendar_event_id = ${calendarEventId ?? null},
          draft_recipient = ${recipient ?? null},
          status = 'draft_ready',
          last_error = NULL,
          lease_until = NULL,
          lease_token = NULL,
          updated_at = NOW()
      WHERE conversation_id = ${conversationId}
        AND lease_token = ${leaseToken}
        AND gmail_draft_id IS NULL
      RETURNING conversation_id;
    `;
    return rows.length > 0 ? "recorded" : "lease_lost";
  } catch (err) {
    if (err?.code !== "23505") throw err;
    await sql`
      UPDATE discovery_sessions
      SET lease_until = NULL,
          lease_token = NULL,
          updated_at = NOW()
      WHERE conversation_id = ${conversationId}
        AND lease_token = ${leaseToken};
    `;
    return "event_conflict";
  }
}

export async function markSkipped(conversationId, reason) {
  const sql = getSql();
  await sql`
    UPDATE discovery_sessions
    SET draft_skipped_reason = ${reason},
        updated_at = NOW()
    WHERE conversation_id = ${conversationId};
  `;
}

export async function findDraftedSessionForEvent(calendarEventId) {
  const sql = getSql();
  const rows = await sql`
    SELECT conversation_id FROM discovery_sessions
    WHERE calendar_event_id = ${calendarEventId}
      AND gmail_draft_id IS NOT NULL
    LIMIT 1;
  `;
  return rows[0]?.conversation_id || null;
}

export async function listSweepCandidates({ startAt, limit = 3 }) {
  const sql = getSql();
  const rows = await sql`
    SELECT conversation_id FROM discovery_sessions
    WHERE transcript IS NOT NULL
      AND objectives <> '{}'::jsonb
      AND gmail_draft_id IS NULL
      AND draft_skipped_reason IS NULL
      AND attempts < 5
      AND created_at >= ${startAt}
      AND created_at > NOW() - interval '7 days'
      AND (lease_until IS NULL OR lease_until < NOW())
    ORDER BY created_at ASC
    LIMIT ${limit};
  `;
  return rows.map((r) => r.conversation_id);
}

// Sessions that used all 5 attempts but were never alerted: the final run was
// killed (timeout, crash) before its failure handler could alert.
export async function listExhaustedUnalerted({ startAt, limit = 10 }) {
  const sql = getSql();
  const rows = await sql`
    SELECT conversation_id, last_error FROM discovery_sessions
    WHERE attempts >= 5
      AND alerted_at IS NULL
      AND gmail_draft_id IS NULL
      AND draft_skipped_reason IS NULL
      AND (lease_until IS NULL OR lease_until < NOW())
      AND created_at >= ${startAt}
      AND created_at > NOW() - interval '7 days'
    ORDER BY created_at ASC
    LIMIT ${limit};
  `;
  return rows.map((r) => ({ conversation_id: r.conversation_id, last_error: r.last_error }));
}

export async function markAlerted(conversationId) {
  const sql = getSql();
  await sql`
    UPDATE discovery_sessions
    SET alerted_at = NOW(), updated_at = NOW()
    WHERE conversation_id = ${conversationId};
  `;
}

export async function claimDailyAlert(key) {
  const sql = getSql();
  const rows = await sql`
    INSERT INTO app_alerts (key, sent_at)
    VALUES (${key}, NOW())
    ON CONFLICT (key) DO UPDATE SET sent_at = NOW()
      WHERE app_alerts.sent_at < NOW() - interval '24 hours'
    RETURNING key;
  `;
  return rows.length > 0;
}
