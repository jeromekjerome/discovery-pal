// Creates the closing PAL, its tools and guardrails in Tavus. Run once:
//   node --env-file=.env scripts/provision-closing-pal.mjs
// Refuses to run when settings are missing or TAVUS_CLOSING_PAL_ID is already set.
import { buildClosingPalConfig, checkProvisionEnv } from "../lib/closing-pal-config.js";

const problems = checkProvisionEnv(process.env);
if (problems.length) {
  console.error("Not provisioning:\n- " + problems.join("\n- "));
  process.exit(1);
}

const headers = { "x-api-key": process.env.TAVUS_API_KEY, "Content-Type": "application/json" };
async function api(method, path, body) {
  const res = await fetch(`https://tavusapi.com${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const txt = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} (${res.status}): ${txt.slice(0, 500)}`);
  return txt ? JSON.parse(txt) : {};
}

const { tools, guardrails, pal } = buildClosingPalConfig(process.env);

const toolIds = [];
for (const def of tools) {
  const t = await api("POST", "/v2/tools", def);
  toolIds.push(t.tool_id);
  console.log("Tool:", def.name, t.tool_id);
}
const guardrailIds = [];
for (const g of guardrails) {
  const r = await api("POST", "/v2/guardrails", g);
  guardrailIds.push(r.uuid || r.guardrail_id);
}

const created = await api("POST", "/v2/pals", { ...pal, guardrail_ids: guardrailIds });
await api("POST", `/v2/pals/${created.pal_id}/tools`, { tool_ids: toolIds });
const check = await api("GET", "/v2/pals/check-username?username=dewald-closer");
const username = check.available ? "dewald-closer" : `dewald-closer-${Date.now().toString().slice(-4)}`;
const conf = await api("PATCH", `/v2/pals/${created.pal_id}`, [
  { op: "add", path: "/layers/conferencing", value: { username, allowlist: ["jwd@jwd.nyc", "jeromekjerome@gmail.com"] } },
]);

console.log("\nTAVUS_CLOSING_PAL_ID=" + created.pal_id);
console.log("CLOSING_PAL_INVITE_EMAIL=" + (conf.conferencing_email || `${username}@tavusinvite.com`));
