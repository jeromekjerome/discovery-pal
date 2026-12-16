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

// ---- Task 10: prospect identified from the calendar booking ----

const CLOSER = "dewald-closer@tavusinvite.com";
const NOW = new Date("2026-12-20T15:05:00Z");
const BOOKING = {
  start: { dateTime: "2026-12-20T15:00:00Z" },
  attendees: [{ email: "owner@example.com", self: true }, { email: CLOSER }, { email: "Pat@Example.com" }],
};

function buildCal({ events = [BOOKING], listFails = false, deal = DEAL } = {}) {
  const calls = { byEmail: [], list: [] };
  const db = {
    getDeal: async (id) => (deal && id === deal.deal_id ? deal : null),
    findOpenDealByEmail: async (e) => { calls.byEmail.push(e); return deal && e === deal.prospect_email ? deal : null; },
    markNegotiating: async () => {},
  };
  const google = { listEventsAround: async (d, w) => { calls.list.push([d.toISOString(), w]); if (listFails) throw new Error("invalid_grant"); return events; } };
  const POST = createToolsHandler({ db, google, now: () => NOW, env: () => ({ ...ENV, CLOSING_PAL_INVITE_EMAIL: CLOSER }), sendInvoice: async () => ({ ok: true }) });
  return { POST, calls };
}

test("T10: empty lookup finds the deal from the closing booking in progress", async () => {
  const { POST, calls } = buildCal();
  const body = await (await call(POST, "lookup-deal", { query: "" })).json();
  assert.equal(body.found, true);
  assert.equal(body.deal_id, DEAL.deal_id);
  assert.equal(body.source, "calendar");
  assert.deepEqual(calls.list, [[NOW.toISOString(), 30]]);
  assert.deepEqual(calls.byEmail, ["pat@example.com"]);
});

test("T10: the calendar wins over a misheard spoken email", async () => {
  const { POST } = buildCal();
  const body = await (await call(POST, "lookup-deal", { query: "pat@exampel.com" })).json();
  assert.equal(body.found, true);
  assert.equal(body.source, "calendar");
});

test("T10: with no booking in progress, an exact spoken email still works", async () => {
  const { POST } = buildCal({ events: [] });
  const body = await (await call(POST, "lookup-deal", { query: "pat@example.com" })).json();
  assert.equal(body.found, true);
  assert.equal(body.source, "email");
});

test("T10: booking in progress whose guests have no open deal, and no query, finds nothing", async () => {
  const { POST } = buildCal({ deal: { ...DEAL, prospect_email: "someone-else@example.com" } });
  assert.equal((await (await call(POST, "lookup-deal", { query: "" })).json()).found, false);
});

test("T10: a calendar read failure falls back to the spoken email", async () => {
  const { POST } = buildCal({ listFails: true });
  const orig = console.error; console.error = () => {};
  try {
    const body = await (await call(POST, "lookup-deal", { query: "pat@example.com" })).json();
    assert.equal(body.found, true);
    assert.equal(body.source, "email");
  } finally { console.error = orig; }
});

test("T10: an exact deal id is used first, without reading the calendar", async () => {
  const { POST, calls } = buildCal();
  const body = await (await call(POST, "lookup-deal", { query: DEAL.deal_id })).json();
  assert.equal(body.source, "deal_id");
  assert.deepEqual(calls.list, []);
});

test("context: lookup returns the proposal brief from the deal's discovery session", async () => {
  const { RICH_SESSION } = await import("./fixtures/proposal-session.js");
  const db = {
    getDeal: async () => ({ ...DEAL, discovery_conversation_id: "c1" }),
    markNegotiating: async () => {},
    getSession: async (id) => (id === "c1" ? RICH_SESSION : null),
  };
  const POST = createToolsHandler({ db, env: () => ENV, google: null, sendInvoice: async () => ({}) });
  const body = await (await call(POST, "lookup-deal", { query: DEAL.deal_id })).json();
  assert.match(body.brief, /payback 4\.2 months/i);
  assert.match(body.brief, /Intake agent build/);
});

// ---- prospect research ----

