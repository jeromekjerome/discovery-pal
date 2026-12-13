import { test } from "node:test";
import assert from "node:assert/strict";
import { createStripeWebhookHandler } from "../api/webhooks/stripe.js";
import { createTavusClosingHandler } from "../api/webhooks/tavus-closing.js";

const post = (body, headers = {}) =>
  new Request("http://localhost/api/webhooks/x", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

// ---- Stripe ----

const PAID = { id: "evt_1", type: "invoice.paid", data: { object: { id: "in_1", livemode: false, amount_paid: 396000, metadata: { deal_id: "deal-ab12cd34" } } } };

function stripeHarness({ event = PAID, inserted = true, updateFails = false, verifyFails = false } = {}) {
  const log = [];
  const handler = createStripeWebhookHandler({
    verify: () => { if (verifyFails) throw new Error("bad sig"); return event; },
    db: { setDealStatusByInvoice: async (id, s) => { log.push(["update", id, s]); if (updateFails) throw new Error("db down"); } },
    recordWebhookEvent: async (r) => { log.push(["record", r.eventId]); return inserted; },
    alert: async (m) => { log.push(["alert", m.subject]); },
  });
  return { handler, log };
}

test("stripe: bad signature is 400 and writes nothing", async () => {
  const h = stripeHarness({ verifyFails: true });
  assert.equal((await h.handler(post("{}"))).status, 400);
  assert.deepEqual(h.log, []);
});

test("stripe: invoice.paid marks deposit_paid, then records, then alerts once", async () => {
  const h = stripeHarness();
  const res = await h.handler(post("{}"));
  assert.equal(res.status, 200);
  assert.deepEqual(h.log, [["update", "in_1", "deposit_paid"], ["record", "stripe:evt_1"], ["alert", "Deposit paid: deal-ab12cd34"]]);
});

test("stripe: a redelivered event reapplies the update but does not alert again", async () => {
  const h = stripeHarness({ inserted: false });
  await h.handler(post("{}"));
  assert.deepEqual(h.log, [["update", "in_1", "deposit_paid"], ["record", "stripe:evt_1"]]);
});

test("stripe: a failed update returns 500 and is not recorded, so the retry is processed", async () => {
  const h = stripeHarness({ updateFails: true });
  const orig = console.error; console.error = () => {};
  try {
    assert.equal((await h.handler(post("{}"))).status, 500);
  } finally { console.error = orig; }
  assert.deepEqual(h.log.map((l) => l[0]), ["update"]);
});

test("stripe: paid invoice without a deal id is recorded with no deal update", async () => {
  const ev = { ...PAID, data: { object: { ...PAID.data.object, metadata: {} } } };
  const h = stripeHarness({ event: ev });
  await h.handler(post("{}"));
  assert.deepEqual(h.log.map((l) => l[0]), ["record"]);
});

// ---- Tavus closing ----

const CLOSER = "dewald-closer@tavusinvite.com";
const READY = { event_type: "application.transcription_ready", conversation_id: "conv-1", message_id: "m1", properties: { transcript: [{ role: "user", content: "hi" }] } };
const EVENT = {
  start: { dateTime: "2026-12-20T15:00:00Z" },
  attendees: [{ email: "owner@example.com", self: true }, { email: CLOSER }, { email: "Pat@Example.com" }],
};

function tavusHarness({ linked = 1, events = [EVENT], deal = { deal_id: "deal-ab12cd34" }, inserted = true, verifyOk = true, updateFails = false, firstSeen = new Date("2026-12-20T15:02:00Z"), now } = {}) {
  const log = [];
  let saves = 0;
  const handler = createTavusClosingHandler({
    verify: () => (verifyOk ? { ok: true } : { ok: false, reason: "Invalid HMAC signature" }),
    db: {
      saveClosingTranscript: async (id, t) => { log.push(["save", id, t.length]); if (updateFails) throw new Error("db down"); return saves++ === 0 ? linked : 1; },
      firstSeenAt: async () => firstSeen,
      // A successful closing call has already drafted the invoice, so the deal is no longer "open".
      findOpenDealByEmail: async () => null,
      findUnlinkedDealByEmail: async (e) => { log.push(["byEmail", e]); return e === "pat@example.com" ? deal : null; },
      linkClosingConversation: async (d, c) => { log.push(["link", d, c]); },
    },
    google: { listEventsAround: async (d, w) => { log.push(["list", d.toISOString(), w]); return events; } },
    recordWebhookEvent: async (r) => { log.push(["record", r.eventId]); return inserted; },
    alert: async (m) => { log.push(["alert", m.subject]); },
    env: () => ({ CLOSING_PAL_INVITE_EMAIL: CLOSER }),
    ...(now ? { now } : {}),
  });
  return { handler, log };
}

test("tavus closing: bad signature is 401", async () => {
  const h = tavusHarness({ verifyOk: false });
  assert.equal((await h.handler(post(READY))).status, 401);
  assert.deepEqual(h.log, []);
});

test("tavus closing: transcript for a linked conversation is saved, then recorded", async () => {
  const h = tavusHarness();
  assert.equal((await h.handler(post(READY))).status, 200);
  assert.deepEqual(h.log, [["save", "conv-1", 1], ["record", "tavus_closing:m1"]]);
});

test("tavus closing: an invite-joined call is matched via the calendar and linked to the deal", async () => {
  const h = tavusHarness({ linked: 0 });
  await h.handler(post(READY));
  assert.deepEqual(h.log, [
    ["save", "conv-1", 1],
    ["list", "2026-12-20T15:02:00.000Z", 90],
    ["byEmail", "pat@example.com"],
    ["link", "deal-ab12cd34", "conv-1"],
    ["save", "conv-1", 1],
    ["record", "tavus_closing:m1"],
  ]);
});

test("tavus closing: no matching event alerts the owner once", async () => {
  const h = tavusHarness({ linked: 0, events: [] });
  await h.handler(post(READY));
  assert.deepEqual(h.log.filter((l) => l[0] === "alert"), [["alert", "Closing call not matched to a deal: conv-1"]]);
  assert.ok(h.log.some((l) => l[0] === "record"));
  const again = tavusHarness({ linked: 0, events: [], inserted: false });
  await again.handler(post(READY));
  assert.equal(again.log.filter((l) => l[0] === "alert").length, 0);
});

test("tavus closing: event found but no open deal for its guests alerts the owner", async () => {
  const h = tavusHarness({ linked: 0, deal: null });
  await h.handler(post(READY));
  assert.ok(!h.log.some((l) => l[0] === "link"));
  assert.deepEqual(h.log.filter((l) => l[0] === "alert"), [["alert", "Closing call not matched to a deal: conv-1"]]);
});

test("tavus closing: a failed update returns 500 and is not recorded", async () => {
  const h = tavusHarness({ updateFails: true });
  const orig = console.error; console.error = () => {};
  try {
    assert.equal((await h.handler(post(READY))).status, 500);
  } finally { console.error = orig; }
  assert.ok(!h.log.some((l) => l[0] === "record"));
});

test("tavus closing: other event types are only recorded", async () => {
  const h = tavusHarness();
  await h.handler(post({ event_type: "system.replica_joined", conversation_id: "conv-1", message_id: "m0" }));
  assert.deepEqual(h.log, [["record", "tavus_closing:m0"]]);
});

test("I3: a calendar read failure still records the transcript and alerts the owner", async () => {
  const h = tavusHarness({ linked: 0 });
  const orig = console.error; console.error = () => {};
  let res;
  try {
    const handler = createTavusClosingHandler({
      verify: () => ({ ok: true }),
      db: { saveClosingTranscript: async () => 0, firstSeenAt: async () => null, findOpenDealByEmail: async () => null, linkClosingConversation: async () => {} },
      google: { listEventsAround: async () => { throw new Error("invalid_grant"); } },
      recordWebhookEvent: async (r) => { h.log.push(["record", r.eventId]); return true; },
      alert: async (m) => { h.log.push(["alert", m.subject, m.text]); },
      env: () => ({ CLOSING_PAL_INVITE_EMAIL: CLOSER }),
    });
    res = await handler(post(READY));
  } finally { console.error = orig; }
  assert.equal(res.status, 200);
  assert.deepEqual(h.log.map((l) => l[0]), ["record", "alert"]);
  assert.match(h.log[1][2], /invalid_grant/);
});

// ---- outside review fixes ----

test("tavus closing: a call whose deal already has its draft invoice still gets its transcript", async () => {
  const h = tavusHarness({ linked: 0, deal: { deal_id: "deal-ab12cd34", status: "invoice_drafted" } });
  await h.handler(post(READY));
  assert.ok(h.log.some((l) => l[0] === "link"));
  assert.ok(!h.log.some((l) => l[0] === "alert"));
});

test("tavus closing: a 45-minute call with no early webhook still matches its booking", async () => {
  const h = tavusHarness({ linked: 0, firstSeen: null, now: () => new Date("2026-12-20T15:45:00Z") });
  await h.handler(post(READY));
  assert.ok(h.log.some((l) => l[0] === "link"));
});
