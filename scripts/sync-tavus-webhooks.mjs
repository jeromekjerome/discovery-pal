import "dotenv/config";

const { TAVUS_API_KEY, TAVUS_PAL_ID, TAVUS_OBJECTIVES_ID, TAVUS_GUARDRAIL_IDS, TAVUS_CALLBACK_SECRET, WEBHOOK_TOKEN, APP_BASE_URL } = process.env;
const base = APP_BASE_URL.replace(/\/$/, "");
const headers = { "x-api-key": TAVUS_API_KEY, "Content-Type": "application/json" };

async function req(method, path, body) {
  const res = await fetch(`https://tavusapi.com${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} (${res.status}): ${text}`);
  return text ? JSON.parse(text) : {};
}

await req("PATCH", `/v2/pals/${TAVUS_PAL_ID}`, [
  { op: "add", path: "/callback_url", value: `${base}/api/webhooks/tavus` },
  { op: "add", path: "/callback_secret", value: TAVUS_CALLBACK_SECRET },
]);
console.log("Synced PAL callback_url + callback_secret");

const obj = await req("GET", `/v2/objectives/${TAVUS_OBJECTIVES_ID}`);
const listKey = Array.isArray(obj.data) ? "data" : "objectives";
const stages = obj[listKey] || [];
const objOps = stages.map((_, i) => ({
  op: "add",
  path: `/${listKey}/${i}/callback_url`,
  value: `${base}/api/webhooks/objectives?token=${WEBHOOK_TOKEN}`,
}));
if (objOps.length) await req("PATCH", `/v2/objectives/${TAVUS_OBJECTIVES_ID}`, objOps);
console.log(`Synced ${objOps.length} objective callbacks`);

const gIds = (TAVUS_GUARDRAIL_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
for (const id of gIds) {
  await req("PATCH", `/v2/guardrails/${id}`, [{ op: "add", path: "/callback_url", value: `${base}/api/webhooks/guardrails?token=${WEBHOOK_TOKEN}` }]);
}
console.log(`Synced ${gIds.length} guardrail callbacks`);
