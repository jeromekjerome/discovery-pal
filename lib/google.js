// Minimal Google REST client (OAuth refresh, Calendar events, Gmail drafts).
// Plain fetch, no SDK. Never logs tokens or secrets.

import { header, encodeSubject } from "./draft.js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CAL_URL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const DRAFTS_URL = "https://gmail.googleapis.com/gmail/v1/users/me/drafts";
const PROFILE_URL = "https://gmail.googleapis.com/gmail/v1/users/me/profile";
const SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";

export class GoogleAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "GoogleAuthError";
  }
}

export function googleConfigured(env = process.env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN);
}

const clip = (s) => (s.length > 500 ? s.slice(0, 500) + "..." : s);

// Token endpoint errors that mean the credentials themselves must be fixed.
const AUTH_TOKEN_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);
// A 403 with these markers means the refresh token lacks a required scope.
const SCOPE_INSUFFICIENT = /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions/;

export function createGoogleClient({ fetch = globalThis.fetch, env = process.env } = {}) {
  let token = null;
  let expiresAt = 0;
  let selfAddress = null;

  async function refresh() {
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID || "",
        client_secret: env.GOOGLE_CLIENT_SECRET || "",
        refresh_token: env.GOOGLE_REFRESH_TOKEN || "",
        grant_type: "refresh_token",
      }).toString(),
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { /* non-JSON body */ }
    if (!res.ok) {
      if (data.error === "invalid_grant") throw new GoogleAuthError("Google refresh token rejected (invalid_grant)");
      if (AUTH_TOKEN_ERRORS.has(data.error)) {
        throw new GoogleAuthError(`Google OAuth client rejected (${data.error}): check GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET`);
      }
      throw new Error(`Google token endpoint error ${res.status}: ${clip(data.error ? String(data.error) : text)}`);
    }
    token = data.access_token;
    expiresAt = Date.now() + Math.max(0, (Number(data.expires_in) || 3600) - 60) * 1000;
    return token;
  }

  async function getToken() {
    if (token && Date.now() < expiresAt) return token;
    return refresh();
  }

  async function api(url, init = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const t = await getToken();
      const res = await fetch(url, {
        ...init,
        headers: { ...(init.headers || {}), Authorization: `Bearer ${t}` },
      });
      if (res.status === 401) {
        token = null;
        if (attempt === 0) continue;
        throw new GoogleAuthError("Google API returned 401 after token refresh");
      }
      const text = await res.text();
      if (res.status === 403 && SCOPE_INSUFFICIENT.test(text)) {
        throw new GoogleAuthError(`Google API returned 403: refresh token is missing a required scope (${clip(text)})`);
      }
      if (!res.ok) {
        const err = new Error(`Google API error ${res.status}: ${clip(text)}`);
        err.status = res.status;
        throw err;
      }
      return text ? JSON.parse(text) : {};
    }
  }

  return {
    async listEventsAround(createdAt, windowMinutes) {
      const ms = windowMinutes * 60 * 1000;
      const qs = new URLSearchParams({
        timeMin: new Date(createdAt.getTime() - ms).toISOString(),
        timeMax: new Date(createdAt.getTime() + ms).toISOString(),
        singleEvents: "true",
        orderBy: "startTime",
        maxResults: "50",
      });
      const data = await api(`${CAL_URL}?${qs}`);
      return data.items || [];
    },

    async listUpcomingEvents(from, days) {
      const qs = new URLSearchParams({
        timeMin: from.toISOString(),
        timeMax: new Date(from.getTime() + days * 24 * 60 * 60 * 1000).toISOString(),
        singleEvents: "true",
        orderBy: "startTime",
        maxResults: "100",
      });
      const data = await api(`${CAL_URL}?${qs}`);
      return data.items || [];
    },

    // Sends ONLY the attendees field; PATCH leaves every other event field as is.
    // With an etag, Google rejects the write (412) if the event changed since it was read.
    async patchEventAttendees(eventId, attendees, { etag } = {}) {
      return api(`${CAL_URL}/${encodeURIComponent(eventId)}?sendUpdates=all`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...(etag ? { "If-Match": etag } : {}) },
        body: JSON.stringify({ attendees }),
      });
    },

    async findDraftBySession(sessionId) {
      const want = String(sessionId);
      // Gmail rewrites Message-ID on drafts.create but keeps custom headers verbatim.
      const q = encodeURIComponent('"Proposal draft" newer_than:30d');
      const list = await api(`${DRAFTS_URL}?q=${q}&maxResults=50`);
      for (const d of list.drafts || []) {
        const full = await api(`${DRAFTS_URL}/${d.id}?format=metadata&metadataHeaders=X-Discovery-Pal-Session`);
        const headers = full.message?.payload?.headers || [];
        const h = headers.find((x) => String(x.name).toLowerCase() === "x-discovery-pal-session");
        if (h && h.value === want) return d.id;
      }
      return null;
    },

    async createDraft(raw) {
      const data = await api(DRAFTS_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: { raw } }),
      });
      return data.id;
    },

    // The ONLY send path in the app. No recipient parameter by design: the
    // message goes From and To the authenticated account's own address.
    async sendToSelf({ subject, text }) {
      if (!selfAddress) {
        const profile = await api(PROFILE_URL);
        const addr = header(profile.emailAddress || "").trim();
        if (!addr) throw new Error("Gmail profile returned no emailAddress");
        selfAddress = addr;
      }
      const body = Buffer.from(String(text ?? ""), "utf8").toString("base64");
      const lines = [
        `From: ${selfAddress}`,
        `To: ${selfAddress}`,
        `Subject: ${encodeSubject(header(subject))}`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: base64",
        "",
        (body.match(/.{1,76}/g) || []).join("\r\n"),
      ];
      const raw = Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
      const data = await api(SEND_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ raw }),
      });
      return data.id;
    },
  };
}
