import { test } from 'node:test';
import assert from 'node:assert/strict';
import { processSession, defaultDeps } from '../lib/pipeline.js';
import { sendAlert } from '../lib/alert.js';
import { GoogleAuthError } from '../lib/google.js';

const ID = 'c0ffee2026';
const PAL = 'dewald-discovery@tavusinvite.com';
const PROSPECT = 'eric.ezenwanne@commongroundbio.com';
const START_AT = '2026-12-01T00:00:00Z';

const PROPOSAL_JSON = {
  title: 'Automated Logic-Bug Hunting Indicative Workflow Automation Proposal',
  executive_summary: 'Save about $153,790 a year.',
  current_state: { workflow: 'Manual triage.', bottlenecks: [], systems_observed: [] },
  proposed_architecture: { overview: 'Agent pipeline.', components: [], human_in_the_loop: 'Engineer approves.' },
  implementation_phases: [],
  risks_and_compliance: [],
  next_steps: [],
};
const ROI = { assumptions: [], metrics: { complexity_tier: 'Multi-System Orchestration', annual_labor_savings_usd: 153790 } };

const makeSession = (over = {}) => ({
  conversation_id: ID,
  created_at: '2026-12-10T13:59:14.341Z',
  transcript: [{ role: 'user', content: 'hello' }],
  objectives: { '04_scope_and_handoff': { variables: { prospect_email: PROSPECT } } },
  proposal_json: null,
  roi_metrics: null,
  proposal_markdown: null,
  attempts: 0,
  gmail_draft_id: null,
  draft_skipped_reason: null,
  alerted_at: null,
  lease_token: null,
  leased: false,
  ...over,
});

const makeEvent = () => ({
  id: 'evt1',
  start: { dateTime: '2026-12-10T09:00:00-05:00' },
  attendees: [
    { email: 'boardy@boardy.ai' },
    { email: PAL },
    { email: PROSPECT, displayName: 'Eric Ezenwanne' },
    { email: 'jeromekjerome@gmail.com', self: true },
  ],
});

function makeHarness({ session = makeSession(), events = [makeEvent()], existingDraft = null, google = true, config = {} } = {}) {
  const calls = [];
  const rows = new Map([[session.conversation_id, session]]);
  let tokenSeq = 0;
  let dailyClaimed = false;
  const db = {
    eventOwners: new Map(),
    recordOverride: null,
    async getSession(id) { calls.push('getSession'); const r = rows.get(id); return r ? { ...r } : null; },
    async acquireLease(id) {
      calls.push('acquireLease');
      const r = rows.get(id);
      if (!r || r.leased || r.attempts >= 5 || r.gmail_draft_id || r.draft_skipped_reason) return null;
      r.leased = true;
      r.lease_token = `tok-${++tokenSeq}`;
      r.attempts += 1;
      return { ...r };
    },
    async refundAttempt(id, token) {
      calls.push('refundAttempt');
      const r = rows.get(id);
      if (!r || r.lease_token !== token) return false;
      r.attempts = Math.max(r.attempts - 1, 0);
      r.leased = false; r.lease_token = null;
      return true;
    },
    async releaseLease(id, token, error) {
      calls.push(['releaseLease', error]);
      const r = rows.get(id);
      if (!r || r.lease_token !== token) return false;
      r.last_error = error ?? null;
      r.leased = false; r.lease_token = null;
      return true;
    },
    async recordDraft(id, token, fields) {
      calls.push(['recordDraft', fields]);
      const r = rows.get(id);
      if (db.recordOverride) {
        if (db.recordOverride === 'event_conflict' && r.lease_token === token) { r.leased = false; r.lease_token = null; }
        return db.recordOverride;
      }
      if (!r || r.lease_token !== token || r.gmail_draft_id) return 'lease_lost';
      r.gmail_draft_id = fields.gmailDraftId;
      r.calendar_event_id = fields.calendarEventId;
      r.draft_recipient = fields.recipient;
      r.leased = false; r.lease_token = null;
      return 'recorded';
    },
    async markSkipped(id, reason) { calls.push(['markSkipped', reason]); rows.get(id).draft_skipped_reason = reason; },
    async findDraftedSessionForEvent(eventId) { calls.push('findDraftedSessionForEvent'); return db.eventOwners.get(eventId) || null; },
    async markAlerted(id) { calls.push('markAlerted'); rows.get(id).alerted_at = new Date(); },
    async claimDailyAlert(key) {
      calls.push(['claimDailyAlert', key]);
      if (dailyClaimed) return false;
      dailyClaimed = true;
      return true;
    },
  };

  const googleFake = {
    listError: null,
    created: [],
    async listEventsAround(createdAt, windowMinutes) {
      calls.push('listEventsAround');
      assert.ok(createdAt instanceof Date, 'createdAt must be a Date');
      assert.equal(windowMinutes, 30);
      if (googleFake.listError) throw googleFake.listError;
      return events;
    },
    async findDraftByMessageId(messageId) { calls.push(['findDraftByMessageId', messageId]); return existingDraft; },
    async createDraft(raw) { calls.push('createDraft'); googleFake.created.push(raw); return 'draft-new-1'; },
  };

  const gen = {
    error: null,
    async fn(id) {
      calls.push('generateProposal');
      if (gen.error) throw gen.error;
      const r = rows.get(id);
      r.proposal_json = PROPOSAL_JSON; r.roi_metrics = ROI; r.proposal_markdown = '# Proposal';
      return { proposal_json: PROPOSAL_JSON, roi_metrics: ROI, proposal_markdown: '# Proposal' };
    },
  };

  const alerts = [];
  const deps = {
    db,
    google: google ? googleFake : null,
    generateProposal: (...a) => gen.fn(...a),
    alert: async (msg) => { alerts.push(msg); },
    config: { palEmail: PAL, excludeEmails: ['boardy@boardy.ai'], startAt: START_AT, signatureHtml: '<p>Sig</p>', ...config },
    now: () => new Date('2026-12-10T15:00:00Z'),
  };
  return { deps, db, google: googleFake, gen, alerts, calls, row: () => rows.get(session.conversation_id) };
}

