import { test } from "node:test";
import assert from "node:assert/strict";
import { buildClosingPalConfig, checkProvisionEnv } from "../lib/closing-pal-config.js";

const ENV = {
  TAVUS_API_KEY: "k", APP_BASE_URL: "https://app.example/", TAVUS_CALLBACK_SECRET: "cb",
  WEBHOOK_TOKEN: "wt", TAVUS_TOOL_SECRET: "s".repeat(48),
};

test("checkProvisionEnv passes a complete env", () => {
  assert.deepEqual(checkProvisionEnv(ENV), []);
});

test("checkProvisionEnv reports each missing value and a short tool secret", () => {
  for (const k of ["TAVUS_API_KEY", "APP_BASE_URL", "TAVUS_CALLBACK_SECRET", "WEBHOOK_TOKEN"]) {
    assert.ok(checkProvisionEnv({ ...ENV, [k]: "" }).some((p) => p.includes(k)), k);
  }
  assert.ok(checkProvisionEnv({ ...ENV, TAVUS_TOOL_SECRET: "x".repeat(21) }).some((p) => p.includes("TAVUS_TOOL_SECRET")));
});

test("checkProvisionEnv refuses to re-provision over an existing closing PAL", () => {
  assert.ok(checkProvisionEnv({ ...ENV, TAVUS_CLOSING_PAL_ID: "p1" }).includes("TAVUS_CLOSING_PAL_ID already set; delete it to re-provision"));
});

test("tool URLs hit the router without a double slash and carry the tool secret", () => {
  const { tools } = buildClosingPalConfig(ENV);
  assert.deepEqual(tools.map((t) => t.delivery.api.url), [
    "https://app.example/api/tools/lookup-deal",
    "https://app.example/api/tools/evaluate-terms",
    "https://app.example/api/tools/prepare-deposit-invoice",
  ]);
  for (const t of tools) assert.equal(t.delivery.api.auth.token, ENV.TAVUS_TOOL_SECRET);
});

test("the invoice tool is a draft for the team, named prepare_deposit_invoice", () => {
  const { tools } = buildClosingPalConfig(ENV);
  const inv = tools.find((t) => t.name === "prepare_deposit_invoice");
  assert.ok(inv);
  assert.match(inv.description, /draft/i);
  assert.match(inv.description, /team/i);
  assert.ok(!tools.some((t) => t.name === "send_stripe_invoice"));
});

test("no prompt, description or guardrail hard-codes deal limits", () => {
  const cfg = buildClosingPalConfig(ENV);
  const text = JSON.stringify([cfg.tools.map((t) => t.description), cfg.guardrails.map((g) => g.guardrail_prompt), cfg.pal.system_prompt, cfg.pal.greeting]);
  for (const lit of ["15%", "20%", "Net 7"]) assert.ok(!text.includes(lit), lit);
});

test("guardrails and PAL callbacks point at this app", () => {
  const cfg = buildClosingPalConfig(ENV);
  for (const g of cfg.guardrails) assert.ok(g.callback_url.startsWith("https://app.example/api/webhooks/guardrails?token="));
  assert.equal(cfg.pal.callback_url, "https://app.example/api/webhooks/tavus-closing");
  assert.equal(cfg.pal.callback_secret, "cb");
});

test("M4: prepare_deposit_invoice carries the agreed deposit and Net days", () => {
  const inv = buildClosingPalConfig(ENV).tools.find((t) => t.name === "prepare_deposit_invoice");
  assert.ok(inv.parameters.properties.deposit_pct && inv.parameters.properties.net_days);
  assert.equal(inv.delivery.api.body_template.deposit_pct, "{deposit_pct}");
  assert.equal(inv.delivery.api.body_template.net_days, "{net_days}");
});

test("T10: billing email is optional and the PAL reads back the email on file", () => {
  const cfg = buildClosingPalConfig(ENV);
  const inv = cfg.tools.find((t) => t.name === "prepare_deposit_invoice");
  assert.ok(!inv.parameters.required.includes("billing_email"));
  assert.match(cfg.pal.system_prompt, /email on file/i);
  const look = cfg.tools.find((t) => t.name === "lookup_deal_context");
  assert.ok(!look.parameters.required.includes("query"));
});


test("closer guardrails report with scope=closing so they never touch discovery sessions", () => {
  const cfg = buildClosingPalConfig(ENV);
  for (const g of cfg.guardrails) assert.match(g.callback_url, /[?&]scope=closing(&|$)/);
});
