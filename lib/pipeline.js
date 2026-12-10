// Orchestrates proposal generation and Gmail draft creation for one session.
// Called by the Tavus webhook and the sweep cron. Never throws to its caller.

import { readFileSync } from 'node:fs';
import * as realDb from './db.js';
import { createGoogleClient, googleConfigured, GoogleAuthError } from './google.js';
import { generateProposalForSession } from './proposal.js';
import { sendAlert } from './alert.js';
import {
  findMatchingEvent, resolveRecipients, buildOwnerNotes, firstNameFor,
  buildSubject, renderDraftHtml, buildRawMessage,
} from './draft.js';

const MAX_ATTEMPTS = 5;
const WINDOW_MINUTES = 30;

let warnedNoStartAt = false;
let warnedNoPalEmail = false;
let warnedNoSignature = false;

export function defaultDeps() {
  const env = process.env;
  let startAt = env.DRAFTS_START_AT || null;
  if (!startAt || Number.isNaN(new Date(startAt).getTime())) {
    if (!warnedNoStartAt) {
      console.warn('[pipeline] DRAFTS_START_AT unset or invalid; Gmail drafting disabled (proposal only).');
      warnedNoStartAt = true;
    }
    startAt = null;
  }

  let signatureHtml = '';
  let signatureProblem = null;
  try {
    signatureHtml = readFileSync(new URL('../config/signature.html', import.meta.url), 'utf8').replace(/^\uFEFF/, '');
    if (!signatureHtml.trim()) signatureProblem = 'is empty';
  } catch (err) {
    signatureProblem = `could not be read (${err.message})`;
  }
  if (signatureProblem && !warnedNoSignature) {
    console.warn(`[pipeline] config/signature.html ${signatureProblem}; drafts will have no signature. Check vercel.json includeFiles.`);
    warnedNoSignature = true;
  }

  if (!String(env.DISCOVERY_PAL_INVITE_EMAIL || '').trim() && !warnedNoPalEmail) {
    console.warn('[pipeline] DISCOVERY_PAL_INVITE_EMAIL unset; Gmail drafting disabled (proposal only).');
    warnedNoPalEmail = true;
  }

  const configured = googleConfigured(env);
  if (!configured) console.warn('[pipeline] Google not configured; proposal only.');

  return {
    db: realDb,
    google: configured ? createGoogleClient({ fetch: globalThis.fetch, env }) : null,
    generateProposal: generateProposalForSession,
    alert: (msg) => sendAlert(msg, { fetch: globalThis.fetch, env }),
    config: {
      palEmail: env.DISCOVERY_PAL_INVITE_EMAIL || '',
      excludeEmails: String(env.DRAFT_EXCLUDE_EMAILS || '').split(',').map((s) => s.trim()).filter(Boolean),
      startAt,
      signatureHtml,
    },
    now: () => new Date(),
  };
}

const messageIdFor = (id) => `<discovery-pal-${id}@discovery-pal.app>`;

function hasObjectives(objectives) {
  return Boolean(objectives && typeof objectives === 'object' && Object.keys(objectives).length > 0);
}

// Eligible only when both times parse and created >= start (fails closed).
function ineligibleReason(row, startAt) {
  if (!hasObjectives(row.objectives)) return { reason: 'no objectives captured', permanent: true };
  const start = startAt ? new Date(startAt).getTime() : NaN;
  if (Number.isNaN(start)) return { reason: 'DRAFTS_START_AT not set', permanent: false };
  const created = new Date(row.created_at).getTime();
  if (!(created >= start)) return { reason: 'session created before DRAFTS_START_AT', permanent: true };
  return null;
}

/**
 * @returns {Promise<{ outcome: 'drafted'|'adopted'|'skipped'|'proposal_only'|'failed'|'busy', reason?: string }>}
 */