const decode = (raw) => Buffer.from(raw, 'base64url').toString('utf8');
const named = (calls, name) => calls.filter((c) => (Array.isArray(c) ? c[0] : c) === name);
const assertLeaseFree = (h) => assert.equal(h.row().lease_token, null, 'lease must be released');

test('drafts a calendar-booked session addressed to the prospect', async () => {
  const h = makeHarness();
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'drafted');
  assert.equal(named(h.calls, 'createDraft').length, 1);
  const msg = decode(h.google.created[0]);
  assert.match(msg, new RegExp(`^To: ${PROSPECT.replace(/\./g, '\\.')}\\r\\n`, 'm'));
  assert.match(msg, /Message-ID: <discovery-pal-c0ffee2026@discovery-pal\.app>/);
  const html = Buffer.from(msg.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
  assert.match(html, /Hi Eric,/);
  assert.match(html, /<p>Sig<\/p>/);
  assert.doesNotMatch(html, /delete before sending/);
  const [, fields] = named(h.calls, 'recordDraft')[0];
  assert.deepEqual(fields, { gmailDraftId: 'draft-new-1', calendarEventId: 'evt1', recipient: PROSPECT });
  assert.deepEqual(named(h.calls, 'findDraftByMessageId')[0][1], '<discovery-pal-c0ffee2026@discovery-pal.app>');
  assert.equal(h.row().gmail_draft_id, 'draft-new-1');
  assertLeaseFree(h);
  assert.equal(h.alerts.length, 0);
});

test('owner notes include recipient mismatch and raw field names', async () => {
  const pj = { ...PROPOSAL_JSON, executive_summary: 'Saves annual_labor_savings_usd per year.' };
  const h = makeHarness({ session: makeSession({
    proposal_json: pj, roi_metrics: ROI, proposal_markdown: '# P',
    objectives: { '04_scope_and_handoff': { variables: { prospect_email: 'eric.ezanwani@commongroundbio.com' } } },
  }) });
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'drafted');
  assert.equal(named(h.calls, 'generateProposal').length, 0, 'existing proposal is reused');
  const msg = decode(h.google.created[0]);
  const html = Buffer.from(msg.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
  assert.match(html, /delete before sending/);
  assert.match(html, /eric\.ezanwani@commongroundbio\.com/);
  assert.match(html, /annual_labor_savings_usd/);
});

