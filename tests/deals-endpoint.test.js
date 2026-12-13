import { test } from "node:test";
import assert from "node:assert/strict";
import { createDealsHandler } from "../api/deals.js";

const TOKEN = "owner-tok";
const ENV = { START_SESSION_TOKEN: TOKEN, TAVUS_CLOSING_PAL_ID: "pclose1", APP_BASE_URL: "https://app.example" };
const SESSION = {
  conversation_id: "c1",
  proposal_json: { title: "Invoice automation", executive_summary: "Cut AP time" },
  roi_metrics: { metrics: { estimated_build_cost_usd: 18000 } },
  draft_recipient: "pat@example.com",
};
const OPEN_DEAL = {
  deal_id: "deal-ab12cd34", company_name: "Test Co", prospect_name: "Pat", prospect_email: "pat@example.com",
  proposal_summary: "Invoice automation", list_price_usd: 18000, optional_phase_name: null, optional_phase_price_usd: 0,
  max_discount_pct: 5, deposit_pct: 30, invoice_net_days: 14, milestone_splits: [{ name: "M1", pct: 40 }, { name: "M2", pct: 40 }],
  status: "ready_to_close",
};

function build({ env = ENV, session = SESSION, deal = OPEN_DEAL } = {}) {
  const calls = { insert: [], link: [], tavus: [] };
  const db = {
    getDeal: async (id) => (deal && id === deal.deal_id ? deal : null),
    listDeals: async () => [deal],
    insertDeal: async (f) => { calls.insert.push(f); return { ...f, status: "ready_to_close" }; },
    linkClosingConversation: async (id, conv) => { calls.link.push([id, conv]); },
  };
  const h = createDealsHandler({
    db,
    getSession: async (id) => (session && id === session.conversation_id ? session : null),
    startTavus: async (body) => { calls.tavus.push(body); return { conversation_id: "conv-9", room_url: "https://tavus.daily.co/x" }; },
    env: () => env,
  });
  return { h, calls };
}

const req = (method, { path = "/api/deals", body, token = TOKEN } = {}) =>
  new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { "x-start-token": token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

test("GET and POST need the owner token", async () => {
  const { h } = build();
  assert.equal((await h.GET(req("GET", { token: null }))).status, 403);
  assert.equal((await h.POST(req("POST", { token: "wrong", body: {} }))).status, 403);
  assert.equal((await h.GET(req("GET"))).status, 200);
});

test("with START_SESSION_TOKEN unset every request is refused", async () => {
  const { h } = build({ env: { ...ENV, START_SESSION_TOKEN: "" } });
  assert.equal((await h.GET(req("GET", { token: "anything" }))).status, 403);
  assert.equal((await h.POST(req("POST", { token: "anything", body: {} }))).status, 403);
});

test("creating a deal requires a discovery conversation id", async () => {
  const { h, calls } = build();
  const res = await h.POST(req("POST", { body: { company_name: "Test Co" } }));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "discovery_conversation_id required");
  assert.equal(calls.insert.length, 0);
});

test("creating a deal requires a stored discovery proposal", async () => {
  const { h, calls } = build({ session: { ...SESSION, proposal_json: null } });
  const res = await h.POST(req("POST", { body: { discovery_conversation_id: "c1", company_name: "Test Co" } }));
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, "No discovery proposal for that session");
  assert.equal(calls.insert.length, 0);
});

test("creates a deal from the proposal with body company and session fallbacks", async () => {
  const { h, calls } = build();
  const res = await h.POST(req("POST", { body: { discovery_conversation_id: "c1", company_name: "Test Co" } }));
  assert.equal(res.status, 201);
  const f = calls.insert[0];
  assert.equal(f.company_name, "Test Co");
  assert.equal(f.list_price_usd, 18000);
  assert.equal(f.prospect_email, "pat@example.com");
  assert.equal(f.discovery_conversation_id, "c1");
  assert.match(f.deal_id, /^deal-[0-9a-f]{8}$/);
  assert.match(f.proposal_summary, /Invoice automation/);
});

test("body values win over session values", async () => {
  const { h, calls } = build();
  await h.POST(req("POST", { body: { discovery_conversation_id: "c1", company_name: "X", list_price_usd: 25000, prospect_email: "a@b.co" } }));
  assert.equal(calls.insert[0].list_price_usd, 25000);
  assert.equal(calls.insert[0].prospect_email, "a@b.co");
});

test("no list price anywhere is refused (no 22000 default)", async () => {
  const { h, calls } = build({ session: { ...SESSION, roi_metrics: null } });
  const res = await h.POST(req("POST", { body: { discovery_conversation_id: "c1", company_name: "Test Co" } }));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "list_price_usd required");
  assert.equal(calls.insert.length, 0);
});

