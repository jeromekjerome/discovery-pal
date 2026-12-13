// Data access for pre-call prospect research, one row per calendar event. One query per
// function, no business logic: the research step receives this module as `db`.
import { getSql } from "./db.js";

export const MAX_ATTEMPTS = 3;

export async function getResearch(eventId) {
  const rows = await getSql()`SELECT * FROM prospect_research WHERE calendar_event_id = ${eventId} LIMIT 1;`;
  return rows[0] || null;
}

// Starts an attempt: counts it up front, so a run killed mid-research still uses up an attempt.
// A row that is done, or out of attempts, comes back unchanged with claimed = false.
export async function claimResearch({ eventId, eventType, email }) {
  const rows = await getSql()`
    INSERT INTO prospect_research (calendar_event_id, event_type, prospect_email, status, attempts, last_attempt_at)
    VALUES (${eventId}, ${eventType}, ${String(email || "").toLowerCase() || null}, 'pending', 1, NOW())
    ON CONFLICT (calendar_event_id) DO UPDATE
      SET status = 'pending', attempts = prospect_research.attempts + 1, last_attempt_at = NOW(),
          prospect_email = EXCLUDED.prospect_email, updated_at = NOW()
      WHERE prospect_research.status <> 'done' AND prospect_research.attempts < ${MAX_ATTEMPTS}
    RETURNING *;`;
  if (rows[0]) return { ...rows[0], claimed: true };
  return { ...(await getResearch(eventId)), claimed: false };
}

export async function saveResearchDone(eventId, brief) {
  await getSql()`
    UPDATE prospect_research SET status = 'done', brief = ${JSON.stringify(brief)}::jsonb, error = NULL, updated_at = NOW()
    WHERE calendar_event_id = ${eventId};`;
}

export async function saveResearchFailed(eventId, message) {
  await getSql()`
    UPDATE prospect_research SET status = 'failed', error = ${String(message).slice(0, 500)}, updated_at = NOW()
    WHERE calendar_event_id = ${eventId};`;
}

// Stores a reused brief (a closing booking reusing its discovery research) without an attempt.
export async function saveReusedBrief({ eventId, eventType, email, brief }) {
  await getSql()`
    INSERT INTO prospect_research (calendar_event_id, event_type, prospect_email, status, attempts, brief)
    VALUES (${eventId}, ${eventType}, ${String(email || "").toLowerCase() || null}, 'done', 0, ${JSON.stringify(brief)}::jsonb)
    ON CONFLICT (calendar_event_id) DO NOTHING;`;
}

export async function findFreshBriefByEmail(email, days = 60) {
  const rows = await getSql()`
    SELECT * FROM prospect_research
    WHERE LOWER(prospect_email) = LOWER(${String(email || "").trim()}) AND status = 'done'
      AND updated_at > NOW() - make_interval(days => ${days})
    ORDER BY updated_at DESC LIMIT 1;`;
  return rows[0] || null;
}

export async function countResearchToday() {
  const rows = await getSql()`
    SELECT COUNT(*)::int AS n FROM prospect_research
    WHERE last_attempt_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';`;
  return rows[0]?.n ?? 0;
}
