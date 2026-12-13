import test from "node:test";
import assert from "node:assert/strict";
import { createSweepHandler } from "../api/cron/sweep-drafts.js";
import { alertExhaustedSession, exhaustionAlert } from "../lib/pipeline.js";

const req = (token, method = "GET") =>
  new Request("http://localhost/api/cron/sweep-drafts", { method, headers: token ? { authorization: `Bearer ${token}` } : {} });

const INVITES = { invited: ["ev1"], skipped: 2, inviteErrors: 0, scopeMissing: false };
const RESEARCH = { researched: ["ev9"], reused: [], failed: [], skipped: 0, capped: 0 };

function build(env, overrides = {}) {
  const calls = { list: [], process: [], deps: 0, exhaustedList: [], exhaustedAlert: [], invite: 0, research: [], order: [] };
  const handler = createSweepHandler({
    env: () => env,
    listCandidates: async (a) => { calls.list.push(a); return ["c1", "c2"]; },
    makeDeps: () => { calls.deps += 1; return { tag: "deps" }; },
    processSession: async (id, deps) => { calls.process.push([id, deps]); calls.order.push(`process:${id}`); return id === "c1" ? { outcome: "drafted" } : { outcome: "skipped", reason: "no_email" }; },
    listExhausted: async (a) => { calls.exhaustedList.push(a); return []; },
    alertExhausted: async (row, deps) => { calls.exhaustedAlert.push([row, deps]); },
    invite: async () => { calls.invite += 1; return INVITES; },
    research: async (opts) => { calls.research.push(opts); calls.order.push("research"); return RESEARCH; },
    ...overrides,
  });
  return { handler, calls };
}

test("401 without bearer, with wrong bearer, and when CRON_SECRET unset", async () => {
  const { handler, calls } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: "2026-01-01" });
  assert.equal((await handler(req())).status, 401);
  assert.equal((await handler(req("wrong"))).status, 401);
  assert.equal((await handler(req("s3cret!"))).status, 401);
  const unset = build({ DRAFTS_START_AT: "2026-01-01" });
  assert.equal((await unset.handler(req("anything"))).status, 401);
  assert.equal((await unset.handler(req(""))).status, 401);
  assert.equal(calls.list.length, 0);
  assert.equal(calls.invite + unset.calls.invite, 0, "unauthorized requests never run invites");
});

test("200 with note and no query when DRAFTS_START_AT unset or invalid", async () => {
  for (const v of [undefined, "", "not-a-date"]) {
    const { handler, calls } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: v });
    const res = await handler(req("s3cret"));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { invites: INVITES, processed: [], note: "DRAFTS_START_AT not set", research: RESEARCH });
    assert.equal(calls.list.length, 0);
    assert.equal(calls.invite, 1, "invites run even when drafting is off");
  }
});

test("processes candidates sequentially with deps built once; GET and POST", async () => {
  for (const method of ["GET", "POST"]) {
    const { handler, calls } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: "2026-01-01T00:00:00Z" });
    const res = await handler(req("s3cret", method));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { invites: INVITES, processed: [
      { conversation_id: "c1", outcome: "drafted" },
      { conversation_id: "c2", outcome: "skipped", reason: "no_email" },
    ], deferred: [], alerted: [], research: RESEARCH });
    assert.equal(calls.deps, 1);
    assert.deepEqual(calls.process.map((c) => c[0]), ["c1", "c2"]);
    assert.ok(calls.process.every((c) => c[1].tag === "deps"));
    assert.deepEqual(calls.list, [{ startAt: "2026-01-01T00:00:00.000Z", limit: 3 }]);
  }
});

test("stops starting sessions after the 120s budget and reports them as deferred", async () => {
  let t = 1_000_000;
  const { handler, calls } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: "2026-01-01T00:00:00Z" }, {
    now: () => t,
    listCandidates: async () => ["c1", "c2", "c3"],
    processSession: async (id) => { calls.process.push([id]); t += 121_000; return { outcome: "drafted" }; },
  });
  const res = await handler(req("s3cret"));
  const body = await res.json();
  assert.deepEqual(calls.process.map((c) => c[0]), ["c1"]);
  assert.deepEqual(body.processed, [{ conversation_id: "c1", outcome: "drafted" }]);
  assert.deepEqual(body.deferred, ["c2", "c3"]);
  assert.equal(calls.exhaustedList.length, 1, "exhausted pass still runs after deferring");
});

test("sessions within the budget are all processed", async () => {
  let t = 0;
  const { handler, calls } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: "2026-01-01T00:00:00Z" }, {
    now: () => t,
    processSession: async (id) => { calls.process.push([id]); t += 59_000; return { outcome: "drafted" }; },
  });
  const body = await (await handler(req("s3cret"))).json();
  assert.deepEqual(calls.process.map((c) => c[0]), ["c1", "c2"]);
  assert.deepEqual(body.deferred, []);
});

