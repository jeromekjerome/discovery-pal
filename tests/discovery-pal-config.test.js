import { test } from "node:test";
import assert from "node:assert/strict";
import { DISCOVERY_GREETING, DISCOVERY_PROMPT_LINE, buildProspectToolDef } from "../lib/discovery-pal-config.js";

const ENV = { APP_BASE_URL: "https://app.example/", TAVUS_TOOL_SECRET: "s".repeat(48) };

test("the greeting is a short hello with no question", () => {
  assert.equal(DISCOVERY_GREETING, "Hi, thanks for hopping on. Give me one second to pull up your details.");
  assert.doesNotMatch(DISCOVERY_GREETING, /\?/);
});

test("the prompt line names the tool, the quiet-use rule and the fallback question", () => {
  assert.match(DISCOVERY_PROMPT_LINE, /lookup_prospect_brief/);
  assert.match(DISCOVERY_PROMPT_LINE, /never state/i);
  assert.match(DISCOVERY_PROMPT_LINE, /What's the manual process slowing your team down most right now\?/);
});

test("the tool calls lookup-prospect with the bearer secret and needs no parameters", () => {
  const t = buildProspectToolDef(ENV);
  assert.equal(t.name, "lookup_prospect_brief");
  assert.equal(t.delivery.api.url, "https://app.example/api/tools/lookup-prospect");
  assert.deepEqual(t.delivery.api.auth, { type: "bearer", token: ENV.TAVUS_TOOL_SECRET });
  assert.deepEqual(t.parameters.required, []);
  assert.equal(t.on_call, "static_filler");
});
