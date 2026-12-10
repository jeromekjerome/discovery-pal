// Owner alerts via Resend. The only email this app ever sends, and only to ALERT_EMAIL_TO.

const RESEND_URL = 'https://api.resend.com/emails';
const DEFAULT_FROM = 'Discovery PAL <onboarding@resend.dev>';

/**
 * Send an alert email to the owner. Never throws; logs on failure.
 * Note: Resend's shared onboarding@resend.dev sender only delivers to the Resend
 * account's own signup address, so ALERT_EMAIL_TO must be that address unless a
 * domain is verified and ALERT_FROM is set.
 */
export async function sendAlert({ subject, text }, { fetch = globalThis.fetch, env = process.env } = {}) {
  try {
    if (!env.RESEND_API_KEY || !env.ALERT_EMAIL_TO) {
      console.error(`[alert] RESEND_API_KEY or ALERT_EMAIL_TO missing; alert not emailed: ${subject}\n${text}`);
      return;
    }
    const res = await fetch(RESEND_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.RESEND_API_KEY}` },
      body: JSON.stringify({
        from: env.ALERT_FROM || DEFAULT_FROM,
        to: [env.ALERT_EMAIL_TO],
        subject,
        text,
      }),
    });
    if (!res.ok) {
      let body = '';
      try { body = String(await res.text()).slice(0, 500); } catch { /* ignore */ }
      console.error(`[alert] Resend returned ${res.status}: ${body} (alert: ${subject})`);
    }
  } catch (err) {
    console.error(`[alert] failed to send alert "${subject}": ${err?.message || err}`);
  }
}
