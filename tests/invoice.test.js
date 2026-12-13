import { test } from "node:test";
import assert from "node:assert/strict";
import { createDraftInvoice } from "../lib/invoice.js";

const DEAL = {
  deal_id: "deal-ab12cd34", company_name: "Test Co", prospect_email: "pat@example.com",
  list_price_usd: 22000, optional_phase_name: "Phase 2", optional_phase_price_usd: 4000,
  max_discount_pct: 15, deposit_pct: 20, invoice_net_days: 7,
  milestone_splits: [{ name: "M1", pct: 40 }, { name: "M2", pct: 40 }],
  status: "negotiating", stripe_invoice_id: null, stripe_customer_id: null,
};
const ARGS = { deal_id: DEAL.deal_id, company_name: "Test Co", billing_email: "pat@example.com", discount_pct: 10, drop_optional_phase: false, prospect_confirmed: true };

function harness({ lock = true, stripeFail = {}, deal = DEAL } = {}) {
  const log = [];
  const db = {
    lockForInvoicing: async (id) => { log.push(["lock", id]); return lock; },
    saveDraftInvoice: async (id, v) => { log.push(["saveDraft", id, v]); },
    finishInvoice: async (id, v) => { log.push(["finish", id, v]); },
    markInvoiceError: async (id, m) => { log.push(["error", id, m]); },
    releaseInvoicing: async (id) => { log.push(["release", id]); },
    saveStripeCustomer: async (id, c) => { log.push(["saveCustomer", id, c]); },
    markStaleInvoicingError: async (id, m) => { log.push(["staleError", id, m]); return true; },
  };
  const forbidden = () => { throw new Error("must not send or finalize"); };
  const stripe = {
    customers: {
      create: async (p, o) => { log.push(["customers.create", p, o]); return { id: "cus_1" }; },
      list: async () => { throw new Error("customers.list must not be used"); },
    },
    invoices: {
      create: async (p, o) => { log.push(["invoices.create", p, o]); if (stripeFail.invoice === "connection") { const e = new Error("socket hang up"); e.type = "StripeConnectionError"; throw e; }
        if (stripeFail.invoice) { const e = new Error("stripe down"); e.type = "StripeAPIError"; e.statusCode = 500; throw e; } return { id: "in_1", hosted_invoice_url: null, livemode: false }; },
      sendInvoice: forbidden, finalizeInvoice: forbidden,
    },
    invoiceItems: {
      create: async (p, o) => { log.push(["items.create", p, o]); if (stripeFail.item) throw new Error("item boom sk_test_secret"); return { id: "ii_1" }; },
    },
  };
  const alerts = [];
  const run = createDraftInvoice({ db, stripe, alert: async (m) => { alerts.push(m); }, env: {} });
  return { run: (args = ARGS) => run(deal, args), log, alerts, kinds: () => log.map((l) => l[0]) };
}

test("refuses without explicit confirmation or company; no Stripe call", async () => {
  for (const missing of ["prospect_confirmed", "company_name"]) {
    const h = harness();
    const r = await h.run({ ...ARGS, [missing]: missing === "prospect_confirmed" ? "no" : "" });
    assert.equal(r.ok, false, missing);
    assert.deepEqual(h.kinds(), [], missing);
  }
});

test("out-of-bounds terms are refused before locking", async () => {
  const h = harness();
  const r = await h.run({ ...ARGS, discount_pct: 40 });
  assert.equal(r.ok, false);
  assert.ok(r.violations.includes("Maximum approved discount is 15%."));
  assert.deepEqual(h.kinds(), []);
});

