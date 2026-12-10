import test from "node:test";
import assert from "node:assert/strict";
import { createSweepHandler } from "../api/cron/sweep-drafts.js";

const req = (token, method = "GET") =>
  new Request("http://localhost/api/cron/sweep-drafts", { method, headers: token ? { authorization: `Bearer ${token}` } : {} });

function build(env, overrides = {}) {
  const calls = { list: [], process: [], deps: 0 };
  const handler = createSweepHandler({
    env: () => env,
    listCandidates: async (a) => { calls.list.push(a); return ["c1", "c2"]; },
    makeDeps: () => { calls.deps += 1; return { tag: "deps" }; },
    processSession: async (id, deps) => { calls.process.push([id, deps]); return id === "c1" ? { outcome: "drafted" } : { outcome: "skipped", reason: "no_email" }; },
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
});

test("200 with note and no query when DRAFTS_START_AT unset or invalid", async () => {
  for (const v of [undefined, "", "not-a-date"]) {
    const { handler, calls } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: v });
    const res = await handler(req("s3cret"));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { processed: [], note: "DRAFTS_START_AT not set" });
    assert.equal(calls.list.length, 0);
  }
});

test("processes candidates sequentially with deps built once; GET and POST", async () => {
  for (const method of ["GET", "POST"]) {
    const { handler, calls } = build({ CRON_SECRET: "s3cret", DRAFTS_START_AT: "2026-01-01T00:00:00Z" });
    const res = await handler(req("s3cret", method));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { processed: [
      { conversation_id: "c1", outcome: "drafted" },
      { conversation_id: "c2", outcome: "skipped", reason: "no_email" },
    ] });
    assert.equal(calls.deps, 1);
    assert.deepEqual(calls.process.map((c) => c[0]), ["c1", "c2"]);
    assert.ok(calls.process.every((c) => c[1].tag === "deps"));
    assert.deepEqual(calls.list, [{ startAt: "2026-01-01T00:00:00.000Z", limit: 3 }]);
  }
});
