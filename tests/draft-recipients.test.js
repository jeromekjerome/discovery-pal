import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findMatchingEvent, resolveRecipients } from '../lib/draft.js';

const PAL = 'dewald-discovery@tavusinvite.com';
const makeEvent = (palEmail = PAL) => ({
  id: 'evt1',
  start: { dateTime: '2026-12-10T09:00:00-05:00' },
  attendees: [
    { email: 'boardy@boardy.ai' },
    { email: palEmail },
    { email: 'eric.ezenwanne@commongroundbio.com' },
    { email: 'jeromekjerome@gmail.com', self: true },
  ],
});
const EXCL = ['Boardy@boardy.ai'];

test('matches event starting 46s after session creation', () => {
  const ev = makeEvent();
  assert.equal(findMatchingEvent([ev], PAL, '2026-12-10T13:59:14.341Z'), ev);
});

test('ignores event outside ±30 min', () => {
  assert.equal(findMatchingEvent([makeEvent()], PAL, new Date('2026-12-10T13:20:00Z')), null);
});

test('ignores event without the discovery PAL', () => {
  const ev = makeEvent('brooklyn-winery-client@tavusinvite.com');
  assert.equal(findMatchingEvent([ev], PAL, '2026-12-10T13:59:14.341Z'), null);
});

test('PAL email match is case-insensitive', () => {
  const ev = makeEvent('Dewald-Discovery@Tavusinvite.com');
  assert.equal(findMatchingEvent([ev], PAL, '2026-12-10T13:59:14.341Z'), ev);
});

test('picks the closest-starting event', () => {
  const near = makeEvent();
  const far = { ...makeEvent(), id: 'far', start: { dateTime: '2026-12-10T09:20:00-05:00' } };
  assert.equal(findMatchingEvent([far, near], PAL, '2026-12-10T13:59:14.341Z'), near);
});

test('skips events without dateTime (all-day)', () => {
  const ev = { ...makeEvent(), start: { date: '2026-12-10' } };
  assert.equal(findMatchingEvent([ev], PAL, '2026-12-10T13:59:14.341Z'), null);
});

test('excludes self, tavusinvite and configured bots', () => {
  const r = resolveRecipients(makeEvent(), { excludeEmails: EXCL });
  assert.deepEqual(r.to, ['eric.ezenwanne@commongroundbio.com']);
});

test('empty to when only excluded attendees remain', () => {
  const ev = { id: 'x', start: {}, attendees: [
    { email: 'boardy@boardy.ai' }, { email: PAL }, { email: 'me@gmail.com', self: true },
    { email: 'room@resource.calendar.google.com', resource: true },
  ] };
  const r = resolveRecipients(ev, { excludeEmails: EXCL });
  assert.deepEqual(r.to, []);
  assert.ok(r.recipientNote);
});

test('notes mismatch with captured email', () => {
  const r = resolveRecipients(makeEvent(), { excludeEmails: EXCL, prospectEmail: 'eric.ezanwani@commongroundbio.com' });
  assert.match(r.recipientNote, /eric\.ezenwanne@commongroundbio\.com/);
  assert.match(r.recipientNote, /eric\.ezanwani@commongroundbio\.com/);
});

test('unconfirmed recipient note when nothing was captured', () => {
  for (const prospectEmail of [undefined, 'eric.ezanwani— @commongroundbio.com']) {
    const r = resolveRecipients(makeEvent(), { excludeEmails: EXCL, prospectEmail });
    assert.match(r.recipientNote, /eric\.ezenwanne@commongroundbio\.com/);
    assert.match(r.recipientNote, /unconfirmed/);
  }
});

test('no note when captured email confirms the To', () => {
  const r = resolveRecipients(makeEvent(), { excludeEmails: EXCL, prospectEmail: 'Eric.Ezenwanne@commongroundbio.com' });
  assert.equal(r.recipientNote, null);
});

const twoInvitees = () => ({ ...makeEvent(), attendees: [...makeEvent().attendees, { email: 'cfo@commongroundbio.com' }] });

test('captured email matching one of several To notes only the unconfirmed others', () => {
  const r = resolveRecipients(twoInvitees(), { excludeEmails: EXCL, prospectEmail: 'eric.ezenwanne@commongroundbio.com' });
  assert.deepEqual(r.to, ['eric.ezenwanne@commongroundbio.com', 'cfo@commongroundbio.com']);
  assert.match(r.recipientNote, /^Recipient cfo@commongroundbio\.com is unconfirmed /);
  assert.doesNotMatch(r.recipientNote, /differs/);
});

test('captured email matching none of several To keeps the mismatch note', () => {
  const r = resolveRecipients(twoInvitees(), { excludeEmails: EXCL, prospectEmail: 'someone@else.com' });
  assert.match(r.recipientNote, /differs/);
  assert.match(r.recipientNote, /someone@else\.com/);
});
