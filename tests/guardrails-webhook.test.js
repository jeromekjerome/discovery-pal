import { test } from "node:test";
import assert from "node:assert/strict";
import { createGuardrailsHandler } from "../api/webhooks/guardrails.js";

const post = (url, body) => new Request(url, { method: "POST", body: JSON.stringify(body) });
const BASE = "http://localhost/api/webhooks/guardrails?token=t";

function harness() {
  const log = [];
  const handler = createGuardrailsHandler({
    verify: () => ({ ok: true }),
    recordWebhookEvent: async (r) => { log.push(["record", r.eventType]); return true; },
    appendGuardrailEvent: async (id, ev) => { log.push(["append", id, ev.guardrail]); },
  });
  return { handler, log };
}

test("a discovery guardrail is recorded and added to its discovery session", async () => {
  const h = harness();
  const res = await h.handler(post(BASE, { conversation_id: "c1", properties: { guardrail_name: "pricing_commitment" } }));
  assert.equal(res.status, 200);
  assert.deepEqual(h.log, [["record", "pricing_commitment"], ["append", "c1", "pricing_commitment"]]);
});

test("a closing guardrail (scope=closing) is recorded but creates no discovery session", async () => {
  const h = harness();
  await h.handler(post(BASE + "&scope=closing", { conversation_id: "c2", properties: { guardrail_name: "closer_unapproved_discount" } }));
  assert.deepEqual(h.log, [["record", "closer_unapproved_discount"]]);
});

test("a closer_ guardrail from the already-provisioned PAL (no scope) creates no discovery session", async () => {
  const h = harness();
  await h.handler(post(BASE, { conversation_id: "c3", properties: { guardrail_name: "closer_payment_terms_bound" } }));
  assert.deepEqual(h.log, [["record", "closer_payment_terms_bound"]]);
});
