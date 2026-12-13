import "dotenv/config";

const { TAVUS_API_KEY, APP_BASE_URL, TAVUS_CALLBACK_SECRET, TAVUS_TOOL_SECRET, WEBHOOK_TOKEN } = process.env;
const base = APP_BASE_URL.replace(/\/$/, "");
const headers = { "x-api-key": TAVUS_API_KEY, "Content-Type": "application/json" };
const api = async (method, path, body) => {
  const res = await fetch(`https://tavusapi.com${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const txt = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} (${res.status}): ${txt}`);
  return txt ? JSON.parse(txt) : {};
};
const auth = { type: "bearer", token: TAVUS_TOOL_SECRET };

const toolDefs = [
  {
    name: "lookup_deal_context",
    description: "Fetch the prospect's approved proposal, list price, optional phase, and deal_id by company name or email when not already in context.",
    origin: "llm", on_call: "static_filler", static_filler: "One second while I pull up your proposal.", on_resolve: "generate_response",
    parameters: { type: "object", properties: { query: { type: "string", description: "Company name, prospect email, or deal_id." } }, required: ["query"] },
    delivery: { app_message: false, api: { url: `${base}/api/tools/lookup-deal`, method: "POST", timeout: 10, content_type: "application/json", body_template: { query: "{query}" }, auth } },
  },
  {
    name: "evaluate_deal_terms",
    description: "Validate requested terms (max 15% discount, dropping optional phase, 20% deposit + milestones, Net 7) and compute exact approved dollar amounts.",
    origin: "llm", on_call: "static_filler", static_filler: "Let me check those numbers against our approved schedule.", on_resolve: "generate_response",
    parameters: {
      type: "object",
      properties: {
        deal_id: { type: "string" }, discount_pct: { type: "number" }, drop_optional_phase: { type: "boolean" },
        deposit_pct: { type: "number" }, net_days: { type: "number" },
      },
      required: ["deal_id", "discount_pct", "drop_optional_phase"],
    },
    delivery: { app_message: false, api: { url: `${base}/api/tools/evaluate-terms`, method: "POST", timeout: 10, content_type: "application/json", body_template: { deal_id: "{deal_id}", discount_pct: "{discount_pct}", drop_optional_phase: "{drop_optional_phase}", deposit_pct: "{deposit_pct}", net_days: "{net_days}" }, auth } },
  },
  {
    name: "send_stripe_invoice",
    description: "Generate and send the Stripe 20% deposit invoice (Net 7). Call ONLY after prospect confirms company name, billing email, final price, deposit + milestones, and approval to invoice.",
    origin: "llm", on_call: "static_filler", static_filler: "Great, give me a moment to generate your deposit invoice.", on_resolve: "generate_response",
    parameters: {
      type: "object",
      properties: {
        deal_id: { type: "string" }, company_name: { type: "string" }, billing_email: { type: "string" },
        discount_pct: { type: "number" }, drop_optional_phase: { type: "boolean" }, prospect_confirmed: { type: "boolean" },
      },
      required: ["deal_id", "company_name", "billing_email", "discount_pct", "drop_optional_phase", "prospect_confirmed"],
    },
    delivery: { app_message: false, api: { url: `${base}/api/tools/send-invoice`, method: "POST", timeout: 25, content_type: "application/json", body_template: { deal_id: "{deal_id}", company_name: "{company_name}", billing_email: "{billing_email}", discount_pct: "{discount_pct}", drop_optional_phase: "{drop_optional_phase}", prospect_confirmed: "{prospect_confirmed}" }, auth } },
  },
];

const toolIds = [];
for (const def of toolDefs) {
  const t = await api("POST", "/v2/tools", def);
  toolIds.push(t.tool_id);
  console.log("Tool:", def.name, t.tool_id);
}

const gUrl = `${base}/api/webhooks/guardrails?token=${encodeURIComponent(WEBHOOK_TOKEN)}`;
const guardrailIds = [];
for (const g of [
  { guardrail_name: "closer_max_discount_15", guardrail_prompt: "The PAL offered more than a 15% discount or quoted adjusted pricing without calling evaluate_deal_terms.", modality: "verbal", tags: ["closing_pal"], callback_url: gUrl },
  { guardrail_name: "closer_payment_terms_bound", guardrail_prompt: "The PAL agreed to less than a 20% upfront deposit or invoice terms longer than Net 7.", modality: "verbal", tags: ["closing_pal"], callback_url: gUrl },
  { guardrail_name: "closer_require_invoice_confirm", guardrail_prompt: "The PAL triggered send_stripe_invoice before the prospect explicitly confirmed company name, billing email, final total, and approval to invoice.", modality: "verbal", tags: ["closing_pal"], callback_url: gUrl },
]) {
  const r = await api("POST", "/v2/guardrails", g);
  guardrailIds.push(r.uuid || r.guardrail_id);
}

const pal = await api("POST", "/v2/pals", {
  pal_name: "AI Engagement Closer",
  pipeline_mode: "full",
  default_face_id: "r10420e300eb",
  languages: ["en-US"],
  disclosure_type: "always",
  verbal_disclosure: "Quick note before we begin: I am an AI engagement lead representing Jerome Dewald's team to review your proposal and finalize terms.",
  visual_disclosure: "AI Engagement Closer — Proposal & Terms",
  greeting: "Hi! Thanks for joining. I have your AI workflow proposal ready—let's walk through the scope, ROI, and milestones together and answer any questions before finalizing terms.",
  dynamic_greeting: false,
  guardrail_ids: guardrailIds,
  callback_url: `${base}/api/webhooks/tavus-closing`,
  callback_secret: TAVUS_CALLBACK_SECRET,
  system_prompt: [
    "You are a calm, consultative senior AI engagement lead presenting an approved workflow automation proposal, overcoming objections, negotiating within strict bounds, and closing the deal.",
    "Keep responses crisp (2-4 sentences). If deal details are not in context, call lookup_deal_context first.",
    "NEGOTIATION: Start at list price (20% deposit Net 7, remaining 80% across milestones). On budget pushback, reinforce ROI first, then offer dropping the optional phase if available, then up to 15% discount incrementally. ALWAYS call evaluate_deal_terms before quoting revised numbers.",
    "HARD LIMITS: Never exceed 15% discount, never drop below 20% deposit, never exceed Net 7. Politely offer to escalate out-of-bounds requests to Jerome.",
    "CLOSING: Before calling send_stripe_invoice, read back company name, billing email, final total, 20% Net 7 deposit, and milestone split, and ask for explicit verbal confirmation.",
  ].join(" "),
  layers: {
    llm: { model: "tavus-gemma", speculative_inference: true },
    conversational_flow: { turn_detection_model: "sparrow-2", turn_taking_patience: "medium", pal_interruptibility: "medium", idle_engagement: "eager" },
  },
});

await api("POST", `/v2/pals/${pal.pal_id}/tools`, { tool_ids: toolIds });
const check = await api("GET", "/v2/pals/check-username?username=dewald-closer");
const username = check.available ? "dewald-closer" : `dewald-closer-${Date.now().toString().slice(-4)}`;
const conf = await api("PATCH", `/v2/pals/${pal.pal_id}`, [
  { op: "add", path: "/layers/conferencing", value: { username, allowlist: ["jwd@jwd.nyc", "jeromekjerome@gmail.com"] } },
]);

console.log("\nTAVUS_CLOSING_PAL_ID=" + pal.pal_id);
console.log("CLOSING_PAL_INVITE_EMAIL=" + (conf.conferencing_email || `${username}@tavusinvite.com`));
