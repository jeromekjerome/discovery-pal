// One-time Google consent for Gmail drafts + Calendar event edits (adding the PAL).
// Usage: node --env-file=.env scripts/google-auth.mjs
// Prints GOOGLE_REFRESH_TOKEN=... once. Never prints the client secret or access token.

import http from 'node:http';
import { randomBytes } from 'node:crypto';

const SCOPES = 'https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/calendar.events';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const TIMEOUT_MS = 5 * 60 * 1000;

const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set (run with: node --env-file=.env scripts/google-auth.mjs).');
  process.exit(1);
}

const state = randomBytes(16).toString('hex');
let redirectUri = '';
let finished = false;

function page(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>Discovery PAL</title><body style="font-family:sans-serif"><p>${body}</p></body>`);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, redirectUri || 'http://127.0.0.1');
  if (url.pathname !== '/') return page(res, 404, 'Not found.');
  if (finished) return page(res, 400, 'Already handled.');

  const error = url.searchParams.get('error');
  if (url.searchParams.get('state') !== state) return page(res, 400, 'State mismatch. Start again.');
  if (error) {
    finished = true;
    page(res, 400, `Google returned an error: ${error}. You can close this tab.`);
    console.error(`Google returned an error: ${error}`);
    return finish(1);
  }
  const code = url.searchParams.get('code');
  if (!code) return page(res, 400, 'Missing code.');
  finished = true;

  try {
    const tokenRes = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: clientId, client_secret: clientSecret,
        redirect_uri: redirectUri, grant_type: 'authorization_code',
      }).toString(),
    });
    const data = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok) {
      const msg = `Token exchange failed (${tokenRes.status}): ${data.error || 'unknown'}${data.error_description ? ` - ${data.error_description}` : ''}`;
      page(res, 500, 'Token exchange failed. See the terminal.');
      console.error(msg);
      return finish(1);
    }
    if (!data.refresh_token) {
      page(res, 500, 'Google returned no refresh token. See the terminal.');
      console.error('No refresh_token returned. Revoke the app at https://myaccount.google.com/permissions and run again.');
      return finish(1);
    }
    const granted = new Set(String(data.scope || '').split(/\s+/).filter(Boolean));
    const missing = SCOPES.split(' ').filter((s) => !granted.has(s));
    if (missing.length) {
      page(res, 400, 'Not all permissions were granted. See the terminal.');
      console.error(`Google did not grant: ${missing.join(', ')}`);
      console.error('Re-run this script and leave both permission boxes ticked on the consent screen.');
      return finish(1);
    }
    page(res, 200, 'Done, you can close this tab.');
    console.log(`GOOGLE_REFRESH_TOKEN=${data.refresh_token}`);
    finish(0);
  } catch (err) {
    page(res, 500, 'Token exchange failed. See the terminal.');
    console.error(`Token exchange failed: ${err?.message || err}`);
    finish(1);
  }
});

function finish(code) {
  clearTimeout(timer);
  server.close();
  server.closeAllConnections?.();
  process.exitCode = code;
}

const timer = setTimeout(() => {
  console.error('Timed out after 5 minutes waiting for consent.');
  finish(1);
}, TIMEOUT_MS);

server.listen(0, '127.0.0.1', () => {
  redirectUri = `http://127.0.0.1:${server.address().port}`;
  const authUrl = `${AUTH_URL}?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
    state,
  }).toString()}`;
  console.log('Open this URL in your browser and approve access:\n');
  console.log(authUrl);
  console.log(`\nWaiting for the redirect on ${redirectUri} (5 minute limit)...`);
});