test("happy path drafts (never sends) the deposit invoice and alerts the owner", async () => {
  const h = harness();
  const r = await h.run();
  assert.equal(r.ok, true);
  assert.equal(r.drafted, true);
  assert.deepEqual(h.kinds(), ["lock", "customers.create", "saveCustomer", "invoices.create", "saveDraft", "items.create", "finish"]);
  const [, inv, invOpts] = h.log.find((l) => l[0] === "invoices.create");
  assert.equal(inv.auto_advance, false);
  assert.equal(inv.collection_method, "send_invoice");
  assert.equal(inv.days_until_due, 7);
  assert.equal(inv.customer, "cus_1");
  assert.equal(inv.metadata.deal_id, DEAL.deal_id);
  assert.match(invOpts.idempotencyKey, new RegExp(`^deal-inv-${DEAL.deal_id}-[0-9a-f]{12}$`));
  const [, item] = h.log.find((l) => l[0] === "items.create");
  assert.equal(item.amount, 3960 * 100);
  assert.equal(item.invoice, "in_1");
  const [, , fin] = h.log.find((l) => l[0] === "finish");
  assert.equal(fin.agreedTerms.billing_email, "pat@example.com");
  assert.equal(fin.agreedTerms.final_total_usd, 19800);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].subject, `Draft invoice ready: Test Co (${DEAL.deal_id})`);
  assert.match(h.alerts[0].text, /in_1/);
  assert.doesNotMatch(JSON.stringify(r), /https?:\/\//);
  assert.match(r.message, /team will review/i);
});

test("a different billing email is flagged to the owner and never overwrites the prospect email", async () => {
  const h = harness();
  const r = await h.run({ ...ARGS, billing_email: "ap@testco.com" });
  assert.equal(r.ok, true);
  assert.match(h.alerts[0].text, /Billing email differs from the prospect email on file/);
  assert.match(h.alerts[0].text, /ap@testco\.com/);
  for (const [, , v] of h.log) assert.ok(!v || typeof v !== "object" || !("prospect_email" in v));
});

test("billing email that differs only by case is not flagged", async () => {
  const h = harness();
  await h.run({ ...ARGS, billing_email: "PAT@Example.com" });
  assert.doesNotMatch(h.alerts[0].text, /differs/);
});

test("reuses the deal's Stripe customer; otherwise creates one tagged with the deal", async () => {
  const h = harness({ deal: { ...DEAL, stripe_customer_id: "cus_existing" } });
  await h.run();
  assert.ok(!h.kinds().includes("customers.create"));
  assert.equal(h.log.find((l) => l[0] === "invoices.create")[1].customer, "cus_existing");
  const h2 = harness();
  await h2.run();
  const [, cust] = h2.log.find((l) => l[0] === "customers.create");
  assert.equal(cust.metadata.deal_id, DEAL.deal_id);
  assert.equal(cust.email, "pat@example.com");
});

test("item failure after the invoice exists keeps the invoice id, marks the error and alerts", async () => {
  const h = harness({ stripeFail: { item: true } });
  const r = await h.run();
  assert.equal(r.ok, false);
  assert.equal(r.error, "I couldn't finish the invoice; the team will follow up.");
  assert.deepEqual(h.kinds(), ["lock", "customers.create", "saveCustomer", "invoices.create", "saveDraft", "items.create", "error"]);
  assert.ok(!h.kinds().includes("release"));
  assert.equal(h.alerts[0].subject, `Invoice error: ${DEAL.deal_id}`);
  assert.doesNotMatch(JSON.stringify(r), /sk_test|boom/);
});

test("invoice creation failure releases the lock (no orphan) and alerts", async () => {
  const h = harness({ stripeFail: { invoice: true } });
  const r = await h.run();
  assert.equal(r.ok, false);
  assert.ok(h.kinds().includes("release"));
  assert.ok(!h.kinds().includes("saveDraft"));
  assert.equal(h.alerts.length, 1);
});

test("lock not taken means in progress, no Stripe call", async () => {
  const h = harness({ lock: false });
  const r = await h.run();
  assert.deepEqual(r, { ok: false, error: "Invoice generation already in progress." });
  assert.deepEqual(h.kinds(), ["lock"]);
});

test("deal that already has an invoice returns already_drafted without Stripe", async () => {
  const h = harness({ deal: { ...DEAL, status: "invoice_drafted", stripe_invoice_id: "in_old" } });
  const r = await h.run();
  assert.equal(r.ok, true);
  assert.equal(r.already_drafted, true);
  assert.deepEqual(h.kinds(), []);
});

// ---- final-review fixes ----

test("I1: a stale 'invoicing' deal that already has a draft is marked as an error and alerted, not reported as drafted", async () => {
  const stale = { ...DEAL, status: "invoicing", stripe_invoice_id: "in_1", invoicing_started_at: new Date(Date.now() - 10 * 60 * 1000).toISOString() };
  const h = harness({ deal: stale });
  const r = await h.run();
  assert.equal(r.ok, false);
  assert.ok(!r.already_drafted);
  assert.deepEqual(h.kinds(), ["staleError"]);
  assert.match(h.alerts[0].subject, /Invoice error: deal-ab12cd34/);
  assert.match(h.alerts[0].text, /in_1/);
});

