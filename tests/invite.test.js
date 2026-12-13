import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isDiscoveryBooking, hasPal, attendeesWithPal, inviteUpcoming } from "../lib/invite.js";
import { GoogleAuthError } from "../lib/google.js";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/calendly-event.json", import.meta.url), "utf8"));
const PAL = "dewald-discovery@tavusinvite.com";
const TYPE = "AI Workflow Discovery";
const START = new Date(FIXTURE.start.dateTime);
const HOUR = 60 * 60 * 1000;

const ev = (patch = {}) => ({ ...structuredClone(FIXTURE), ...patch });
const opts = (o = {}) => ({ eventTypeName: TYPE, palEmail: PAL, now: new Date(START.getTime() - HOUR), ...o });

test("isDiscoveryBooking: real Calendly booking matches an hour before start", () => {
  assert.equal(isDiscoveryBooking(ev(), opts()), true);
});

test("isDiscoveryBooking: cancelled event is skipped", () => {
  assert.equal(isDiscoveryBooking(ev({ status: "cancelled" }), opts()), false);
});

test("isDiscoveryBooking: event already started is skipped", () => {
  assert.equal(isDiscoveryBooking(ev(), opts({ now: new Date(START.getTime() + 60_000) })), false);
});

test("isDiscoveryBooking: event more than 14 days out is skipped", () => {
  assert.equal(isDiscoveryBooking(ev(), opts({ now: new Date(START.getTime() - 15 * 24 * HOUR) })), false);
});

test("isDiscoveryBooking: all-day event is skipped", () => {
  assert.equal(isDiscoveryBooking(ev({ start: { date: "2026-12-15" }, end: { date: "2026-12-16" } }), opts()), false);
});

test("isDiscoveryBooking: a different Calendly event type is skipped", () => {
  const e = ev({ description: FIXTURE.description.replace("Event Name\nAI Workflow Discovery", "Event Name\nConsultation") });
  assert.equal(isDiscoveryBooking(e, opts()), false);
});

test("isDiscoveryBooking: an event type whose name only starts with the type name is skipped", () => {
  const e = ev({ description: FIXTURE.description.replace("Event Name\nAI Workflow Discovery", "Event Name\nAI Workflow Discovery Followup") });
  assert.equal(isDiscoveryBooking(e, opts()), false);
});

test("isDiscoveryBooking: hand-made event with the type name in title and description but no Calendly marker is skipped", () => {
  const e = ev({ summary: "AI Workflow Discovery — prep", description: "Event Name\nAI Workflow Discovery\n\nprep notes" });
  assert.equal(isDiscoveryBooking(e, opts()), false);
});

test("isDiscoveryBooking: Google HTML-rewritten description still matches", () => {
  const html = FIXTURE.description.replace(/\n/g, "<br>").replace("Event Name", "<b>Event Name</b>");
  assert.equal(isDiscoveryBooking(ev({ description: html }), opts()), true);
});

test("isDiscoveryBooking: CRLF description still matches", () => {
  assert.equal(isDiscoveryBooking(ev({ description: FIXTURE.description.replace(/\n/g, "\r\n") }), opts()), true);
});

test("isDiscoveryBooking: no conferenceData is skipped", () => {
  const e = ev();
  delete e.conferenceData;
  assert.equal(isDiscoveryBooking(e, opts()), false);
});

test("isDiscoveryBooking: only self and the PAL as attendees is skipped", () => {
  const e = ev({ attendees: [{ email: "owner@example.com", self: true, organizer: true }, { email: PAL }] });
  assert.equal(isDiscoveryBooking(e, opts()), false);
});

test("isDiscoveryBooking: resource-only extra attendee is skipped", () => {
  const e = ev({ attendees: [{ email: "owner@example.com", self: true }, { email: "room@resource.calendar.google.com", resource: true }] });
  assert.equal(isDiscoveryBooking(e, opts()), false);
});

test("isDiscoveryBooking: missing description is skipped without throwing", () => {
  const e = ev();
  delete e.description;
  assert.equal(isDiscoveryBooking(e, opts()), false);
});

test("hasPal is case-insensitive and ignores displayName", () => {
  const e = ev({ attendees: [...FIXTURE.attendees, { email: "DEWALD-Discovery@TavusInvite.com", displayName: "Dewald" }] });
  assert.equal(hasPal(e, PAL), true);
  assert.equal(hasPal(ev(), PAL), false);
  assert.equal(hasPal(ev({ attendees: undefined }), PAL), false);
});

