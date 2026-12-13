import { test } from "node:test";
import assert from "node:assert/strict";
import { createToolsHandler } from "../api/tools/[tool].js";

const SECRET = "t".repeat(40);
const ENV = { TAVUS_TOOL_SECRET: SECRET };
const DEAL = {
  deal_id: "deal-ab12cd34", company_name: "Test Co", prospect_name: "Pat", prospect_email: "pat@example.com",
  proposal_summary: "Invoice automation", list_price_usd: 18000, optional_phase_name: null, optional_phase_price_usd: 0,
  max_discount_pct: 15, deposit_pct: 20, invoice_net_days: 7, milestone_splits: [{ name: "M1", pct: 40 }, { name: "M2", pct: 40 }],
  status: "ready_to_close", stripe_invoice_id: null, stripe_hosted_invoice_url: null, closing_transcript: [{ x: 1 }],
};

function build({ deal = DEAL } = {}) {
  const calls = { byEmail: [], getDeal: [], negotiating: [], send: [] };
  const db = {
    getDeal: async (id) => { calls.getDeal.push(id); return deal && id === deal.deal_id ? deal : null; },
    findOpenDealByEmail: async (e) => { calls.byEmail.push(e); return deal && e === deal.prospect_email ? deal : null; },
    markNegotiating: async (id) => { calls.negotiating.push(id); },
  };
  const POST = createToolsHandler({
    db, env: () => ENV,
    sendInvoice: async (d, args) => { calls.send.push([d.deal_id, args]); return { ok: true, drafted: true }; },
  });
  return { POST, calls };
}

const call = (POST, tool, args, token = SECRET) =>
  POST(new Request(`http://localhost/api/tools/${tool}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(args),
  }));

test("every tool needs the bearer secret", async () => {
  const { POST } = build();
  for (const t of ["lookup-deal", "evaluate-terms", "send-invoice"]) {
    assert.equal((await call(POST, t, {}, null)).status, 401);
    assert.equal((await call(POST, t, {}, "u".repeat(40))).status, 401);
  }
});

test("unknown tool is 404", async () => {
  const { POST } = build();
  assert.equal((await call(POST, "drop-tables", {})).status, 404);
});

test("lookup by company name finds nothing and does no fuzzy search", async () => {
  const { POST, calls } = build();
  const body = await (await call(POST, "lookup-deal", { query: "Test Co" })).json();
  assert.equal(body.found, false);
  assert.deepEqual(calls.byEmail, []);
  assert.deepEqual(calls.getDeal, []);
});

test("empty lookup finds nothing (no newest-deal fallback)", async () => {
  const { POST } = build();
  assert.equal((await (await call(POST, "lookup-deal", { query: "" })).json()).found, false);
  assert.equal((await (await call(POST, "lookup-deal", {})).json()).found, false);
});

test("lookup by email is exact and lowercased", async () => {
  const { POST, calls } = build();
  const body = await (await call(POST, "lookup-deal", { query: "  PAT@Example.com " })).json();
  assert.deepEqual(calls.byEmail, ["pat@example.com"]);
  assert.equal(body.found, true);
  assert.equal(body.deal_id, DEAL.deal_id);
});

test("lookup by deal id ignores deals that are not open", async () => {
  const { POST, calls } = build({ deal: { ...DEAL, status: "invoice_drafted" } });
  const body = await (await call(POST, "lookup-deal", { query: "deal-ab12cd34" })).json();
  assert.deepEqual(calls.getDeal, ["deal-ab12cd34"]);
  assert.equal(body.found, false);
});

test("lookup response leaks no Stripe fields or transcript", async () => {
  const { POST } = build();
  const text = await (await call(POST, "lookup-deal", { query: "deal-ab12cd34" })).text();
  assert.doesNotMatch(text, /stripe_|closing_transcript/);
  assert.equal(JSON.parse(text).found, true);
});

test("evaluate-terms returns the evaluation and marks an open deal negotiating", async () => {
  const { POST, calls } = build();
  const body = await (await call(POST, "evaluate-terms", { deal_id: DEAL.deal_id, discount_pct: 10, drop_optional_phase: false })).json();
  assert.equal(body.approved, true);
  assert.equal(body.final_total_usd, 16200);
  assert.deepEqual(calls.negotiating, [DEAL.deal_id]);
});

test("evaluate-terms on a closed deal is refused", async () => {
  const { POST, calls } = build({ deal: { ...DEAL, status: "invoice_drafted" } });
  const body = await (await call(POST, "evaluate-terms", { deal_id: DEAL.deal_id, discount_pct: 0 })).json();
  assert.equal(body.approved, false);
  assert.equal(body.error, "Deal is not open");
  assert.deepEqual(calls.negotiating, []);
});

test("send-invoice delegates to the injected sendInvoice with parsed args", async () => {
  const { POST, calls } = build();
  const body = await (await call(POST, "send-invoice", { arguments: JSON.stringify({ deal_id: DEAL.deal_id, prospect_confirmed: true }) })).json();
  assert.deepEqual(body, { ok: true, drafted: true });
  assert.equal(calls.send[0][0], DEAL.deal_id);
  assert.equal(calls.send[0][1].prospect_confirmed, true);
});

test("send-invoice for an unknown deal is 404 and never invoices", async () => {
  const { POST, calls } = build();
  const res = await call(POST, "send-invoice", { deal_id: "deal-ffffffff" });
  assert.equal(res.status, 404);
  assert.equal(calls.send.length, 0);
});

test("prepare-deposit-invoice is an alias of send-invoice", async () => {
  const { POST, calls } = build();
  const body = await (await call(POST, "prepare-deposit-invoice", { deal_id: DEAL.deal_id, prospect_confirmed: true })).json();
  assert.deepEqual(body, { ok: true, drafted: true });
  assert.equal(calls.send.length, 1);
});

test("router takes the tool name from ?tool= when Vercel rewrites the dynamic segment", async () => {
  const { POST } = build();
  const res = await POST(new Request("http://localhost/api/tools/[tool]?tool=lookup-deal", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
    body: JSON.stringify({ query: "deal-ab12cd34" }),
  }));
  assert.equal((await res.json()).found, true);
});