test("alerts exhausted, unalerted sessions after processing candidates", async () => {
  const order = [];
  const rows = [
    { conversation_id: "x1", last_error: "calendar 503" },
    { conversation_id: "x2", last_error: null },
  ];
  const { handler, calls } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: "2026-01-01T00:00:00Z" }, {
    processSession: async (id) => { order.push(`process:${id}`); return { outcome: "drafted" }; },
    listExhausted: async (a) => { calls.exhaustedList.push(a); order.push("listExhausted"); return rows; },
    alertExhausted: async (row, deps) => { calls.exhaustedAlert.push([row, deps]); order.push(`alert:${row.conversation_id}`); },
  });
  const body = await (await handler(req("s3cret"))).json();
  assert.deepEqual(order, ["process:c1", "process:c2", "listExhausted", "alert:x1", "alert:x2"]);
  assert.deepEqual(calls.exhaustedList, [{ startAt: "2026-01-01T00:00:00.000Z", limit: 10 }]);
  assert.deepEqual(calls.exhaustedAlert.map(([r]) => r), rows);
  assert.ok(calls.exhaustedAlert.every(([, d]) => d.tag === "deps"));
  assert.deepEqual(body.alerted, ["x1", "x2"]);
});

test("a failing exhausted pass does not lose the processed results", async () => {
  const orig = console.error;
  console.error = () => {};
  try {
    const { handler } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: "2026-01-01T00:00:00Z" }, {
      listExhausted: async () => { throw new Error("db blip"); },
    });
    const res = await handler(req("s3cret"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.processed.length, 2);
    assert.deepEqual(body.alerted, []);
  } finally {
    console.error = orig;
  }
});

test("alertExhaustedSession sends the retry-limit alert and marks alerted", async () => {
  for (const [lastError, expected] of [
    ["calendar 503", /Last error: calendar 503/],
    [null, /Last error: run did not finish \(likely hit the 300s function limit\)/],
  ]) {
    const alerts = [];
    const marked = [];
    const deps = { alert: async (m) => { alerts.push(m); }, db: { markAlerted: async (id) => { marked.push(id); } } };
    await alertExhaustedSession({ conversation_id: "x1", last_error: lastError }, deps);
    assert.equal(alerts.length, 1);
    assert.deepEqual(alerts[0], exhaustionAlert("x1", 5, lastError || "run did not finish (likely hit the 300s function limit)"));
    assert.match(alerts[0].subject, /x1 failed 5 times/);
    assert.match(alerts[0].text, expected);
    assert.match(alerts[0].text, /\/api\/generate-proposal/);
    assert.deepEqual(marked, ["x1"]);
  }
});

test("a rejecting invite step does not block draft processing", async () => {
  const orig = console.error;
  console.error = () => {};
  try {
    const { handler, calls } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: "2026-01-01T00:00:00Z" }, {
      invite: async () => { throw new Error("calendar exploded"); },
    });
    const res = await handler(req("s3cret"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.invites, { error: "calendar exploded" });
    assert.deepEqual(calls.process.map((c) => c[0]), ["c1", "c2"]);
  } finally {
    console.error = orig;
  }
});

test("invites run before drafting and count against the same time budget", async () => {
  let t = 0;
  const order = [];
  const { handler } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: "2026-01-01T00:00:00Z" }, {
    now: () => t,
    invite: async () => { order.push("invite"); t += 121_000; return INVITES; },
    processSession: async (id) => { order.push(id); return { outcome: "drafted" }; },
  });
  const body = await (await handler(req("s3cret"))).json();
  assert.deepEqual(order, ["invite"]);
  assert.deepEqual(body.deferred, ["c1", "c2"]);
});

test("invites is null when the invite step has nothing to run (Google not configured)", async () => {
  const { handler } = build({ CRON_SECRET: "s3cret" }, { invite: async () => null });
  assert.deepEqual(await (await handler(req("s3cret"))).json(), { invites: null, processed: [], note: "DRAFTS_START_AT not set", research: RESEARCH });
});

test("a hung invite step is cut off so drafting still runs", async () => {
  const orig = console.error;
  console.error = () => {};
  try {
    const { handler, calls } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: "2026-01-01T00:00:00Z" }, {
      invite: () => new Promise(() => {}),
      inviteTimeoutMs: 20,
    });
    const body = await (await handler(req("s3cret"))).json();
    assert.match(body.invites.error, /timed out/);
    assert.deepEqual(calls.process.map((c) => c[0]), ["c1", "c2"]);
  } finally {
    console.error = orig;
  }
});

// ---- prospect research ----

test("research runs after every draft session, with a deadline 220 s after the run began", async () => {
  let t = 1_000_000;
  const { handler, calls } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: "2026-01-01T00:00:00Z" }, { now: () => t });
  const body = await (await handler(req("s3cret"))).json();
  assert.deepEqual(calls.order, ["process:c1", "process:c2", "research"]);
  assert.equal(calls.research[0].deadline, 1_000_000 + 220_000);
  assert.deepEqual(body.research, RESEARCH);
});

test("research runs even when drafting is off", async () => {
  const { handler, calls } = build({ CRON_SECRET: "s3cret" });
  await handler(req("s3cret"));
  assert.equal(calls.research.length, 1);
});

test("a research failure is reported and leaves drafting results intact", async () => {
  const { handler } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: "2026-01-01T00:00:00Z" }, { research: async () => { throw new Error("anthropic down"); } });
  const orig = console.error; console.error = () => {};
  try {
    const res = await handler(req("s3cret"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.processed.length, 2);
    assert.match(body.research.error, /anthropic down/);
  } finally { console.error = orig; }
});
