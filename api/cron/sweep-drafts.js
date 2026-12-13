import crypto from "node:crypto";
import { listSweepCandidates, listExhaustedUnalerted, claimDailyAlert } from "../../lib/db.js";
import { alertExhaustedSession, defaultDeps, processSession } from "../../lib/pipeline.js";
import { createGoogleClient, googleConfigured } from "../../lib/google.js";
import { sendAlert } from "../../lib/alert.js";
import { inviteUpcoming } from "../../lib/invite.js";
import { findOpenDealByEmail } from "../../lib/deals-db.js";
import Anthropic from "@anthropic-ai/sdk";
import * as researchDb from "../../lib/research-db.js";
import { researchUpcoming } from "../../lib/research-step.js";
import { researchProspect } from "../../lib/research.js";

// Stop starting new sessions after this long, leaving headroom under the
// 300s function limit for a session already in flight.
const BUDGET_MS = 120_000;
// A hung calendar call must not starve drafting.
const INVITE_TIMEOUT_MS = 30_000;
// Research uses only what is left after drafting: no new research call starts after this.
const RESEARCH_DEADLINE_MS = 220_000;

// Adds the PAL to upcoming Calendly discovery bookings. Independent of
// DRAFTS_START_AT; returns null when Google isn't configured.
async function defaultInvite() {
  const env = process.env;
  if (!googleConfigured(env)) return null;
  const google = createGoogleClient({ env });
  return inviteUpcoming({ google, env, claimDailyAlert, alert: sendAlert, findOpenDealByEmail });
}

// Researches upcoming bookings in the time the run has left. Needs Google and an Anthropic key.
async function defaultResearch({ deadline }) {
  const env = process.env;
  if (!googleConfigured(env) || !env.ANTHROPIC_API_KEY) return { skipped: "not configured" };
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const model = String(env.RESEARCH_MODEL || "").trim() || "claude-opus-5-5";
  return researchUpcoming({
    google: createGoogleClient({ env }),
    db: researchDb,
    research: (args) => researchProspect({ client, model, ...args }),
    env, deadline, claimDailyAlert, alert: sendAlert, findOpenDealByEmail,
  });
}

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
  invite = defaultInvite,
  inviteTimeoutMs = INVITE_TIMEOUT_MS,
  research = defaultResearch,
  researchDeadlineMs = RESEARCH_DEADLINE_MS,
  env = () => process.env,
  now = () => Date.now(),
} = {}) {
  return async function handler(request) {
    const startedAt = now();
    const { CRON_SECRET: secret, DRAFTS_START_AT: startAtRaw } = env();
    if (!secret) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const header = request.headers.get("authorization") || "";
    if (!safeEqual(header, `Bearer ${secret}`)) return Response.json({ error: "Unauthorized" }, { status: 401 });

    // Runs first and never blocks drafting: a failure is reported, not thrown.
    let invites;
    try {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`invite step timed out after ${inviteTimeoutMs}ms`)), inviteTimeoutMs);
      });
      try {
        invites = await Promise.race([invite(), timeout]);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      console.error(`[sweep] invite step failed: ${err?.message || err}`);
      invites = { error: String(err?.message || err) };
    }

    // Last, in whatever time drafting left; never fails the sweep.
    const runResearch = async () => {
      try {
        return await research({ deadline: startedAt + researchDeadlineMs });
      } catch (err) {
        console.error(`[sweep] research step failed: ${err?.message || err}`);
        return { error: String(err?.message || err) };
      }
    };

    const startDate = startAtRaw ? new Date(startAtRaw) : null;
    if (!startDate || Number.isNaN(startDate.getTime())) {
      return Response.json({ invites, processed: [], note: "DRAFTS_START_AT not set", research: await runResearch() });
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
    return Response.json({ invites, processed, deferred, alerted, research: await runResearch() });
  };
}

const handler = createSweepHandler();
export const GET = handler;
export const POST = handler;
