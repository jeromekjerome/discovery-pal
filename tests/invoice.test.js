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
  };
  const forbidden = () => { throw new Error("must not send or finalize"); };
  const stripe = {
    customers: {
      create: async (p, o) => { log.push(["customers.create", p, o]); return { id: "cus_1" }; },
      list: async () => { throw new Error("customers.list must not be used"); },
    },
    invoices: {
      create: async (p, o) => { log.push(["invoices.create", p, o]); if (stripeFail.invoice) throw new Error("stripe down"); return { id: "in_1", hosted_invoice_url: null, livemode: false }; },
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

test("refuses without explicit confirmation, billing email and company; no Stripe call", async () => {
  for (const missing of ["prospect_confirmed", "billing_email", "company_name"]) {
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
  assert.deepEqual(h.kinds(), ["lock", "customers.create", "invoices.create", "saveDraft", "items.create", "finish"]);
  const [, inv, invOpts] = h.log.find((l) => l[0] === "invoices.create");
  assert.equal(inv.auto_advance, false);
  assert.equal(inv.collection_method, "send_invoice");
  assert.equal(inv.days_until_due, 7);
  assert.equal(inv.customer, "cus_1");
  assert.equal(inv.metadata.deal_id, DEAL.deal_id);
  assert.equal(invOpts.idempotencyKey, `deal-inv-${DEAL.deal_id}-19800`);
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
  for (const [, , v] of h.log) assert.ok(!v || !("prospect_email" in v));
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
  assert.deepEqual(h.kinds(), ["lock", "customers.create", "invoices.create", "saveDraft", "items.create", "error"]);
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
  const h = harness({ deal: { ...DEAL, stripe_invoice_id: "in_old" } });
  const r = await h.run();
  assert.equal(r.ok, true);
  assert.equal(r.already_drafted, true);
  assert.deepEqual(h.kinds(), []);
});
