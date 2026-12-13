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

// ---- updating the live PAL in place ----
import { planDiscoveryPalUpdate } from "../lib/discovery-pal-config.js";

const LIVE = { pal_id: "pe92", greeting: "Hi! Thanks for hopping on. What's slowing you down?", system_prompt: "You are a senior AI solutions architect.", tool_ids: [] };
const kinds = (ops) => ops.map((o) => o.kind);

test("a PAL without the research hookup gets all four changes", () => {
  const ops = planDiscoveryPalUpdate(LIVE, [], ENV);
  assert.deepEqual(kinds(ops), ["create_tool", "attach_tool", "set_greeting", "append_prompt_line"]);
  assert.equal(ops.find((o) => o.kind === "create_tool").tool.name, "lookup_prospect_brief");
  assert.equal(ops.find((o) => o.kind === "set_greeting").value, DISCOVERY_GREETING);
  assert.equal(ops.find((o) => o.kind === "append_prompt_line").value, `${LIVE.system_prompt} ${DISCOVERY_PROMPT_LINE}`);
});

test("an already-updated PAL needs nothing", () => {
  const done = { ...LIVE, greeting: DISCOVERY_GREETING, system_prompt: `${LIVE.system_prompt} ${DISCOVERY_PROMPT_LINE}`, tool_ids: ["t1"] };
  assert.deepEqual(planDiscoveryPalUpdate(done, [{ tool_id: "t1", name: "lookup_prospect_brief" }], ENV), []);
});

test("an existing but unattached tool is only attached", () => {
  const ops = planDiscoveryPalUpdate({ ...LIVE, greeting: DISCOVERY_GREETING, system_prompt: `x ${DISCOVERY_PROMPT_LINE}` }, [{ tool_id: "t1", name: "lookup_prospect_brief" }], ENV);
  assert.deepEqual(ops, [{ kind: "attach_tool", tool_id: "t1" }]);
});

test("only the four known kinds are ever planned: nothing is deleted or replaced wholesale", () => {
  const allowed = new Set(["create_tool", "attach_tool", "set_greeting", "append_prompt_line"]);
  for (const pal of [LIVE, { ...LIVE, tool_ids: ["other"] }, { ...LIVE, system_prompt: "" }]) {
    for (const op of planDiscoveryPalUpdate(pal, [{ tool_id: "other", name: "something_else" }], ENV)) assert.ok(allowed.has(op.kind));
  }
});