test('empty duplicate session gets proposal only, no draft', async () => {
  const h = makeHarness({ session: makeSession({ objectives: {} }) });
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'proposal_only');
  assert.equal(named(h.calls, 'generateProposal').length, 1);
  assert.equal(named(h.calls, 'listEventsAround').length, 0);
  assert.equal(named(h.calls, 'createDraft').length, 0);
  assert.ok(h.row().draft_skipped_reason);
  assertLeaseFree(h);
});

test('session before startAt is not drafted', async () => {
  const h = makeHarness({ config: { startAt: '2026-12-11T00:00:00Z' } });
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'proposal_only');
  assert.equal(named(h.calls, 'generateProposal').length, 1);
  assert.equal(named(h.calls, 'listEventsAround').length, 0);
  assert.ok(h.row().draft_skipped_reason);
  assertLeaseFree(h);
});

test('DRAFTS_START_AT unset means proposal only', async () => {
  for (const startAt of [null, undefined, 'not-a-date']) {
    const h = makeHarness({ config: { startAt } });
    const res = await processSession(ID, h.deps);
    assert.equal(res.outcome, 'proposal_only', String(startAt));
    assert.equal(named(h.calls, 'generateProposal').length, 1);
    assert.equal(named(h.calls, 'listEventsAround').length, 0);
    assert.equal(named(h.calls, 'createDraft').length, 0);
    assertLeaseFree(h);
  }
});

test('defaultDeps leaves startAt null when DRAFTS_START_AT is unset', () => {
  const saved = process.env.DRAFTS_START_AT;
  delete process.env.DRAFTS_START_AT;
  try {
    const d = defaultDeps();
    assert.equal(d.config.startAt, null);
    assert.equal(typeof d.generateProposal, 'function');
    assert.equal(typeof d.alert, 'function');
  } finally {
    if (saved !== undefined) process.env.DRAFTS_START_AT = saved;
  }
});

test('no matching event marks skipped and still generates proposal', async () => {
  const h = makeHarness({ events: [] });
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'proposal_only');
  assert.equal(named(h.calls, 'generateProposal').length, 1);
  assert.deepEqual(named(h.calls, 'markSkipped'), [['markSkipped', 'no matching calendar event']]);
  assert.equal(named(h.calls, 'createDraft').length, 0);
  assertLeaseFree(h);
});

test('proposal failure on a skip path does not mark the session skipped', async () => {
  for (const opts of [{ events: [] }, { session: makeSession({ objectives: {} }) }]) {
    const h = makeHarness(opts);
    h.gen.error = new Error('claude down');
    const res = await processSession(ID, h.deps);
    assert.equal(res.outcome, 'failed');
    assert.equal(h.row().draft_skipped_reason, null);
    assert.equal(h.row().last_error, 'claude down');
    assertLeaseFree(h);
  }
});

test('second session for an already-drafted event is skipped', async () => {
  const h = makeHarness();
  h.db.eventOwners.set('evt1', 'other-session');
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'skipped');
  assert.deepEqual(named(h.calls, 'markSkipped'), [['markSkipped', 'event already drafted by other-session']]);
  assert.equal(named(h.calls, 'createDraft').length, 0);
  assert.equal(named(h.calls, 'generateProposal').length, 1, 'proposal is still generated');
  assert.ok(h.row().proposal_json);
  assertLeaseFree(h);
});

test('adopts an existing draft found by Message-ID', async () => {
  const h = makeHarness({ existingDraft: 'draft-existing-9' });
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'adopted');
  assert.equal(named(h.calls, 'createDraft').length, 0);
  assert.equal(named(h.calls, 'recordDraft')[0][1].gmailDraftId, 'draft-existing-9');
  assert.equal(h.row().gmail_draft_id, 'draft-existing-9');
  assertLeaseFree(h);
});

test('busy when lease is held', async () => {
  const h = makeHarness({ session: makeSession({ leased: true, lease_token: 'someone-else' }) });
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'busy');
  assert.equal(named(h.calls, 'listEventsAround').length, 0);
  assert.equal(named(h.calls, 'generateProposal').length, 0);
  assert.equal(h.row().lease_token, 'someone-else');
});