const DISC = "disc@tavusinvite.com";
const R_BRIEF = { company: { name: "Acme", what_they_do: "Freight brokerage", industry: "Logistics", size: "40", confidence: "medium" }, person: { likely_role: "Ops", confidence: "low" }, likely_compliance: [], probing_questions: ["How do invoices arrive?"], sources: [] };
const DISC_EVENT = {
  id: "ev-disc", start: { dateTime: "2026-12-20T15:00:00Z" },
  description: "Event Name\nAI Workflow Discovery\n\nCompany: Acme\n\nWhat would you most like to automate?\nInvoice intake\n\nCancel: https://calendly.com/cancellations/x",
  attendees: [{ email: "owner@example.com", self: true }, { email: DISC }, { email: "pat@acme.com" }],
};

function buildResearch({ events = [DISC_EVENT], byId = { "ev-disc": { status: "done", brief: R_BRIEF } }, byEmail = null } = {}) {
  const research = {
    getResearch: async (id) => byId[id] || null,
    findFreshBriefByEmail: async (e) => (byEmail && byEmail.email === e ? { brief: byEmail.brief } : null),
  };
  const POST = createToolsHandler({
    db: { getDeal: async () => null, findOpenDealByEmail: async () => null, markNegotiating: async () => {} },
    research, google: { listEventsAround: async () => events }, now: () => new Date("2026-12-20T15:02:00Z"),
    env: () => ({ ...ENV, DISCOVERY_PAL_INVITE_EMAIL: DISC }), sendInvoice: async () => ({}),
  });
  return POST;
}

test("lookup-prospect needs the bearer secret", async () => {
  assert.equal((await call(buildResearch(), "lookup-prospect", {}, null)).status, 401);
});

test("lookup-prospect returns the brief for the discovery booking in progress, with the prospect's own answers", async () => {
  const body = await (await call(buildResearch(), "lookup-prospect", {})).json();
  assert.equal(body.found, true);
  assert.match(body.brief, /The prospect told us when booking:/);
  assert.match(body.brief, /Wants to automate: Invoice intake/);
  assert.match(body.brief, /Background research \(unverified\)/);
  assert.match(body.brief, /Freight brokerage/);
});

test("lookup-prospect falls back to a fresh brief under the guest's email", async () => {
  const POST = buildResearch({ byId: {}, byEmail: { email: "pat@acme.com", brief: R_BRIEF } });
  assert.match((await (await call(POST, "lookup-prospect", {})).json()).brief, /Freight brokerage/);
});

test("lookup-prospect with no booking in progress says to run discovery as usual", async () => {
  const body = await (await call(buildResearch({ events: [] }), "lookup-prospect", {})).json();
  assert.equal(body.found, false);
  assert.equal(body.brief, "No background available; run discovery as usual.");
});

test("lookup-prospect with a booking but no research still passes the prospect's own answers", async () => {
  const body = await (await call(buildResearch({ byId: {} }), "lookup-prospect", {})).json();
  assert.equal(body.found, true);
  assert.match(body.brief, /Invoice intake/);
  assert.doesNotMatch(body.brief, /unverified/);
});

test("closer lookup adds Call 1 answers and the prospect research after the proposal brief", async () => {
  const session = { proposal_json: { title: "Invoice automation" }, roi_metrics: null, objectives: { "04_scope_and_handoff": { variables: { decision_maker: "CFO", budget_band: "$15-25k" } } } };
  const POST = createToolsHandler({
    db: { getDeal: async () => ({ ...DEAL, discovery_conversation_id: "c1" }), markNegotiating: async () => {}, getSession: async () => session },
    research: { findFreshBriefByEmail: async (e) => (e === "pat@example.com" ? { brief: R_BRIEF } : null), getResearch: async () => null },
    google: null, env: () => ENV, sendInvoice: async () => ({}),
  });
  const body = await (await call(POST, "lookup-deal", { query: DEAL.deal_id })).json();
  assert.match(body.brief, /Invoice automation/);
  assert.match(body.brief, /The prospect told us on Call 1:[\s\S]*Decision-maker: CFO/);
  assert.match(body.brief, /Background research \(unverified\)[\s\S]*Freight brokerage/);
  assert.ok(body.brief.indexOf("Invoice automation") < body.brief.indexOf("Call 1"));
});