test("I1: a fresh 'invoicing' deal with a draft is in progress, not already drafted", async () => {
  const fresh = { ...DEAL, status: "invoicing", stripe_invoice_id: "in_1", invoicing_started_at: new Date().toISOString() };
  const h = harness({ deal: fresh });
  const r = await h.run();
  assert.deepEqual(r, { ok: false, error: "Invoice generation already in progress." });
  assert.equal(h.alerts.length, 0);
});

test("I2: the new Stripe customer id is saved before the invoice is created", async () => {
  const h = harness({ stripeFail: { invoice: true } });
  await h.run();
  assert.deepEqual(h.kinds().slice(0, 3), ["lock", "customers.create", "saveCustomer"]);
});

test("I2: idempotency keys change when the request parameters change", async () => {
  const key = (h, kind) => h.log.find((l) => l[0] === kind)[2].idempotencyKey;
  const a = harness(); await a.run();
  const b = harness(); await b.run({ ...ARGS, billing_email: "ap@testco.com" });
  assert.notEqual(key(a, "customers.create"), key(b, "customers.create"));
  const c = harness(); await c.run({ ...ARGS, company_name: "Test Company" });
  assert.notEqual(key(a, "invoices.create"), key(c, "invoices.create"));
  const d = harness(); await d.run();
  assert.equal(key(a, "invoices.create"), key(d, "invoices.create"), "same request, same key");
});

test("I2: a connection error on invoice create marks an error instead of releasing (draft may exist)", async () => {
  const h = harness({ stripeFail: { invoice: "connection" } });
  const r = await h.run();
  assert.equal(r.ok, false);
  assert.ok(h.kinds().includes("error"));
  assert.ok(!h.kinds().includes("release"));
  assert.match(h.alerts[0].text, /check Stripe/i);
});

test("M4: an agreed higher deposit and shorter Net reach the draft", async () => {
  const h = harness();
  const r = await h.run({ ...ARGS, deposit_pct: 30, net_days: 5 });
  assert.equal(r.ok, true);
  assert.equal(h.log.find((l) => l[0] === "invoices.create")[1].days_until_due, 5);
  assert.equal(h.log.find((l) => l[0] === "items.create")[1].amount, 5940 * 100);
});

test("T10: without a spoken billing email the draft uses the prospect email on file", async () => {
  const h = harness();
  const { billing_email, ...noEmail } = ARGS;
  const r = await h.run(noEmail);
  assert.equal(r.ok, true);
  assert.equal(h.log.find((l) => l[0] === "customers.create")[1].email, "pat@example.com");
  assert.equal(h.log.find((l) => l[0] === "finish")[2].agreedTerms.billing_email, "pat@example.com");
  assert.doesNotMatch(h.alerts[0].text, /differs/);
});

test("T10: no billing email anywhere is refused", async () => {
  const h = harness({ deal: { ...DEAL, prospect_email: null } });
  const { billing_email, ...noEmail } = ARGS;
  const r = await h.run(noEmail);
  assert.equal(r.ok, false);
  assert.deepEqual(h.kinds(), []);
});


// ---- outside review: unfilled Tavus placeholders ----

test("an unfilled {billing_email} placeholder falls back to the prospect email", async () => {
  const h = harness();
  const r = await h.run({ ...ARGS, billing_email: "{billing_email}" });
  assert.equal(r.ok, true);
  assert.equal(h.log.find((l) => l[0] === "customers.create")[1].email, "pat@example.com");
});

test("a billing email without @ falls back to the prospect email", async () => {
  const h = harness();
  await h.run({ ...ARGS, billing_email: "pat at example dot com" });
  assert.equal(h.log.find((l) => l[0] === "customers.create")[1].email, "pat@example.com");
});

test("an unfilled {company_name} placeholder is refused like a missing company", async () => {
  const h = harness();
  const r = await h.run({ ...ARGS, company_name: "{company_name}" });
  assert.equal(r.ok, false);
  assert.deepEqual(h.kinds(), []);
});