test('no transcript is skipped before taking the lease', async () => {
  const h = makeHarness({ session: makeSession({ transcript: null }) });
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'skipped');
  assert.equal(named(h.calls, 'acquireLease').length, 0);
  assert.equal(named(h.calls, 'markSkipped').length, 0);
  assert.equal(h.row().attempts, 0);
});

test('lease is taken before any Google or Claude call', async () => {
  const ok = makeHarness();
  await processSession(ID, ok.deps);
  const order = ok.calls.map((c) => (Array.isArray(c) ? c[0] : c));
  const lease = order.indexOf('acquireLease');
  assert.ok(lease >= 0);
  assert.ok(lease < order.indexOf('listEventsAround'));
  assert.ok(lease < order.indexOf('generateProposal'));

  const cal = makeHarness();
  cal.google.listError = new Error('calendar 500');
  const r1 = await processSession(ID, cal.deps);
  assert.equal(r1.outcome, 'failed');
  assert.deepEqual(named(cal.calls, 'releaseLease'), [['releaseLease', 'calendar 500']]);
  assert.equal(cal.row().attempts, 1);
  assertLeaseFree(cal);

  const prop = makeHarness();
  prop.gen.error = new Error('claude 529');
  const r2 = await processSession(ID, prop.deps);
  assert.equal(r2.outcome, 'failed');
  assert.deepEqual(named(prop.calls, 'releaseLease'), [['releaseLease', 'claude 529']]);
  assert.equal(prop.row().attempts, 1);
});

test('refund and release never run without a held lease', async () => {
  const h = makeHarness({ session: makeSession({ attempts: 5 }) });
  h.google.listError = new GoogleAuthError('invalid_grant');
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'busy');
  assert.equal(named(h.calls, 'refundAttempt').length, 0);
  assert.equal(named(h.calls, 'releaseLease').length, 0);
});

test('auth failure refunds the attempt and alerts once per day', async () => {
  const h = makeHarness();
  h.google.listError = new GoogleAuthError('Google refresh token rejected (invalid_grant)');
  const r1 = await processSession(ID, h.deps);
  const r2 = await processSession(ID, h.deps);
  assert.equal(r1.outcome, 'failed');
  assert.equal(r2.outcome, 'failed');
  assert.equal(named(h.calls, 'refundAttempt').length, 2);
  assert.equal(named(h.calls, 'releaseLease').length, 0);
  assert.equal(h.row().attempts, 0);
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0].text, /node --env-file=\.env scripts\/google-auth\.mjs/);
  assert.match(h.alerts[0].text, /GOOGLE_REFRESH_TOKEN/);
  assert.deepEqual(named(h.calls, 'claimDailyAlert')[0], ['claimDailyAlert', 'google_auth']);
  assertLeaseFree(h);
});

test('fifth failure alerts once and marks alerted', async () => {
  const h = makeHarness();
  h.google.listError = new Error('calendar 503');
  const outcomes = [];
  for (let i = 0; i < 6; i++) outcomes.push((await processSession(ID, h.deps)).outcome);
  assert.deepEqual(outcomes, ['failed', 'failed', 'failed', 'failed', 'failed', 'busy']);
  assert.equal(h.row().attempts, 5);
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0].text, new RegExp(ID));
  assert.match(h.alerts[0].text, /calendar 503/);
  assert.match(h.alerts[0].text, /\/api\/generate-proposal/);
  assert.equal(named(h.calls, 'markAlerted').length, 1);
  assert.ok(h.row().alerted_at);
});

test('google not configured keeps today\'s behavior', async () => {
  const h = makeHarness({ google: false });
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'proposal_only');
  assert.equal(named(h.calls, 'generateProposal').length, 1);
  assert.equal(named(h.calls, 'markSkipped').length, 0);
  assertLeaseFree(h);
});

test('alerts about a possible duplicate draft when the lease was lost after createDraft', async () => {
  const h = makeHarness();
  h.db.recordOverride = 'lease_lost';
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'failed');
  assert.equal(named(h.calls, 'createDraft').length, 1);
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0].text, new RegExp(ID));
  assert.match(h.alerts[0].text, /draft-new-1/);
  assert.match(h.alerts[0].text, /delete/i);
});