test("attendeesWithPal appends the PAL and leaves existing attendees unchanged", () => {
  const out = attendeesWithPal(ev(), PAL);
  assert.equal(out.length, FIXTURE.attendees.length + 1);
  assert.deepEqual(out.slice(0, -1), FIXTURE.attendees);
  assert.deepEqual(out.at(-1), { email: PAL });
});

// ---- inviteUpcoming (orchestrator) ----

const NOW = new Date(START.getTime() - HOUR);
const ENV = { DISCOVERY_PAL_INVITE_EMAIL: PAL };
const booking = (id, patch = {}) => ev({ id, ...patch });

function fakeGoogle(events, patchImpl = async () => ({})) {
  const g = {
    listCalls: [],
    patches: [],
    async listUpcomingEvents(from, days) {
      g.listCalls.push({ from, days });
      return events;
    },
    async patchEventAttendees(id, attendees, { etag } = {}) {
      g.patches.push({ id, attendees, etag });
      return patchImpl(id, attendees);
    },
  };
  return g;
}

function harness({ events, patchImpl, env = ENV, claim = true } = {}) {
  const google = fakeGoogle(events, patchImpl);
  const claims = [];
  const alerts = [];
  const run = () =>
    inviteUpcoming({
      google,
      env,
      now: () => NOW,
      claimDailyAlert: async (k) => { claims.push(k); return claim; },
      alert: async (msg, ctx) => { alerts.push({ msg, ctx }); },
    });
  return { google, claims, alerts, run };
}

test("inviteUpcoming patches every matching booking that lacks the PAL", async () => {
  const h = harness({ events: [booking("a"), booking("b")] });
  const r = await h.run();
  assert.deepEqual(h.google.patches.map((p) => p.id), ["a", "b"]);
  assert.deepEqual(r.invited, ["a", "b"]);
  assert.equal(r.inviteErrors, 0);
  assert.equal(r.scopeMissing, false);
  assert.deepEqual(h.google.patches[0].attendees, attendeesWithPal(FIXTURE, PAL));
  assert.equal(h.google.listCalls[0].days, 14);
  assert.equal(h.google.listCalls[0].from.getTime(), NOW.getTime());
});

test("inviteUpcoming does not patch a booking that already has the PAL", async () => {
  const withPal = booking("a", { attendees: [...FIXTURE.attendees, { email: PAL.toUpperCase(), displayName: "PAL" }] });
  const h = harness({ events: [withPal] });
  const r = await h.run();
  assert.equal(h.google.patches.length, 0);
  assert.deepEqual(r.invited, []);
  assert.equal(r.skipped, 1);
});

test("inviteUpcoming does not patch non-matching events", async () => {
  const h = harness({ events: [booking("x", { description: "team lunch" })] });
  const r = await h.run();
  assert.equal(h.google.patches.length, 0);
  assert.equal(r.skipped, 1);
});

test("inviteUpcoming: one failing PATCH does not stop the others", async () => {
  const h = harness({
    events: [booking("a"), booking("b")],
    patchImpl: async (id) => { if (id === "a") throw new Error("500"); return {}; },
  });
  const r = await h.run();
  assert.deepEqual(h.google.patches.map((p) => p.id), ["a", "b"]);
  assert.deepEqual(r.invited, ["b"]);
  assert.equal(r.inviteErrors, 1);
  assert.equal(r.scopeMissing, false);
});

test("inviteUpcoming: missing write scope stops PATCHes, claims and sends the daily alert", async () => {
  const h = harness({
    events: [booking("a"), booking("b")],
    patchImpl: async () => { throw new GoogleAuthError("403 insufficient scope"); },
  });
  const r = await h.run();
  assert.equal(h.google.patches.length, 1);
  assert.equal(r.scopeMissing, true);
  assert.deepEqual(r.invited, []);
  assert.deepEqual(h.claims, ["calendar-write-scope"]);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].msg.subject, "Calendar write access missing: PAL not added to bookings");
  assert.match(h.alerts[0].msg.text, /node --env-file=\.env scripts\/google-auth\.mjs/);
  assert.match(h.alerts[0].msg.text, /GOOGLE_REFRESH_TOKEN/);
  assert.match(h.alerts[0].msg.text, /Vercel/);
  assert.equal(h.alerts[0].ctx.google, h.google);
});