export async function processSession(conversationId, deps) {
  let lease = null;
  let d = deps;
  const state = { createdDraftId: null, duplicateAlerted: false };
  try {
    d = d || defaultDeps();
    const { db } = d;

    const session = await db.getSession(conversationId);
    if (!session) return { outcome: 'skipped', reason: 'session not found' };
    if (!session.transcript) return { outcome: 'skipped', reason: 'no transcript' };

    lease = await db.acquireLease(conversationId);
    if (!lease) return { outcome: 'busy' };
    return await runLeased(conversationId, lease, d, state);
  } catch (err) {
    const message = err?.message || String(err);
    if (lease && d) await handleFailure(conversationId, lease, err, message, d, state);
    else console.error(`[pipeline] ${conversationId} failed before lease: ${message}`);
    return { outcome: 'failed', reason: message };
  }
}

async function ensureProposal(row, d) {
  if (row.proposal_markdown && row.proposal_json) {
    return { proposal_json: row.proposal_json, roi_metrics: row.roi_metrics };
  }
  const p = await d.generateProposal(row.conversation_id);
  return { proposal_json: p.proposal_json, roi_metrics: p.roi_metrics };
}

async function runLeased(id, lease, d, state) {
  const { db, google, config } = d;
  const token = lease.lease_token;
  const row = { ...lease, conversation_id: id };

  const bad = ineligibleReason(row, config.startAt);
  if (bad?.permanent) {
    await ensureProposal(row, d);
    await db.markSkipped(id, bad.reason);
    await db.releaseLease(id, token, null);
    return { outcome: 'proposal_only', reason: bad.reason };
  }

  // Drafting disabled by configuration: not a property of the session, so a
  // successful run refunds its attempt and the session stays draftable once
  // config is fixed. A generateProposal failure goes through the normal
  // failure path (attempt counted).
  const disabled = bad?.reason
    || (!google && 'google not configured')
    || (!String(config.palEmail || '').trim() && 'DISCOVERY_PAL_INVITE_EMAIL not set');
  if (disabled) {
    await ensureProposal(row, d);
    await db.refundAttempt(id, token);
    return { outcome: 'proposal_only', reason: disabled };
  }

  // Generate the proposal before touching Google so a Calendar or Gmail
  // failure (auth or 5xx) never costs the prospect their proposal.
  const proposal = await ensureProposal(row, d);

  const events = await google.listEventsAround(new Date(row.created_at), WINDOW_MINUTES);
  const event = findMatchingEvent(events, config.palEmail, row.created_at, WINDOW_MINUTES);
  if (!event) {
    await db.markSkipped(id, 'no matching calendar event');
    await db.releaseLease(id, token, null);
    return { outcome: 'proposal_only', reason: 'no matching calendar event' };
  }

  const owner = await db.findDraftedSessionForEvent(event.id);
  if (owner && owner !== id) {
    const reason = `event already drafted by ${owner}`;
    await db.markSkipped(id, reason);
    await db.releaseLease(id, token, null);
    return { outcome: 'skipped', reason };
  }

  const prospectEmail = row.objectives?.['04_scope_and_handoff']?.variables?.prospect_email;
  const { to, recipientNote } = resolveRecipients(event, { excludeEmails: config.excludeEmails, prospectEmail });
  const recipient = to.join(', ') || null;

  const existing = await google.findDraftByMessageId(messageIdFor(id));
  if (existing) {
    const result = await db.recordDraft(id, token, { gmailDraftId: existing, calendarEventId: event.id, recipient });
    return afterRecord(id, result, { createdDraftId: null, adopted: true, d, state });
  }

  const ownerNotes = buildOwnerNotes({ recipientNote, proposalJson: proposal.proposal_json });
  const firstName = firstNameFor(event, to);

  const html = renderDraftHtml(proposal.proposal_json, proposal.roi_metrics, {
    firstName, ownerNotes, signatureHtml: config.signatureHtml,
  });
  const subject = buildSubject(proposal.proposal_json?.title, to.length > 0);
  const raw = buildRawMessage({ to, subject, html, conversationId: id });
  const draftId = await google.createDraft(raw);
  state.createdDraftId = draftId;

  const result = await db.recordDraft(id, token, { gmailDraftId: draftId, calendarEventId: event.id, recipient });
  return afterRecord(id, result, { createdDraftId: draftId, adopted: false, d, state });
}