test('event conflict after createDraft marks skipped and alerts', async () => {
  const h = makeHarness();
  h.db.recordOverride = 'event_conflict';
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'skipped');
  assert.deepEqual(named(h.calls, 'markSkipped'), [['markSkipped', 'event already drafted by another session']]);
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0].text, /draft-new-1/);
  assertLeaseFree(h);
});

test('event conflict while adopting does not alert', async () => {
  const h = makeHarness({ existingDraft: 'draft-existing-9' });
  h.db.recordOverride = 'event_conflict';
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'skipped');
  assert.equal(h.alerts.length, 0);
});

test('never throws, even when the failure handler fails', async () => {
  const h = makeHarness();
  h.google.listError = new Error('calendar 500');
  h.db.releaseLease = async () => { throw new Error('db down'); };
  const res = await processSession(ID, h.deps);
  assert.equal(res.outcome, 'failed');

  const h2 = makeHarness();
  h2.db.getSession = async () => { throw new Error('db unreachable'); };
  const r2 = await processSession(ID, h2.deps);
  assert.equal(r2.outcome, 'failed');
  assert.match(r2.reason, /db unreachable/);
});

// ---------------------------------------------------------------------------
// sendAlert
// ---------------------------------------------------------------------------

test('sendAlert posts to Resend with configured sender and recipient', async () => {
  const sent = [];
  const fetch = async (url, init) => { sent.push({ url, init }); return { ok: true, status: 200, text: async () => '{}' }; };
  await sendAlert({ subject: 'S', text: 'T' }, { fetch, env: { RESEND_API_KEY: 'k', ALERT_EMAIL_TO: 'owner@example.com' } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://api.resend.com/emails');
  assert.equal(sent[0].init.method, 'POST');
  assert.equal(sent[0].init.headers.Authorization, 'Bearer k');
  const body = JSON.parse(sent[0].init.body);
  assert.equal(body.from, 'Discovery PAL <onboarding@resend.dev>');
  assert.deepEqual(body.to, ['owner@example.com']);
  assert.equal(body.subject, 'S');
  assert.equal(body.text, 'T');

  sent.length = 0;
  await sendAlert({ subject: 'S', text: 'T' }, { fetch, env: { RESEND_API_KEY: 'k', ALERT_EMAIL_TO: 'o@x.com', ALERT_FROM: 'Me <me@x.com>' } });
  assert.equal(JSON.parse(sent[0].init.body).from, 'Me <me@x.com>');
});

test('sendAlert never throws and skips fetch without config', async () => {
  let called = 0;
  const orig = console.error;
  console.error = () => {};
  try {
    await sendAlert({ subject: 'S', text: 'T' }, { fetch: async () => { called++; }, env: {} });
    assert.equal(called, 0);
    await sendAlert({ subject: 'S', text: 'T' }, { fetch: async () => { throw new Error('net'); }, env: { RESEND_API_KEY: 'k', ALERT_EMAIL_TO: 'o@x.com' } });
    await sendAlert({ subject: 'S', text: 'T' }, { fetch: async () => ({ ok: false, status: 422, text: async () => 'bad' }), env: { RESEND_API_KEY: 'k', ALERT_EMAIL_TO: 'o@x.com' } });
  } finally {
    console.error = orig;
  }
});

// ---------------------------------------------------------------------------
// Review fixes: config-disabled runs refund; unrecorded draft on failure
// ---------------------------------------------------------------------------

test('config-disabled runs refund the attempt and stay draftable once config is fixed', async () => {
  const h = makeHarness({ google: false, session: makeSession({ proposal_json: PROPOSAL_JSON, roi_metrics: ROI, proposal_markdown: '# P' }) });
  for (let i = 0; i < 6; i++) {
    const r = await processSession(ID, h.deps);
    assert.equal(r.outcome, 'proposal_only');
  }
  assert.equal(h.row().attempts, 0);
  assert.equal(named(h.calls, 'generateProposal').length, 0);
  assert.equal(named(h.calls, 'releaseLease').length, 0);
  assert.equal(named(h.calls, 'markSkipped').length, 0);
  assertLeaseFree(h);

  h.deps.google = h.google;
  const r = await processSession(ID, h.deps);
  assert.equal(r.outcome, 'drafted');
});

test('config-disabled run that generates a proposal successfully also refunds', async () => {
  for (const config of [{ startAt: null }, { palEmail: '' }]) {
    const h = makeHarness({ config });
    const r = await processSession(ID, h.deps);
    assert.equal(r.outcome, 'proposal_only');
    assert.equal(named(h.calls, 'generateProposal').length, 1);
    assert.equal(h.row().attempts, 0);
    assertLeaseFree(h);
  }
});

test('config-disabled proposal failure is still counted', async () => {
  const h = makeHarness({ google: false });
  h.gen.error = new Error('claude down');
  const r = await processSession(ID, h.deps);
  assert.equal(r.outcome, 'failed');
  assert.equal(h.row().attempts, 1);
  assert.deepEqual(named(h.calls, 'releaseLease'), [['releaseLease', 'claude down']]);
  assert.equal(named(h.calls, 'refundAttempt').length, 0);
});

test('empty palEmail disables drafting without marking skipped', async () => {
  const h = makeHarness({ config: { palEmail: '' } });
  const r = await processSession(ID, h.deps);
  assert.equal(r.outcome, 'proposal_only');
  assert.equal(named(h.calls, 'markSkipped').length, 0);
  assert.equal(named(h.calls, 'listEventsAround').length, 0);
  assert.equal(h.row().draft_skipped_reason, null);
});

test('recordDraft throwing after createDraft alerts about the unrecorded draft', async () => {
  const h = makeHarness();
  h.db.recordDraft = async () => { throw new Error('connection reset'); };
  const r = await processSession(ID, h.deps);
  assert.equal(r.outcome, 'failed');
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0].text, new RegExp(ID));
  assert.match(h.alerts[0].text, /draft-new-1/);
  assert.match(h.row().last_error, /connection reset/);
  assert.match(h.row().last_error, /draft-new-1/);
  assertLeaseFree(h);
});