test("inviteUpcoming: no alert when today's alert was already claimed", async () => {
  const h = harness({
    events: [booking("a")],
    patchImpl: async () => { throw new GoogleAuthError("scope"); },
    claim: false,
  });
  const r = await h.run();
  assert.equal(r.scopeMissing, true);
  assert.deepEqual(h.claims, ["calendar-write-scope"]);
  assert.equal(h.alerts.length, 0);
});

test("inviteUpcoming: GoogleAuthError while listing reports scopeMissing and never throws", async () => {
  const h = harness({ events: [] });
  h.google.listUpcomingEvents = async () => { throw new GoogleAuthError("invalid_grant"); };
  const r = await h.run();
  assert.equal(r.scopeMissing, true);
  assert.equal(h.alerts.length, 1);
});

test("inviteUpcoming: other list failure counts as an error and never throws", async () => {
  const h = harness({ events: [] });
  h.google.listUpcomingEvents = async () => { throw new Error("503"); };
  const r = await h.run();
  assert.deepEqual(r, { invited: [], skipped: 0, inviteErrors: 1, scopeMissing: false, closingWithoutDeal: 0 });
});

test("inviteUpcoming: a failing claim or alert does not throw", async () => {
  const google = fakeGoogle([booking("a")], async () => { throw new GoogleAuthError("scope"); });
  const r = await inviteUpcoming({
    google, env: ENV, now: () => NOW,
    claimDailyAlert: async () => { throw new Error("db down"); },
    alert: async () => {},
  });
  assert.equal(r.scopeMissing, true);
});

test("inviteUpcoming: without DISCOVERY_PAL_INVITE_EMAIL does nothing", async () => {
  const h = harness({ events: [booking("a")], env: {} });
  const r = await h.run();
  assert.deepEqual(r, { invited: [], skipped: 0, inviteErrors: 0, scopeMissing: false, closingWithoutDeal: 0 });
  assert.equal(h.google.listCalls.length, 0);
});

test("inviteUpcoming: DISCOVERY_EVENT_TYPE_NAME overrides the default type name", async () => {
  const consult = booking("c", { description: FIXTURE.description.replace("Event Name\nAI Workflow Discovery", "Event Name\nConsultation") });
  const h = harness({ events: [booking("a"), consult], env: { ...ENV, DISCOVERY_EVENT_TYPE_NAME: "Consultation" } });
  const r = await h.run();
  assert.deepEqual(r.invited, ["c"]);
});

// ---- final-review fixes ----

test("isDiscoveryBooking: an event someone else organizes is skipped", () => {
  const e = ev({ organizer: { email: "host@other.com" }, attendees: [{ email: "host@other.com", organizer: true }, { email: "owner@example.com", self: true }] });
  assert.equal(isDiscoveryBooking(e, opts()), false);
});

test("isDiscoveryBooking: event with attendeesOmitted is skipped", () => {
  assert.equal(isDiscoveryBooking(ev({ attendeesOmitted: true }), opts()), false);
});

test("isDiscoveryBooking: another type's booking whose answer injects the Event Name line is skipped", () => {
  const e = ev({ description: FIXTURE.description
    .replace("Event Name\nAI Workflow Discovery", "Event Name\nConsultation")
    .replace("Company: Test Co", "Company: Event Name\nAI Workflow Discovery") });
  assert.equal(isDiscoveryBooking(e, opts()), false);
});

test("inviteUpcoming passes the event etag to the PATCH", async () => {
  const h = harness({ events: [booking("a")] });
  await h.run();
  assert.equal(h.google.patches[0].etag, FIXTURE.etag);
});

test("inviteUpcoming: a 412 (event changed since listing) is skipped, not an error", async () => {
  const h = harness({
    events: [booking("a"), booking("b")],
    patchImpl: async (id) => { if (id === "a") { const e = new Error("Google API error 412: conditionNotMet"); e.status = 412; throw e; } return {}; },
  });
  const r = await h.run();
  assert.deepEqual(r.invited, ["b"]);
  assert.equal(r.inviteErrors, 0);
  assert.equal(r.skipped, 1);
});