test("no company name is refused (no 'Client' default)", async () => {
  const { h, calls } = build();
  const res = await h.POST(req("POST", { body: { discovery_conversation_id: "c1" } }));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "company_name required");
  assert.equal(calls.insert.length, 0);
});

test("start-closing refuses a deal that is not open", async () => {
  const { h, calls } = build({ deal: { ...OPEN_DEAL, status: "invoice_drafted" } });
  const res = await h.POST(req("POST", { path: "/api/deals?action=start-closing", body: { deal_id: OPEN_DEAL.deal_id } }));
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, "Deal is not open");
  assert.equal(calls.tavus.length, 0);
});

test("start-closing starts the closing PAL with the deal's own limits and links the conversation", async () => {
  const { h, calls } = build();
  const res = await h.POST(req("POST", { path: "/api/deals?action=start-closing", body: { deal_id: OPEN_DEAL.deal_id } }));
  assert.equal(res.status, 200);
  const body = calls.tavus[0];
  assert.equal(body.pal_id, "pclose1");
  assert.match(body.conversational_context, /Max 5% discount/);
  assert.match(body.conversational_context, /min 30% deposit/);
  assert.match(body.conversational_context, /Net 14/);
  assert.doesNotMatch(body.conversational_context, /20% Deposit|Net 7/);
  assert.equal(body.callback_url, "https://app.example/api/webhooks/tavus-closing");
  assert.deepEqual(calls.link, [[OPEN_DEAL.deal_id, "conv-9"]]);
  assert.equal((await res.json()).conversation_id, "conv-9");
});

test("start-closing without a provisioned closing PAL is refused before calling Tavus", async () => {
  const { h, calls } = build({ env: { ...ENV, TAVUS_CLOSING_PAL_ID: "" } });
  const res = await h.POST(req("POST", { path: "/api/deals?action=start-closing", body: { deal_id: OPEN_DEAL.deal_id } }));
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "Closing PAL not provisioned");
  assert.equal(calls.tavus.length, 0);
});

test("start-closing for an unknown deal is 404", async () => {
  const { h } = build();
  const res = await h.POST(req("POST", { path: "/api/deals?action=start-closing", body: { deal_id: "deal-ffffffff" } }));
  assert.equal(res.status, 404);
});

test("M1: a multi-address draft recipient falls back to its first address", async () => {
  const { h, calls } = build({ session: { ...SESSION, draft_recipient: "Pat@Example.com, cfo@example.com" } });
  await h.POST(req("POST", { body: { discovery_conversation_id: "c1", company_name: "Test Co" } }));
  assert.equal(calls.insert[0].prospect_email, "pat@example.com");
});

test("context: start-closing gives the closer the proposal brief (phases and ROI)", async () => {
  const { RICH_SESSION } = await import("./fixtures/proposal-session.js");
  const { h, calls } = build({ session: RICH_SESSION, deal: { ...OPEN_DEAL, discovery_conversation_id: "c1" } });
  await h.POST(req("POST", { path: "/api/deals?action=start-closing", body: { deal_id: OPEN_DEAL.deal_id } }));
  assert.match(calls.tavus[0].conversational_context, /Intake agent build \(3 weeks\)/);
  assert.match(calls.tavus[0].conversational_context, /payback 4\.2 months/i);
});

test("start-closing context includes the Call 1 answers and the prospect research", async () => {
  const { RICH_SESSION } = await import("./fixtures/proposal-session.js");
  const session = { ...RICH_SESSION, objectives: { "04_scope_and_handoff": { variables: { decision_maker: "CFO" } } } };
  const calls = { tavus: [] };
  const h = createDealsHandler({
    db: { getDeal: async () => ({ ...OPEN_DEAL, discovery_conversation_id: "c1" }), linkClosingConversation: async () => {} },
    getSession: async () => session,
    findResearchByEmail: async (e) => (e === "pat@example.com" ? { brief: { company: { what_they_do: "Freight brokerage", confidence: "medium" }, person: { confidence: "unknown" } } } : null),
    startTavus: async (b) => { calls.tavus.push(b); return { conversation_id: "conv-9" }; },
    env: () => ENV,
  });
  await h.POST(req("POST", { path: "/api/deals?action=start-closing", body: { deal_id: OPEN_DEAL.deal_id } }));
  assert.match(calls.tavus[0].conversational_context, /Decision-maker: CFO/);
  assert.match(calls.tavus[0].conversational_context, /Freight brokerage/);
});