test('duplicate alert is not repeated when event_conflict handling then fails', async () => {
  const h = makeHarness();
  h.db.recordOverride = 'event_conflict';
  h.db.markSkipped = async () => { throw new Error('db blip'); };
  const r = await processSession(ID, h.deps);
  assert.equal(r.outcome, 'failed');
  assert.equal(h.alerts.length, 1);
});

// ---------------------------------------------------------------------------
// Final review: proposal is generated before any Google call
// ---------------------------------------------------------------------------

test('proposal is generated even when Google auth fails on the calendar lookup', async () => {
  const orig = console.error;
  console.error = () => {};
  try {
    const h = makeHarness();
    h.google.listError = new GoogleAuthError('Google refresh token rejected (invalid_grant)');
    const r = await processSession(ID, h.deps);
    assert.equal(r.outcome, 'failed');
    assert.equal(named(h.calls, 'generateProposal').length, 1);
    assert.ok(h.row().proposal_json, 'proposal saved');
    assert.equal(h.row().attempts, 0, 'auth failure refunds');
    const order = h.calls.map((c) => (Array.isArray(c) ? c[0] : c));
    assert.ok(order.indexOf('generateProposal') < order.indexOf('listEventsAround'));
    assertLeaseFree(h);
  } finally {
    console.error = orig;
  }
});

test('proposal is generated even when the calendar lookup fails with a 5xx', async () => {
  const orig = console.error;
  console.error = () => {};
  try {
    const h = makeHarness();
    h.google.listError = new Error('calendar 500');
    const r = await processSession(ID, h.deps);
    assert.equal(r.outcome, 'failed');
    assert.equal(named(h.calls, 'generateProposal').length, 1);
    assert.ok(h.row().proposal_json);
    assert.equal(h.row().attempts, 1);
  } finally {
    console.error = orig;
  }
});

test('defaultDeps loads the bundled signature without a BOM', () => {
  const warn = console.warn;
  const warnings = [];
  console.warn = (m) => { warnings.push(m); };
  try {
    const d = defaultDeps();
    assert.ok(d.config.signatureHtml.trim().length > 0);
    assert.notEqual(d.config.signatureHtml.charCodeAt(0), 0xfeff);
    assert.ok(!warnings.some((m) => /signature/.test(m)), 'no signature warning');
  } finally {
    console.warn = warn;
  }
});
