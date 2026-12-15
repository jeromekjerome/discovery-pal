import { test } from "node:test";
import assert from "node:assert/strict";
import { createSessionsHandler } from "../api/sessions.js";
import { createGenerateProposalHandler } from "../api/generate-proposal.js";

const TOKEN = "owner-tok";
const SESSION = { conversation_id: "c1", transcript: [{ role: "user", content: "private" }] };

const req = (path, { method = "GET", token, body } = {}) =>
  new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { "x-start-token": token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

function sessions(env = { START_SESSION_TOKEN: TOKEN }) {
  const calls = [];
  const h = createSessionsHandler({
    getSession: async (id) => { calls.push(["get", id]); return id === "c1" ? SESSION : null; },
    listRecentSessions: async (n) => { calls.push(["list", n]); return [{ conversation_id: "c1" }]; },
    env: () => env,
  });
  return { h, calls };
}

function proposals(env = { START_SESSION_TOKEN: TOKEN }) {
  const calls = [];
  const h = createGenerateProposalHandler({
    generate: async (id, opts) => { calls.push([id, opts]); return { conversation_id: id, proposal_markdown: "private" }; },
    env: () => env,
  });
  return { h, calls };
}

const REFUSED = [
  ["no token", undefined, undefined],
  ["a wrong token", "nope", undefined],
  ["any token while START_SESSION_TOKEN is unset", "anything", {}],
];

for (const [label, token, env] of REFUSED) {
  test(`sessions list and detail refuse ${label} without reading the database`, async () => {
    const { h, calls } = sessions(env);
    for (const path of ["/api/sessions", "/api/sessions?id=c1"]) {
      const res = await h.GET(req(path, { token }));
      assert.equal(res.status, 403);
      assert.deepEqual(Object.keys(await res.json()), ["error"]);
    }
    assert.deepEqual(calls, []);
  });

  test(`generate-proposal refuses ${label} without generating`, async () => {
    const { h, calls } = proposals(env);
    const res = await h.POST(req("/api/generate-proposal", { method: "POST", token, body: { conversation_id: "c1", force: true } }));
    assert.equal(res.status, 403);
    assert.deepEqual(Object.keys(await res.json()), ["error"]);
    assert.deepEqual(calls, []);
  });
}

test("sessions answers the owner: list, detail and not found", async () => {
  const { h } = sessions();
  assert.deepEqual(await (await h.GET(req("/api/sessions", { token: TOKEN }))).json(), { sessions: [{ conversation_id: "c1" }] });
  assert.deepEqual(await (await h.GET(req("/api/sessions?id=c1", { token: TOKEN }))).json(), { session: SESSION });
  assert.equal((await h.GET(req("/api/sessions?id=nope", { token: TOKEN }))).status, 404);
});

test("generate-proposal works for the owner and still needs a conversation id", async () => {
  const { h, calls } = proposals();
  const post = (body) => h.POST(req("/api/generate-proposal", { method: "POST", token: TOKEN, body }));
  assert.equal((await post({ conversation_id: "c1", force: true })).status, 200);
  assert.deepEqual(calls, [["c1", { force: true }]]);
  assert.equal((await post({})).status, 400);
});