async function afterRecord(id, result, { createdDraftId, adopted, d, state }) {
  if (result === 'recorded') return { outcome: adopted ? 'adopted' : 'drafted' };

  if (createdDraftId) {
    state.duplicateAlerted = true;
    await duplicateAlert(d, id, createdDraftId, result);
  }

  if (result === 'event_conflict') {
    const reason = 'event already drafted by another session';
    await d.db.markSkipped(id, reason);
    return { outcome: 'skipped', reason };
  }
  return { outcome: 'failed', reason: 'lease lost before the draft was recorded' };
}

/** Alert text for a session that reached the retry limit. */
export function exhaustionAlert(id, attempts, lastError) {
  return {
    subject: `Discovery PAL: session ${id} failed ${attempts} times`,
    text: [
      `Session ${id} has reached the retry limit.`,
      `Last error: ${lastError}`,
      'Action: trigger /api/generate-proposal for this session or check Vercel logs.',
    ].join('\n'),
  };
}

const UNFINISHED_RUN = 'run did not finish (likely hit the 300s function limit)';

/**
 * Retry-limit alert for a session whose final attempt never reached
 * handleFailure (platform timeout or crash). Used by the sweep.
 */
export async function alertExhaustedSession({ conversation_id: id, last_error: lastError }, d) {
  await safeAlert(d, exhaustionAlert(id, MAX_ATTEMPTS, lastError || UNFINISHED_RUN));
  await d.db.markAlerted(id);
}

function duplicateAlert(d, id, draftId, why) {
  return safeAlert(d, {
    subject: `Discovery PAL: possible duplicate Gmail draft (${id})`,
    text: [
      `Session ${id} created Gmail draft ${draftId}, but it could not be recorded (${why}).`,
      'A duplicate draft may exist in Gmail. Delete the extra draft before sending anything.',
    ].join('\n'),
  });
}

async function safeAlert(d, msg) {
  try {
    await d.alert(msg);
  } catch (err) {
    console.error(`[pipeline] alert failed: ${err?.message || err}`);
  }
}

async function handleFailure(id, lease, err, message, d, state = {}) {
  const { db } = d;
  const token = lease.lease_token;
  try {
    if (state.createdDraftId && !state.duplicateAlerted) {
      state.duplicateAlerted = true;
      await duplicateAlert(d, id, state.createdDraftId, message);
    }
    const lastError = state.createdDraftId
      ? `${message} (unrecorded Gmail draft ${state.createdDraftId} may be a duplicate)`
      : message;
    if (err instanceof GoogleAuthError || err?.name === 'GoogleAuthError') {
      console.error(`[pipeline] ${id} Google auth failure: ${message}`);
      await db.refundAttempt(id, token);
      if (await db.claimDailyAlert('google_auth')) {
        await safeAlert(d, {
          subject: 'Discovery PAL: Google authorization failed',
          text: [
            `Google rejected the app's credentials while processing session ${id}: ${message}`,
            'Re-run `node --env-file=.env scripts/google-auth.mjs` and update GOOGLE_REFRESH_TOKEN in Vercel.',
            'Sessions retry automatically once authorization works again.',
          ].join('\n'),
        });
      }
      return;
    }

    console.error(`[pipeline] ${id} attempt ${lease.attempts} failed: ${message}`);
    await db.releaseLease(id, token, lastError);
    if (lease.attempts >= MAX_ATTEMPTS && !lease.alerted_at) {
      await safeAlert(d, exhaustionAlert(id, lease.attempts, message));
      await db.markAlerted(id);
    }
  } catch (handlerErr) {
    console.error(`[pipeline] ${id} failure handler error: ${handlerErr?.message || handlerErr}`);
  }
}
