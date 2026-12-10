import crypto from "node:crypto";
import { listSweepCandidates } from "../../lib/db.js";
import { defaultDeps, processSession } from "../../lib/pipeline.js";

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
  env = () => process.env,
} = {}) {
  return async function handler(request) {
    const { CRON_SECRET: secret, DRAFTS_START_AT: startAtRaw } = env();
    if (!secret) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const header = request.headers.get("authorization") || "";
    if (!safeEqual(header, `Bearer ${secret}`)) return Response.json({ error: "Unauthorized" }, { status: 401 });

    const startDate = startAtRaw ? new Date(startAtRaw) : null;
    if (!startDate || Number.isNaN(startDate.getTime())) {
      return Response.json({ processed: [], note: "DRAFTS_START_AT not set" });
    }

    const candidates = await listCandidates({ startAt: startDate.toISOString(), limit: 3 });
    const deps = makeDeps();
    const processed = [];
    for (const conversationId of candidates) {
      const result = await runSession(conversationId, deps);
      processed.push({ conversation_id: conversationId, outcome: result.outcome, reason: result.reason });
    }
    return Response.json({ processed });
  };
}

const handler = createSweepHandler();
export const GET = handler;
export const POST = handler;
