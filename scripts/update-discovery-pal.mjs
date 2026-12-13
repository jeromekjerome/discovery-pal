// Gives the live discovery PAL (TAVUS_PAL_ID) the prospect-research hookup, in place:
// the lookup_prospect_brief tool, one prompt line and the shorter greeting. Never recreates it,
// so its invite address stays the same. Shows the plan; changes Tavus only with --apply.
//   node --env-file=.env scripts/update-discovery-pal.mjs [--apply]
import { planDiscoveryPalUpdate } from "../lib/discovery-pal-config.js";

const apply = process.argv.includes("--apply");
const env = process.env;
for (const k of ["TAVUS_API_KEY", "TAVUS_PAL_ID", "APP_BASE_URL", "TAVUS_TOOL_SECRET"]) {
  if (!String(env[k] || "").trim()) { console.error(`Missing ${k}`); process.exit(1); }
}
if (env.TAVUS_TOOL_SECRET.length < 32) { console.error("TAVUS_TOOL_SECRET must be at least 32 characters"); process.exit(1); }

const headers = { "x-api-key": env.TAVUS_API_KEY, "Content-Type": "application/json" };
async function api(method, path, body) {
  const res = await fetch(`https://tavusapi.com${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const txt = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} (${res.status}): ${txt.slice(0, 300)}`);
  return txt ? JSON.parse(txt) : {};
}

const palId = env.TAVUS_PAL_ID;
const pal = await api("GET", `/v2/pals/${palId}`);
const tools = (await api("GET", "/v2/tools?limit=100")).data || [];
const ops = planDiscoveryPalUpdate(pal, tools, env);
console.log(`PAL ${palId} (${pal.pal_name}): ${ops.length ? ops.map((o) => o.kind).join(", ") : "already up to date"}`);
if (!ops.length || !apply) {
  if (ops.length) console.log("Dry run. Re-run with --apply to make these changes.");
  process.exit(0);
}

let toolId = ops.find((o) => o.kind === "attach_tool")?.tool_id || null;
for (const op of ops) {
  if (op.kind === "create_tool") {
    toolId = (await api("POST", "/v2/tools", op.tool)).tool_id;
    console.log("Created tool lookup_prospect_brief:", toolId);
  }
}
if (ops.some((o) => o.kind === "attach_tool")) {
  await api("POST", `/v2/pals/${palId}/tools`, { tool_ids: [toolId] });
  console.log("Attached tool", toolId);
}
const patch = [];
const greeting = ops.find((o) => o.kind === "set_greeting");
if (greeting) patch.push({ op: "replace", path: "/greeting", value: greeting.value });
const prompt = ops.find((o) => o.kind === "append_prompt_line");
if (prompt) patch.push({ op: "replace", path: "/system_prompt", value: prompt.value });
if (patch.length) {
  await api("PATCH", `/v2/pals/${palId}`, patch);
  console.log("Updated:", patch.map((p) => p.path).join(", "));
}
const after = await api("GET", `/v2/pals/${palId}`);
const left = planDiscoveryPalUpdate(after, (await api("GET", "/v2/tools?limit=100")).data || [], env);
console.log(left.length ? `Still to do: ${left.map((o) => o.kind).join(", ")}` : "Discovery PAL is up to date.");
