import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findRawFieldNames, buildSubject, renderDraftHtml, buildRawMessage, buildOwnerNotes, firstNameFor,
} from '../lib/draft.js';

const TITLE = 'Automated Logic-Bug Hunting Across Verified Code and LLM-Agent Simulations: Indicative Workflow Automation Proposal';

const proposal = (over = {}) => ({
  title: TITLE,
  executive_summary: 'Save about $153,790 a year.',
  current_state: { workflow: 'Manual triage.', bottlenecks: ['Slow review'], systems_observed: ['GitHub'] },
  proposed_architecture: { overview: 'Agent pipeline.', components: ['Runner'], human_in_the_loop: 'Engineer approves.' },
  implementation_phases: [{ phase: 'Phase 1', duration_weeks: 4, deliverables: ['Prototype'] }],
  risks_and_compliance: ['Data privacy'],
  next_steps: ['Kickoff call'],
  ...over,
});

const roi = (over = {}) => ({
  inputs: {},
  assumptions: ['70% automation rate'],
  metrics: {
    complexity_tier: 'Multi-System Orchestration',
    annual_manual_hours: 3380,
    annual_hours_saved: 2366,
    annual_labor_savings_usd: 153790,
    estimated_build_cost_usd: 22000,
    monthly_run_cost_usd: 600,
    net_annual_savings_usd: 146590,
    payback_months: 1.8,
    first_year_roi_pct: 566,
    ...over,
  },
});

const opts = { ownerNotes: [], signatureHtml: '<p>Sig</p>' };
const decode = (raw) => Buffer.from(raw, 'base64url').toString('utf8');

test('flags raw field names', () => {
  assert.deepEqual(findRawFieldNames('annual_labor_savings_usd of 153790 and payback'), ['annual_labor_savings_usd']);
  assert.deepEqual(findRawFieldNames('Plain prose with nothing odd.'), []);
});

test('subject truncates at word boundary and prefixes when no recipient', () => {
  const s = buildSubject(TITLE, false);
  assert.ok(s.startsWith('[ADD RECIPIENT] Proposal draft: '));
  assert.ok(s.length <= 96, `length ${s.length}`);
  const title = s.slice('[ADD RECIPIENT] Proposal draft: '.length);
  assert.ok(TITLE.startsWith(title));
  assert.ok(TITLE[title.length] === ' ', 'ends on a whole word');
  assert.equal(buildSubject('Short', true), 'Proposal draft: Short');
});

test('html escapes model text', () => {
  const html = renderDraftHtml(proposal({ executive_summary: '<script>alert(1)</script>' }), roi(), opts);
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('<script>'));
});

test('html includes ROI figures formatted as dollars', () => {
  const html = renderDraftHtml(proposal(), roi(), opts);
  assert.ok(html.includes('$153,790'));
  assert.ok(html.includes('1.8 months'));
  assert.ok(html.includes('<p>Sig</p>'));
});

test('owner notes render above the greeting and greeting uses first name', () => {
  const html = renderDraftHtml(proposal(), roi(), { ...opts, firstName: 'Eric', ownerNotes: ['Check the recipient'] });
  const n = html.indexOf('Check the recipient');
  assert.ok(n !== -1 && n < html.indexOf('Hi Eric,'));
  assert.ok(html.includes('Note to you, delete before sending'));
  const plain = renderDraftHtml(proposal(), roi(), opts);
  assert.ok(plain.includes('Hi,'));
  assert.ok(!plain.includes('Note to you'));
});

test('negative or null payback renders N/A', () => {
  for (const v of [-3, null]) {
    const html = renderDraftHtml(proposal(), roi({ payback_months: v }), opts);
    assert.ok(html.includes('N/A'));
    assert.ok(!html.includes('-3 months'));
  }
});

test('negative net savings and ROI render N/A', () => {
  const html = renderDraftHtml(proposal(), roi({ net_annual_savings_usd: -12000, first_year_roi_pct: -40 }), opts);
  assert.ok(!html.includes('$-'));
  assert.ok(!html.includes('-40%'));
  assert.ok(!html.includes('-12,000'));
  const missing = renderDraftHtml(proposal(), roi({ net_annual_savings_usd: undefined, first_year_roi_pct: undefined }), opts);
  assert.ok(!missing.includes('undefined'));
  assert.ok(!missing.includes('$0<'));
});

test('raw message headers', () => {
  const msg = decode(buildRawMessage({ to: ['a@x.com', 'b@y.com'], subject: 'Hello', html: '<p>Hi</p>', conversationId: 'c0b7' }));
  assert.ok(msg.includes('To: a@x.com, b@y.com\r\n'));
  assert.ok(msg.includes('Message-ID: <discovery-pal-c0b7@discovery-pal.app>'));
  assert.ok(msg.includes('X-Discovery-Pal-Session: c0b7'));
  assert.ok(msg.includes('Content-Type: text/html; charset=UTF-8'));
  const body = msg.split('\r\n\r\n')[1];
  assert.equal(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8'), '<p>Hi</p>');

  const enc = decode(buildRawMessage({ to: ['a@x.com'], subject: 'Proposal – café', html: 'x', conversationId: 'c' }));
  assert.match(enc, /Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=/);

  const none = decode(buildRawMessage({ to: [], subject: 'S', html: 'x', conversationId: 'c' }));
  assert.ok(!/^To:/m.test(none));
});

test('truncated subject never ends in punctuation', () => {
  const s = buildSubject(TITLE, true);
  assert.equal(s, 'Proposal draft: Automated Logic-Bug Hunting Across Verified Code and LLM-Agent Simulations');
  assert.doesNotMatch(s, /[\s:;,.\-\u2013\u2014]$/);
  const dashed = buildSubject(`${'Word '.repeat(14)}Stuff \u2014 and more words to push past the limit`, true);
  assert.doesNotMatch(dashed, /[\s:;,.\-\u2013\u2014]$/);
  assert.equal(buildSubject('Short: and fine.', true), 'Proposal draft: Short: and fine.', 'untruncated titles keep punctuation');
});

test('buildOwnerNotes collects the recipient note and raw field names', () => {
  assert.deepEqual(buildOwnerNotes({ recipientNote: null, proposalJson: { executive_summary: 'Plain.' } }), []);
  const notes = buildOwnerNotes({
    recipientNote: 'Check the recipient.',
    proposalJson: { executive_summary: 'Saves annual_labor_savings_usd and annual_labor_savings_usd per year.' },
  });
  assert.equal(notes.length, 2);
  assert.equal(notes[0], 'Check the recipient.');
  assert.match(notes[1], /\(annual_labor_savings_usd\)/);
  assert.deepEqual(buildOwnerNotes({}), []);
});

test('firstNameFor uses the displayName of the first To attendee', () => {
  const event = { attendees: [{ email: 'Eric@x.com', displayName: '  Eric Ezenwanne ' }, { email: 'b@x.com' }] };
  assert.equal(firstNameFor(event, ['eric@X.com']), 'Eric');
  assert.equal(firstNameFor(event, ['b@x.com']), undefined);
  assert.equal(firstNameFor(event, []), undefined);
  assert.equal(firstNameFor({}, ['a@x.com']), undefined);
});