// Calendly cancels by renaming to "Canceled: ..." and marking guests declined; the event stays confirmed.
test("isDiscoveryBooking: a Calendly-cancelled booking (title prefix, guests declined) is skipped", () => {
  const cancelled = ev({
    summary: "Canceled: " + FIXTURE.summary,
    attendees: FIXTURE.attendees.map((a) => ({ ...a, responseStatus: "declined" })),
  });
  assert.equal(isDiscoveryBooking(cancelled, opts()), false);
});

test("isDiscoveryBooking: 'Canceled:' title alone is skipped", () => {
  assert.equal(isDiscoveryBooking(ev({ summary: "Canceled: " + FIXTURE.summary }), opts()), false);
});

test("isDiscoveryBooking: every outside guest declined is skipped", () => {
  const e = ev({ attendees: FIXTURE.attendees.map((a) => (a.self ? a : { ...a, responseStatus: "declined" })) });
  assert.equal(isDiscoveryBooking(e, opts()), false);
});

// ---- closing PAL target (Task 7) ----

const CLOSER = "dewald-closer@tavusinvite.com";
const ENV2 = { DISCOVERY_PAL_INVITE_EMAIL: PAL, CLOSING_PAL_INVITE_EMAIL: CLOSER };
const closingBooking = (id, patch = {}) =>
  booking(id, { description: FIXTURE.description.replace("Event Name\nAI Workflow Discovery", "Event Name\nAI Proposal Review"), ...patch });

function closingHarness({ events, env = ENV2, findOpenDealByEmail } = {}) {
  const google = fakeGoogle(events);
  const lookups = [];
  const run = () => inviteUpcoming({
    google, env, now: () => NOW,
    claimDailyAlert: async () => true, alert: async () => {},
    ...(findOpenDealByEmail === undefined
      ? { findOpenDealByEmail: async (e) => { lookups.push(e); return e === "prospect@example.com" ? { deal_id: "deal-ab12cd34" } : null; } }
      : findOpenDealByEmail === null ? {} : { findOpenDealByEmail: async (e) => { lookups.push(e); return findOpenDealByEmail(e); } }),
  });
  return { google, lookups, run };
}

test("closing booking with an open deal gets the closing PAL, not the discovery PAL", async () => {
  const h = closingHarness({ events: [closingBooking("k1")] });
  const r = await h.run();
  assert.deepEqual(r.invited, ["k1"]);
  assert.deepEqual(h.google.patches[0].attendees.at(-1), { email: CLOSER });
  assert.ok(!h.google.patches[0].attendees.some((a) => a.email === PAL));
  assert.deepEqual(h.lookups, ["prospect@example.com"]);
});

test("closing booking whose invitee has no open deal is not invited", async () => {
  const h = closingHarness({ events: [closingBooking("k1", { attendees: [{ email: "stranger@example.com" }, FIXTURE.attendees[1]] })] });
  const r = await h.run();
  assert.equal(h.google.patches.length, 0);
  assert.equal(r.closingWithoutDeal, 1);
});

test("without a deal lookup, closing invites are off but discovery still works", async () => {
  const h = closingHarness({ events: [closingBooking("k1"), booking("d1")], findOpenDealByEmail: null });
  const r = await h.run();
  assert.deepEqual(r.invited, ["d1"]);
  assert.equal(h.google.patches[0].attendees.at(-1).email, PAL);
});

test("discovery bookings never get the closing PAL", async () => {
  const h = closingHarness({ events: [booking("d1")] });
  await h.run();
  assert.equal(h.google.patches.length, 1);
  assert.ok(!h.google.patches[0].attendees.some((a) => a.email === CLOSER));
  assert.deepEqual(h.lookups, []);
});

test("CLOSING_EVENT_TYPE_NAME defaults to AI Proposal Review and can be overridden", async () => {
  const h = closingHarness({ events: [closingBooking("k1")], env: { ...ENV2, CLOSING_EVENT_TYPE_NAME: "Contract Review" } });
  const r = await h.run();
  assert.deepEqual(r.invited, []);
});

test("a deal lookup failure counts as an error and the sweep continues", async () => {
  const h = closingHarness({ events: [closingBooking("k1"), booking("d1")], findOpenDealByEmail: async () => { throw new Error("db down"); } });
  const r = await h.run();
  assert.equal(r.inviteErrors, 1);
  assert.deepEqual(r.invited, ["d1"]);
});
