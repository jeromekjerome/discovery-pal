// Pure helpers for turning a booked discovery call into a Gmail draft proposal.

const VALID_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const lc = (s) => String(s || '').trim().toLowerCase();

/**
 * Closest-starting event within +/- windowMinutes of createdAt that has palEmail as an attendee.
 */
export function findMatchingEvent(events, palEmail, createdAt, windowMinutes = 30) {
  const created = new Date(createdAt).getTime();
  if (Number.isNaN(created)) return null;
  const pal = lc(palEmail);
  const windowMs = windowMinutes * 60 * 1000;
  let best = null;
  let bestDelta = Infinity;
  for (const ev of events || []) {
    const startStr = ev?.start?.dateTime;
    if (!startStr) continue;
    const start = new Date(startStr).getTime();
    if (Number.isNaN(start)) continue;
    const delta = Math.abs(start - created);
    if (delta > windowMs) continue;
    if (!(ev.attendees || []).some((a) => lc(a.email) === pal)) continue;
    if (delta < bestDelta) {
      best = ev;
      bestDelta = delta;
    }
  }
  return best;
}

/**
 * Build the To list from event attendees and a note when it is not confirmed by the captured prospect email.
 */
export function resolveRecipients(event, { excludeEmails = [], prospectEmail } = {}) {
  const excluded = new Set(excludeEmails.map(lc));
  const to = [];
  const seen = new Set();
  for (const a of event?.attendees || []) {
    const email = String(a.email || '').trim();
    const key = lc(email);
    if (!email || a.self || a.resource) continue;
    if (key.endsWith('@tavusinvite.com') || excluded.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    to.push(email);
  }

  const captured = prospectEmail && VALID_EMAIL.test(String(prospectEmail).trim())
    ? String(prospectEmail).trim()
    : null;
  const toList = to.join(', ');

  if (to.length === 0) {
    return { to, recipientNote: 'No external attendee found on the calendar event; add a recipient before sending.' };
  }
  if (captured && to.every((e) => lc(e) === lc(captured))) {
    return { to, recipientNote: null };
  }
  if (captured && to.some((e) => lc(e) === lc(captured))) {
    const others = to.filter((e) => lc(e) !== lc(captured));
    const verb = others.length === 1 ? 'is' : 'are';
    return {
      to,
      recipientNote: `Recipient ${others.join(', ')} ${verb} unconfirmed (the email captured during the call matched only ${captured}). Verify before sending.`,
    };
  }
  if (captured) {
    return {
      to,
      recipientNote: `Calendar invitee (${toList}) differs from the email captured during the call (${captured}). Verify before sending.`,
    };
  }
  return {
    to,
    recipientNote: `Recipient ${toList} is unconfirmed: no valid email was captured during the call. Verify before sending.`,
  };
}

// ---------------------------------------------------------------------------
// Rendering and MIME
// ---------------------------------------------------------------------------

export function findRawFieldNames(text) {
  return String(text || '').match(/\b[a-z]+(?:_[a-z0-9]+)+\b/g) || [];
}

/**
 * Notes shown to the owner at the top of the draft (deleted before sending).
 * Shared by the pipeline and the dry-run script so they cannot drift.
 */
export function buildOwnerNotes({ recipientNote, proposalJson } = {}) {
  const notes = [];
  if (recipientNote) notes.push(recipientNote);
  const rawFields = findRawFieldNames(proposalJson?.executive_summary);
  if (rawFields.length) {
    notes.push(`The executive summary contains raw field names (${[...new Set(rawFields)].join(', ')}). Rewrite them in plain language before sending.`);
  }
  return notes;
}

/**
 * First word of the calendar displayName of the first To recipient, if any.
 */
export function firstNameFor(event, to) {
  if (!to?.[0]) return undefined;
  const first = (event?.attendees || []).find((a) => lc(a.email) === lc(to[0]));
  return first?.displayName ? String(first.displayName).trim().split(/\s+/)[0] || undefined : undefined;
}

/**
 * Subject line. The title is cut at a word boundary to at most 80 chars; when the
 * "[ADD RECIPIENT] " prefix is added the title budget shrinks so the whole subject
 * stays within 96 chars.
 */
export function buildSubject(title, hasRecipient) {
  const prefix = hasRecipient ? '' : '[ADD RECIPIENT] ';
  const lead = 'Proposal draft: ';
  const max = Math.min(80, 96 - prefix.length - lead.length);
  let t = String(title || '').replace(/\s+/g, ' ').trim();
  if (t.length > max) {
    const cut = t.slice(0, max + 1);
    const idx = cut.lastIndexOf(' ');
    t = (idx > 0 ? cut.slice(0, idx) : t.slice(0, max)).replace(/[\s:;,.\-\u2013\u2014]+$/, '');
  }
  return `${prefix}${lead}${t}`;
}

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const usd = (n) => `$${Number(n || 0).toLocaleString('en-US')}`;

const FONT = "font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222;";
const H2 = 'font-size:16px;margin:24px 0 8px;color:#111;';
const P = 'margin:0 0 12px;';
const UL = 'margin:0 0 12px;padding-left:20px;';
const TD = 'padding:6px 10px;border:1px solid #ddd;';

const ul = (arr) => (arr && arr.length
  ? `<ul style="${UL}">${arr.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`
  : '');

export function renderDraftHtml(proposalJson, roiMetrics, { firstName, ownerNotes = [], signatureHtml = '' } = {}) {
  const p = proposalJson || {};
  const m = roiMetrics?.metrics || {};
  const ok = (n) => typeof n === 'number' && Number.isFinite(n);
  const pos = (n) => ok(n) && n > 0;
  const fmt = (n, f, guard = ok) => (guard(n) ? f(n) : 'N/A');
  const rows = [
    ['Annual Manual Hours', fmt(m.annual_manual_hours, (n) => `${n} hrs`)],
    ['Est. Hours Saved (70%)', fmt(m.annual_hours_saved, (n) => `${n} hrs/yr`)],
    ['Annual Labor Savings', fmt(m.annual_labor_savings_usd, usd)],
    ['Indicative Build Estimate', fmt(m.estimated_build_cost_usd, usd)],
    ['Est. Monthly Run Cost', fmt(m.monthly_run_cost_usd, (n) => `${usd(n)}/mo`)],
    ['Net Annual Savings', fmt(m.net_annual_savings_usd, usd, pos)],
    ['Payback Period', fmt(m.payback_months, (n) => `${n} months`, pos)],
    ['Year-1 ROI', fmt(m.first_year_roi_pct, (n) => `${n}%`, pos)],
  ].map(([k, v]) => `<tr><td style="${TD}">${k}</td><td style="${TD}">${v}</td></tr>`).join('');

  const notes = (ownerNotes || []).length
    ? `<div style="background:#fff8c5;border:1px solid #e0c200;padding:10px 12px;margin:0 0 16px;">`
      + `<p style="${P}"><strong>Note to you, delete before sending</strong></p>`
      + `${ul(ownerNotes)}</div>`
    : '';

  const phases = (p.implementation_phases || []).map((ph) =>
    `<p style="margin:0 0 4px;"><strong>${esc(ph.phase)}</strong> (${esc(ph.duration_weeks)} weeks)</p>${ul(ph.deliverables)}`).join('');

  const section = (h, body) => `<h2 style="${H2}">${h}</h2>${body}`;

  return `<div style="${FONT}">`
    + notes
    + `<p style="${P}">Hi${firstName ? ` ${esc(firstName)}` : ''},</p>`
    + `<p style="${P}">Thanks for walking me through your workflow. Here's the proposal draft I promised.</p>`
    + `<p style="${P}font-style:italic;color:#555;">Indicative estimate only: financial and timeline figures are non-binding engineering estimates pending technical kickoff.</p>`
    + `<h1 style="font-size:18px;margin:16px 0 8px;">${esc(p.title || 'AI Workflow Automation Proposal')}</h1>`
    + section('Executive Summary', `<p style="${P}">${esc(p.executive_summary)}</p>`)
    + section(`ROI Estimate (${esc(m.complexity_tier)})`,
      `<table style="border-collapse:collapse;margin:0 0 12px;"><tbody>${rows}</tbody></table>`
      + `<p style="${P}"><strong>Assumptions:</strong></p>${ul(roiMetrics?.assumptions)}`)
    + section('Current State',
      `<p style="${P}">${esc(p.current_state?.workflow)}</p>`
      + `<p style="margin:0 0 4px;"><strong>Bottlenecks:</strong></p>${ul(p.current_state?.bottlenecks)}`
      + `<p style="margin:0 0 4px;"><strong>Systems observed:</strong></p>${ul(p.current_state?.systems_observed)}`)
    + section('Proposed Architecture',
      `<p style="${P}">${esc(p.proposed_architecture?.overview)}</p>`
      + `<p style="margin:0 0 4px;"><strong>Components:</strong></p>${ul(p.proposed_architecture?.components)}`
      + `<p style="${P}"><strong>Human-in-the-loop:</strong> ${esc(p.proposed_architecture?.human_in_the_loop)}</p>`)
    + section('Implementation Roadmap', phases)
    + section('Risks and Compliance', ul(p.risks_and_compliance))
    + section('Next Steps', ul(p.next_steps))
    + `<p style="margin:24px 0 8px;">Best,</p>`
    + signatureHtml
    + `</div>`;
}

export const header = (s) => String(s).replace(/[\r\n]+/g, ' ');
export const encodeSubject = (s) => (/^[\x20-\x7e]*$/.test(s)
  ? s
  : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);

/**
 * Base64url RFC 2822 message suitable for Gmail's message.raw.
 */
export function buildRawMessage({ to = [], subject, html, conversationId }) {
  const lines = [];
  if (to.length) lines.push(`To: ${to.map(header).join(', ')}`);
  lines.push(
    `Subject: ${encodeSubject(header(subject))}`,
    `Message-ID: <discovery-pal-${header(conversationId)}@discovery-pal.app>`,
    `X-Discovery-Pal-Session: ${header(conversationId)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    (Buffer.from(String(html), 'utf8').toString('base64').match(/.{1,76}/g) || []).join('\r\n'),
  );
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
}
