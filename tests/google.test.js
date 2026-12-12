import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoogleClient, googleConfigured, GoogleAuthError } from "../lib/google.js";

const ENV = { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "csec", GOOGLE_REFRESH_TOKEN: "rtok" };

function res(status, body) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
}

// handlers: array of responses (or functions) consumed in order
function fakeFetch(handlers) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    const h = handlers.shift();
    if (!h) throw new Error("unexpected fetch " + url);
    return typeof h === "function" ? h(url, opts) : h;
  };
  fn.calls = calls;
  return fn;
}

const tokenOk = () => res(200, { access_token: "at-1", expires_in: 3600 });

test("googleConfigured requires all three vars", () => {
  assert.equal(googleConfigured(ENV), true);
  assert.equal(googleConfigured({ ...ENV, GOOGLE_REFRESH_TOKEN: "" }), false);
  assert.equal(googleConfigured({}), false);
});

test("refreshes token with client credentials", async () => {
  const f = fakeFetch([tokenOk(), res(200, { items: [] })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  await g.listEventsAround(new Date("2026-01-01T12:00:00Z"), 30);
  const t = f.calls[0];
  assert.equal(t.url, "https://oauth2.googleapis.com/token");
  assert.equal(t.opts.method, "POST");
  const body = new URLSearchParams(t.opts.body);
  assert.equal(body.get("grant_type"), "refresh_token");
  assert.equal(body.get("client_id"), "cid");
  assert.equal(body.get("client_secret"), "csec");
  assert.equal(body.get("refresh_token"), "rtok");
  assert.equal(f.calls[1].opts.headers.Authorization, "Bearer at-1");
});

test("access token is cached across calls", async () => {
  const f = fakeFetch([tokenOk(), res(200, {}), res(200, {})]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  await g.listEventsAround(new Date(), 30);
  await g.findDraftBySession("abc");
  assert.equal(f.calls.filter((c) => c.url.includes("oauth2")).length, 1);
});

test("invalid_grant throws GoogleAuthError", async () => {
  const f = fakeFetch([res(400, { error: "invalid_grant" })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  await assert.rejects(() => g.createDraft("x"), GoogleAuthError);
});

test("401 refreshes once and retries; second 401 throws GoogleAuthError", async () => {
  const f = fakeFetch([tokenOk(), res(401, "no"), tokenOk(), res(200, { items: [{ id: "e1" }] })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  const items = await g.listEventsAround(new Date(), 30);
  assert.deepEqual(items, [{ id: "e1" }]);

  const f2 = fakeFetch([tokenOk(), res(401, "no"), tokenOk(), res(401, "still no")]);
  const g2 = createGoogleClient({ fetch: f2, env: ENV });
  await assert.rejects(() => g2.listEventsAround(new Date(), 30), GoogleAuthError);
});

test("listEventsAround queries primary calendar with singleEvents and window", async () => {
  const f = fakeFetch([tokenOk(), res(200, {})]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  const items = await g.listEventsAround(new Date("2026-01-01T12:00:00Z"), 30);
  assert.deepEqual(items, []);
  const u = new URL(f.calls[1].url);
  assert.ok(u.pathname.endsWith("calendars/primary/events"));
  assert.equal(u.searchParams.get("singleEvents"), "true");
  assert.equal(u.searchParams.get("orderBy"), "startTime");
  assert.equal(u.searchParams.get("maxResults"), "50");
  assert.equal(u.searchParams.get("timeMin"), "2026-01-01T11:30:00.000Z");
  assert.equal(u.searchParams.get("timeMax"), "2026-01-01T12:30:00.000Z");
});

const hdr = (name, value) => res(200, { message: { payload: { headers: [{ name: "Subject", value: "x" }, { name, value }] } } });

test("findDraftBySession lists Proposal drafts and matches the header case-insensitively", async () => {
  const f = fakeFetch([tokenOk(), res(200, { drafts: [{ id: "d1" }, { id: "d2" }] }), hdr("X-Discovery-Pal-Session", "other"), hdr("x-discovery-pal-session", "abc")]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  assert.equal(await g.findDraftBySession("abc"), "d2");
  assert.ok(f.calls[1].url.includes("%22Proposal%20draft%22"), f.calls[1].url);
  assert.ok(f.calls[1].url.includes("maxResults=50"), f.calls[1].url);
  assert.ok(f.calls[2].url.includes("/drafts/d1?format=metadata&metadataHeaders=X-Discovery-Pal-Session"), f.calls[2].url);
});

test("findDraftBySession returns null when no header matches", async () => {
  const f = fakeFetch([tokenOk(), res(200, { drafts: [{ id: "d1" }, { id: "d2" }] }), hdr("X-Discovery-Pal-Session", "abcd"), res(200, { message: { payload: {} } })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  assert.equal(await g.findDraftBySession("abc"), null);
});

test("findDraftBySession returns null when the list is empty", async () => {
  const f = fakeFetch([tokenOk(), res(200, {})]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  assert.equal(await g.findDraftBySession("abc"), null);
  assert.equal(f.calls.length, 2);
});

test("createDraft posts message.raw and returns id", async () => {
  const f = fakeFetch([tokenOk(), res(200, { id: "draft-9" })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  assert.equal(await g.createDraft("RAWDATA"), "draft-9");
  const c = f.calls[1];
  assert.equal(c.url, "https://gmail.googleapis.com/gmail/v1/users/me/drafts");
  assert.equal(c.opts.method, "POST");
  assert.deepEqual(JSON.parse(c.opts.body), { message: { raw: "RAWDATA" } });
});

test("non-2xx other than auth throws Error with status and body", async () => {
  const f = fakeFetch([tokenOk(), res(500, "boom ".repeat(200))]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  await assert.rejects(
    () => g.createDraft("x"),
    (e) => {
      assert.ok(!(e instanceof GoogleAuthError));
      assert.match(e.message, /500/);
      assert.match(e.message, /boom/);
      assert.ok(e.message.length < 700);
      return true;
    },
  );
});

test("invalid_client and unauthorized_client throw GoogleAuthError", async () => {
  for (const error of ["invalid_client", "unauthorized_client"]) {
    const f = fakeFetch([res(401, { error })]);
    const g = createGoogleClient({ fetch: f, env: ENV });
    await assert.rejects(() => g.listEventsAround(new Date(), 30), GoogleAuthError, error);
  }
});

test("403 with insufficient scope throws GoogleAuthError", async () => {
  const bodies = [
    { error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } },
    { error: { code: 403, errors: [{ reason: "insufficientPermissions" }] } },
  ];
  for (const body of bodies) {
    const f = fakeFetch([tokenOk(), res(403, body)]);
    const g = createGoogleClient({ fetch: f, env: ENV });
    await assert.rejects(() => g.createDraft("x"), GoogleAuthError);
  }
});

test("403 without a scope marker stays a plain Error", async () => {
  const f = fakeFetch([tokenOk(), res(403, { error: { code: 403, errors: [{ reason: "rateLimitExceeded" }] } })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  await assert.rejects(
    () => g.createDraft("x"),
    (e) => {
      assert.ok(!(e instanceof GoogleAuthError));
      assert.match(e.message, /403/);
      return true;
    },
  );
});

function decodeRaw(call) {
  const { raw } = JSON.parse(call.opts.body);
  return Buffer.from(raw, "base64url").toString("utf8");
}

test("sendToSelf fetches profile then sends From/To the profile address", async () => {
  const f = fakeFetch([tokenOk, res(200, { emailAddress: "me@example.com" }), res(200, { id: "m1" })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  const id = await g.sendToSelf({ subject: "Boom", text: "details" });
  assert.equal(id, "m1");
  assert.equal(f.calls[1].url, "https://gmail.googleapis.com/gmail/v1/users/me/profile");
  assert.equal(f.calls[2].url, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
  assert.equal(f.calls[2].opts.method, "POST");
  const msg = decodeRaw(f.calls[2]);
  assert.match(msg, /^From: me@example\.com\r\n/);
  assert.match(msg, /\r\nTo: me@example\.com\r\n/);
  assert.match(msg, /\r\nSubject: Boom\r\n/);
  assert.match(msg, /Content-Type: text\/plain; charset=UTF-8/);
});

test("sendToSelf caches the profile address across sends", async () => {
  const f = fakeFetch([tokenOk, res(200, { emailAddress: "me@example.com" }), res(200, { id: "a" }), res(200, { id: "b" })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  await g.sendToSelf({ subject: "1", text: "x" });
  await g.sendToSelf({ subject: "2", text: "y" });
  assert.equal(f.calls.filter((c) => c.url.endsWith("/profile")).length, 1);
  assert.equal(f.calls.filter((c) => c.url.endsWith("/messages/send")).length, 2);
});

test("sendToSelf cannot be header-injected via subject", async () => {
  const f = fakeFetch([tokenOk, res(200, { emailAddress: "me@example.com" }), res(200, { id: "m" })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  await g.sendToSelf({ subject: "hi\r\nBcc: x@y", text: "t" });
  const headers = decodeRaw(f.calls[2]).split("\r\n\r\n")[0];
  assert.doesNotMatch(headers, /^Bcc:/im);
  assert.equal(headers.split("\r\n").filter((l) => /^Subject:/.test(l)).length, 1);
});

test("patchEventAttendees sends PATCH with only attendees and sendUpdates=all", async () => {
  const f = fakeFetch([tokenOk(), res(200, { id: "ev1" })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  const attendees = [{ email: "a@x.com", self: true }, { email: "pal@x.com" }];
  await g.patchEventAttendees("ev1", attendees);
  const c = f.calls[1];
  assert.equal(c.opts.method, "PATCH");
  assert.ok(c.url.endsWith("/calendars/primary/events/ev1?sendUpdates=all"), c.url);
  const body = JSON.parse(c.opts.body);
  assert.deepEqual(Object.keys(body), ["attendees"]);
  assert.deepEqual(body.attendees, attendees);
  assert.equal(c.opts.headers["Content-Type"], "application/json");
});

test("patchEventAttendees URL-encodes the event id", async () => {
  const f = fakeFetch([tokenOk(), res(200, {})]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  await g.patchEventAttendees("a/b c", []);
  assert.ok(f.calls[1].url.includes("/events/a%2Fb%20c?sendUpdates=all"), f.calls[1].url);
});

test("patchEventAttendees rejects with GoogleAuthError on insufficient scope", async () => {
  const f = fakeFetch([tokenOk(), res(403, { error: { code: 403, errors: [{ reason: "insufficientPermissions" }], message: "Request had insufficient authentication scopes." } })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  await assert.rejects(() => g.patchEventAttendees("ev1", []), GoogleAuthError);
});

test("listUpcomingEvents queries from..from+days with singleEvents", async () => {
  const f = fakeFetch([tokenOk(), res(200, { items: [{ id: "e1" }] })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  const items = await g.listUpcomingEvents(new Date("2026-01-01T12:00:00Z"), 14);
  assert.deepEqual(items, [{ id: "e1" }]);
  const u = new URL(f.calls[1].url);
  assert.ok(u.pathname.endsWith("calendars/primary/events"));
  assert.equal(u.searchParams.get("timeMin"), "2026-01-01T12:00:00.000Z");
  assert.equal(u.searchParams.get("timeMax"), "2026-01-15T12:00:00.000Z");
  assert.equal(u.searchParams.get("singleEvents"), "true");
  assert.equal(u.searchParams.get("orderBy"), "startTime");
  assert.equal(u.searchParams.get("maxResults"), "100");
});

test("patchEventAttendees sends If-Match when an etag is given", async () => {
  const f = fakeFetch([tokenOk(), res(200, {})]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  await g.patchEventAttendees("ev1", [], { etag: '"123"' });
  assert.equal(f.calls[1].opts.headers["If-Match"], '"123"');
});

test("API errors carry the HTTP status", async () => {
  const f = fakeFetch([tokenOk(), res(412, { error: { code: 412, message: "Precondition Failed" } })]);
  const g = createGoogleClient({ fetch: f, env: ENV });
  await assert.rejects(() => g.patchEventAttendees("ev1", [], { etag: '"1"' }), (e) => e.status === 412);
});
