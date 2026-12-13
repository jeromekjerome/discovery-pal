import { test } from "node:test";
import assert from "node:assert/strict";
import { researchUpcoming } from "../lib/research-step.js";
import fixture from "./fixtures/calendly-event.json" with { type: "json" };

const NOW = new Date("2026-12-14T12:00:00Z");
const ENV = { DISCOVERY_PAL_INVITE_EMAIL: "disc@tavusinvite.com", CLOSING_PAL_INVITE_EMAIL: "close@tavusinvite.com", CLOSING_EVENT_TYPE_NAME: "AI Proposal Review" };
const BRIEF = { company: { name: "Acme", confidence: "medium" }, person: { likely_role: "Ops", confidence: "low" }, likely_compliance: [], probing_questions: [], sources: [] };

function booking({ id, type = "AI Workflow Discovery", hoursAhead = 24, email = "pat@acme.com", summary = "Pat and Owner", status = "confirmed" }) {
  const start = new Date(NOW.getTime() + hoursAhead * 3600e3).toISOString();
  return {
    ...fixture, id, summary, status, start: { dateTime: start }, end: { dateTime: start },
    description: fixture.description.replace("AI Workflow Discovery", type),
    attendees: [{ email: "owner@x.com", self: true, organizer: true, responseStatus: "accepted" }, { email, responseStatus: "accepted" }],
  };
}

function harness({ events = [], rows = {}, fresh = null, today = 0, researchFails = false, researchDelayMs = 0, listFails = false, claimed = true } = {}) {
  const log = [];
  const db = {
    getResearch: async (id) => rows[id] || null,
    claimResearch: async (r) => { log.push(["claim", r.eventId, r.eventType]); return { ...(rows[r.eventId] || {}), claimed }; },
    saveResearchDone: async (id) => { log.push(["done", id]); },
    saveResearchFailed: async (id, m) => { log.push(["failed", id, m]); },
    saveReusedBrief: async (r) => { log.push(["reused", r.eventId]); },
    findFreshBriefByEmail: async (e) => { log.push(["fresh?", e]); return fresh && fresh.email === e ? { brief: BRIEF } : null; },
    countResearchToday: async () => today,
  };
  let t = NOW.getTime();
  const alerts = [];
  const claimedAlerts = new Set();
  const deps = {
    google: { listUpcomingEvents: async () => { if (listFails) throw new Error("google down"); return events; } },
    db,
    research: async ({ facts, eventType, dealCompany }) => {
      log.push(["research", facts.eventId, eventType, dealCompany || ""]);
      if (researchDelayMs) await new Promise((r) => setTimeout(r, researchDelayMs));
      if (researchFails) throw new Error("boom");
      return BRIEF;
    },
    env: ENV,
    now: () => new Date(t),
    deadline: NOW.getTime() + 200_000,
    claimDailyAlert: async (k) => { if (claimedAlerts.has(k)) return false; claimedAlerts.add(k); return true; },
    alert: async (m) => { alerts.push(m.subject); },
    findOpenDealByEmail: async (e) => (e === "pat@acme.com" ? { company_name: "Acme Freight LLC" } : null),
  };
  return { deps, log, alerts, advance: (ms) => { t += ms; } };
}

const researched = (log) => log.filter((l) => l[0] === "research").map((l) => l[1]);

test("both booking types are researched, soonest call first", async () => {
  const h = harness({ events: [booking({ id: "late", hoursAhead: 48 }), booking({ id: "close", type: "AI Proposal Review", hoursAhead: 5, email: "sam@beta.com" }), booking({ id: "soon", hoursAhead: 6 })] });
  const r = await researchUpcoming(h.deps);
  assert.deepEqual(researched(h.log), ["close", "soon", "late"]);
  assert.deepEqual(r.researched, ["close", "soon", "late"]);
  assert.deepEqual(h.log.find((l) => l[1] === "close" && l[0] === "claim").slice(2), ["closing"]);
});

test("a closing booking passes its deal's company to research", async () => {
  const h = harness({ events: [booking({ id: "c1", type: "AI Proposal Review" })] });
  await researchUpcoming(h.deps);
  assert.deepEqual(h.log.find((l) => l[0] === "research"), ["research", "c1", "closing", "Acme Freight LLC"]);
});

test("cancelled, 'Canceled:', past, other-type and guestless events are not researched", async () => {
  const guestless = { ...booking({ id: "g" }), attendees: [{ email: "owner@x.com", self: true }] };
  const h = harness({ events: [booking({ id: "a", status: "cancelled" }), booking({ id: "b", summary: "Canceled: Pat and Owner" }), booking({ id: "c", hoursAhead: -2 }), booking({ id: "d", type: "Consultation" }), guestless] });
  const r = await researchUpcoming(h.deps);
  assert.deepEqual(researched(h.log), []);
  assert.equal(r.skipped, 5);
});

test("done bookings and bookings out of attempts are skipped; a failed one with attempts left is retried", async () => {
  const h = harness({
    events: [booking({ id: "done" }), booking({ id: "spent" }), booking({ id: "retry" })],
    rows: { done: { status: "done", attempts: 1 }, spent: { status: "failed", attempts: 3 }, retry: { status: "failed", attempts: 1 } },
  });
  await researchUpcoming(h.deps);
  assert.deepEqual(researched(h.log), ["retry"]);
});

