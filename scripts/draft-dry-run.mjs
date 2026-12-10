// Dry run of the Gmail draft rendering for one session. Creates no draft,
// generates no proposal, writes nothing to the database.
// Usage: node --env-file=.env scripts/draft-dry-run.mjs <conversation_id> [--event <json-file>]

import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getSession } from '../lib/db.js';
import { createGoogleClient, googleConfigured } from '../lib/google.js';
import {
  findMatchingEvent, resolveRecipients, findRawFieldNames, buildSubject, renderDraftHtml,
} from '../lib/draft.js';

const WINDOW_MINUTES = 30;
const args = process.argv.slice(2);
const evIdx = args.indexOf('--event');
const eventFile = evIdx >= 0 ? args[evIdx + 1] : null;
if (evIdx >= 0 && !eventFile) {
  console.error('--event needs a json file path');
  process.exit(2);
}
const id = args.find((a, i) => !a.startsWith('--') && i !== evIdx + 1);
if (!id) {
  console.error('Usage: node --env-file=.env scripts/draft-dry-run.mjs <conversation_id> [--event <json-file>]');
  process.exit(2);
}

const session = await getSession(id);
if (!session) {
  console.error(`Session ${id} not found.`);
  process.exit(1);
}
if (!session.proposal_json) {
  console.log(`Session ${id} has no proposal_json; nothing to render (a dry run never generates one).`);
  process.exit(1);
}

const palEmail = process.env.DISCOVERY_PAL_INVITE_EMAIL || '';
const excludeEmails = String(process.env.DRAFT_EXCLUDE_EMAILS || '').split(',').map((s) => s.trim()).filter(Boolean);

let event;
if (eventFile) {
  event = JSON.parse(readFileSync(eventFile, 'utf8').replace(/^\uFEFF/, ''));
  console.log(`Event: from ${eventFile}`);
} else if (googleConfigured(process.env)) {
  const google = createGoogleClient({ fetch: globalThis.fetch, env: process.env });
  const events = await google.listEventsAround(new Date(session.created_at), WINDOW_MINUTES);
  event = findMatchingEvent(events, palEmail, session.created_at, WINDOW_MINUTES);
  if (!event) {
    console.log('No matching calendar event; the pipeline would skip this session.');
    process.exit(1);
  }
  console.log('Event: from Google Calendar');
} else {
  console.error('Google is not configured and no --event file was given.');
  process.exit(2);
}

let signatureHtml = '';
try {
  signatureHtml = readFileSync(new URL('../config/signature.html', import.meta.url), 'utf8').replace(/^\uFEFF/, '');
} catch (err) {
  console.error(`Could not read config/signature.html: ${err.message}`);
}

const prospectEmail = session.objectives?.['04_scope_and_handoff']?.variables?.prospect_email;
const { to, recipientNote } = resolveRecipients(event, { excludeEmails, prospectEmail });

const ownerNotes = [];
if (recipientNote) ownerNotes.push(recipientNote);
const rawFields = findRawFieldNames(session.proposal_json?.executive_summary);
if (rawFields.length) {
  ownerNotes.push(`The executive summary contains raw field names (${[...new Set(rawFields)].join(', ')}). Rewrite them in plain language before sending.`);
}
const first = to[0]
  ? (event.attendees || []).find((a) => String(a.email || '').trim().toLowerCase() === to[0].toLowerCase())
  : null;
const firstName = first?.displayName ? String(first.displayName).trim().split(/\s+/)[0] || undefined : undefined;

const html = renderDraftHtml(session.proposal_json, session.roi_metrics, { firstName, ownerNotes, signatureHtml });
const subject = buildSubject(session.proposal_json?.title, to.length > 0);

const file = path.join(tmpdir(), `discovery-pal-dry-run-${id}.html`);
writeFileSync(file, html, 'utf8');

console.log(`To: ${to.join(', ') || '(none)'}`);
console.log(`Subject: ${subject}`);
if (ownerNotes.length) {
  console.log('Owner notes:');
  for (const n of ownerNotes) console.log(`  - ${n}`);
} else {
  console.log('Owner notes: (none)');
}
console.log(`HTML: ${file}`);
process.exit(0);
