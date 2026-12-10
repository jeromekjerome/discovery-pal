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