test("a rescheduled booking (same event id, already done) is not researched again", async () => {
  const h = harness({ events: [booking({ id: "ev", hoursAhead: 72 })], rows: { ev: { status: "done", attempts: 1 } } });
  await researchUpcoming(h.deps);
  assert.deepEqual(researched(h.log), []);
});

test("a closing booking reuses a fresh discovery brief for the same email, without a research call", async () => {
  const h = harness({ events: [booking({ id: "c1", type: "AI Proposal Review" })], fresh: { email: "pat@acme.com" } });
  const r = await researchUpcoming(h.deps);
  assert.deepEqual(researched(h.log), []);
  assert.deepEqual(r.reused, ["c1"]);
});

test("a closing booking under a different email is researched", async () => {
  const h = harness({ events: [booking({ id: "c1", type: "AI Proposal Review", email: "new@other.com" })], fresh: { email: "pat@acme.com" } });
  await researchUpcoming(h.deps);
  assert.deepEqual(researched(h.log), ["c1"]);
});

test("a discovery booking never reuses an older brief", async () => {
  const h = harness({ events: [booking({ id: "d1" })], fresh: { email: "pat@acme.com" } });
  await researchUpcoming(h.deps);
  assert.deepEqual(researched(h.log), ["d1"]);
});

test("the deadline stops new research", async () => {
  const h = harness({ events: [booking({ id: "a", hoursAhead: 5 }), booking({ id: "b", hoursAhead: 6 })] });
  h.deps.research = async ({ facts }) => { h.log.push(["research", facts.eventId]); h.advance(250_000); return BRIEF; };
  await researchUpcoming(h.deps);
  assert.deepEqual(researched(h.log), ["a"]);
});

test("the daily cap stops research and alerts once a day", async () => {
  const h = harness({ events: [booking({ id: "a" })], today: 25 });
  const r1 = await researchUpcoming(h.deps);
  const r2 = await researchUpcoming(h.deps);
  assert.deepEqual(researched(h.log), []);
  assert.equal(r1.capped, 1);
  assert.equal(r2.capped, 1);
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0], /research/i);
});

test("a failed or timed-out research is recorded and the step still finishes", async () => {
  const h = harness({ events: [booking({ id: "a" })], researchFails: true });
  const r = await researchUpcoming(h.deps);
  assert.deepEqual(r.failed, ["a"]);
  assert.ok(h.log.some((l) => l[0] === "failed" && l[1] === "a"));

  const slow = harness({ events: [booking({ id: "b" })], researchDelayMs: 200 });
  const r2 = await researchUpcoming({ ...slow.deps, callTimeoutMs: 20 });
  assert.deepEqual(r2.failed, ["b"]);
  assert.match(slow.log.find((l) => l[0] === "failed")[2], /timed out/);
});

test("a booking another run already claimed is left alone", async () => {
  const h = harness({ events: [booking({ id: "a" })], claimed: false });
  await researchUpcoming(h.deps);
  assert.deepEqual(researched(h.log), []);
});

test("a calendar error returns empty results instead of throwing", async () => {
  const h = harness({ listFails: true });
  const orig = console.error; console.error = () => {};
  try {
    const r = await researchUpcoming(h.deps);
    assert.deepEqual(r.researched, []);
    assert.ok(r.error);
  } finally { console.error = orig; }
});

// ---- final review fixes ----

test("a research call is not started with less than a full call's time left", async () => {
  const h = harness({ events: [booking({ id: "a" })] });
  const r = await researchUpcoming({ ...h.deps, deadline: NOW.getTime() + 15_000, callTimeoutMs: 60_000 });
  assert.deepEqual(researched(h.log), []);
  assert.ok(!h.log.some((l) => l[0] === "claim"));
  assert.equal(r.deferred, 1);
});

test("a timed-out research call is aborted", async () => {
  const h = harness({ events: [booking({ id: "a" })] });
  let aborted = false;
  h.deps.research = ({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); }));
  await researchUpcoming({ ...h.deps, callTimeoutMs: 20 });
  assert.equal(aborted, true);
});

test("a request the API rejects (bad request, key or permission) stops the run, refunds the attempt and alerts once a day", async () => {
  for (const status of [400, 401, 403]) {
    const h = harness({ events: [booking({ id: "a", hoursAhead: 5 }), booking({ id: "b", hoursAhead: 6 })] });
    const refunds = [];
    h.deps.db.refundAttempt = async (id, m) => { refunds.push([id, m]); };
    h.deps.research = async ({ facts }) => { h.log.push(["research", facts.eventId]); throw Object.assign(new Error("invalid_request_error"), { status }); };
    const r = await researchUpcoming(h.deps);
    await researchUpcoming(h.deps);
    assert.deepEqual(researched(h.log).slice(0, 1), ["a"]);
    assert.equal(researched(h.log).filter((x) => x === "b").length, 0, "stops before the next booking");
    assert.equal(refunds[0][0], "a");
    assert.match(r.error, /invalid_request_error/);
    assert.equal(h.alerts.filter((s) => /not working/i.test(s)).length, 1);
  }
});

test("a booking whose third attempt fails triggers one alert a day", async () => {
  const h = harness({ events: [booking({ id: "a" })], researchFails: true, rows: { a: { status: "failed", attempts: 2 } } });
  h.deps.db.claimResearch = async (r) => ({ attempts: 3, claimed: true });
  await researchUpcoming(h.deps);
  await researchUpcoming(h.deps);
  assert.equal(h.alerts.filter((s) => /gave up/i.test(s)).length, 1);
});