test("closer lookup without Call 1 answers or research is unchanged", async () => {
  const POST = createToolsHandler({
    db: { getDeal: async () => ({ ...DEAL, discovery_conversation_id: "c1" }), markNegotiating: async () => {}, getSession: async () => ({ proposal_json: { title: "Invoice automation" } }) },
    research: { findFreshBriefByEmail: async () => null, getResearch: async () => null },
    google: null, env: () => ENV, sendInvoice: async () => ({}),
  });
  const body = await (await call(POST, "lookup-deal", { query: DEAL.deal_id })).json();
  assert.doesNotMatch(body.brief, /Call 1|unverified/);
});

test("lookup-prospect picks the booking in progress over a sooner-starting next one", async () => {
  const at = (iso) => ({ dateTime: iso });
  const current = { ...DISC_EVENT, id: "ev-now", start: at("2026-12-20T15:00:00Z"), end: at("2026-12-20T15:30:00Z"),
    description: DISC_EVENT.description.replace("Invoice intake", "Current prospect goal") };
  const next = { ...DISC_EVENT, id: "ev-next", start: at("2026-12-20T15:30:00Z"), end: at("2026-12-20T16:00:00Z"),
    description: DISC_EVENT.description.replace("Invoice intake", "Next prospect goal") };
  const POST = createToolsHandler({
    db: { getDeal: async () => null, findOpenDealByEmail: async () => null, markNegotiating: async () => {} },
    research: { getResearch: async () => null, findFreshBriefByEmail: async () => null },
    google: { listEventsAround: async () => [next, current] }, now: () => new Date("2026-12-20T15:16:00Z"),
    env: () => ({ ...ENV, DISCOVERY_PAL_INVITE_EMAIL: DISC }), sendInvoice: async () => ({}),
  });
  const body = await (await call(POST, "lookup-prospect", {})).json();
  assert.match(body.brief, /Current prospect goal/);
  assert.doesNotMatch(body.brief, /Next prospect goal/);
});

// Live call, 2026-12-15: "C-O-M-M-O-N-G-R-O-U-N-D. B-I-O dot C-O-M" reached the tool with an extra dot.
function buildSpoken(emails) {
  const keys = [];
  const deals = emails.map((prospect_email, i) => ({ ...DEAL, deal_id: `deal-0000000${i}`, prospect_email }));
  const POST = createToolsHandler({
    env: () => ENV, google: null,
    db: {
      getDeal: async () => null, markNegotiating: async () => {},
      findOpenDealByEmail: async (e) => deals.find((d) => d.prospect_email === e) || null,
      findOpenDealsByEmailKey: async (k) => { keys.push(k); return deals.filter((d) => d.prospect_email.replace(/[^a-z0-9@]/g, "") === k); },
    },
  });
  const ask = async (query) => (await call(POST, "lookup-deal", { query })).json();
  return { ask, keys };
}

test("a spoken email with a stray or missing dot, hyphen or space still finds its deal", async () => {
  for (const q of ["pat.lee@acme.freight.com", "patlee@acmefreight.com", "pat.lee @ acme-freight.com"]) {
    const body = await buildSpoken(["pat.lee@acmefreight.com"]).ask(q);
    assert.equal(body.found, true, q);
    assert.equal(body.source, "spoken_email");
  }
});

test("a spoken email with wrong or missing letters finds nothing", async () => {
  for (const q of ["pat.lee@acme", "pat.lea@acmefreight.com", "@", "pat.lee@"]) {
    assert.equal((await buildSpoken(["pat.lee@acmefreight.com"]).ask(q)).found, false, q);
  }
});

test("a spoken email that could be two different prospects finds nothing", async () => {
  assert.equal((await buildSpoken(["patlee@acmefreight.com", "pat-lee@acmefreight.com"]).ask("pat.lee@acmefreight.com")).found, false);
});

test("an exact email never uses the spoken-email match", async () => {
  const { ask, keys } = buildSpoken(["pat.lee@acmefreight.com", "patlee@acmefreight.com"]);
  const body = await ask("pat.lee@acmefreight.com");
  assert.equal(body.source, "email");
  assert.equal(body.deal_id, "deal-00000000");
  assert.deepEqual(keys, []);
});
