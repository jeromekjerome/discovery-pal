import crypto from "node:crypto";
import { listSweepCandidates, listExhaustedUnalerted } from "../../lib/db.js";
import { alertExhaustedSession, defaultDeps, processSession } from "../../lib/pipeline.js";

// Stop starting new sessions after this long, leaving headroom under the
// 300s function limit for a session already in flight.
const BUDGET_MS = 120_000;

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// env is a function so the real handler reads process.env per request.
export function createSweepHandler({
  listCandidates = listSweepCandidates,
  processSession: runSession = processSession,
  makeDeps = defaultDeps,
  listExhausted = listExhaustedUnalerted,
  alertExhausted = alertExhaustedSession,
  env = () => process.env,
  now = () => Date.now(),
} = {}) {
  return async function handler(request) {
    const startedAt = now();
    const { CRON_SECRET: secret, DRAFTS_START_AT: startAtRaw } = env();
    if (!secret) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const header = request.headers.get("authorization") || "";
    if (!safeEqual(header, `Bearer ${secret}`)) return Response.json({ error: "Unauthorized" }, { status: 401 });

    const startDate = startAtRaw ? new Date(startAtRaw) : null;
    if (!startDate || Number.isNaN(startDate.getTime())) {
      return Response.json({ processed: [], note: "DRAFTS_START_AT not set" });
    }

    const startAt = startDate.toISOString();
    const candidates = await listCandidates({ startAt, limit: 3 });
    const deps = makeDeps();
    const processed = [];
    const deferred = [];
    for (const conversationId of candidates) {
      if (now() - startedAt >= BUDGET_MS) {
        deferred.push(conversationId);
        continue;
      }
      const result = await runSession(conversationId, deps);
      processed.push({ conversation_id: conversationId, outcome: result.outcome, reason: result.reason });
    }

    // Sessions whose last attempt was killed before it could alert.
    const alerted = [];
    try {
      for (const row of await listExhausted({ startAt, limit: 10 })) {
        await alertExhausted(row, deps);
        alerted.push(row.conversation_id);
      }
    } catch (err) {
      console.error(`[sweep] exhausted-session alert pass failed: ${err?.message || err}`);
    }
    return Response.json({ processed, deferred, alerted });
  };
}

const handler = createSweepHandler();
export const GET = handler;
export const POST = handler;
