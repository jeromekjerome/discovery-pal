// Owner failure alerts. The only email this app ever sends, and only to the
// owner's own Gmail: the recipient is the authenticated account's address
// (google.sendToSelf takes no recipient). Prospect mail is drafts-only.

import { createGoogleClient, googleConfigured } from './google.js';

const PREFIX = '[discovery-pal] ';
const clip = (s) => (s.length > 500 ? s.slice(0, 500) : s);

/**
 * Email an alert from the owner's Gmail to itself. Never throws; logs on failure.
 */
export async function sendAlert({ subject, text }, { google, env = process.env } = {}) {
  const full = String(subject).startsWith(PREFIX) ? String(subject) : PREFIX + subject;
  try {
    let client = google;
    if (!client) {
      if (!googleConfigured(env)) {
        console.error(`[alert] Google not configured; alert not emailed: ${full}\n${text}`);
        return;
      }
      client = createGoogleClient({ env });
    }
    await client.sendToSelf({ subject: full, text });
  } catch (err) {
    console.error(clip(`[alert] failed to send alert "${full}": ${err?.message || err}`));
  }
}
