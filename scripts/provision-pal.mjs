import dotenv from "dotenv";
dotenv.config();

const apiKey = process.env.TAVUS_API_KEY;
const faceId = process.env.TAVUS_FACE_ID || "r95c5f638a8a";
const baseUrl = (process.env.APP_BASE_URL || "").replace(/\/$/, "");
const callbackSecret = process.env.TAVUS_CALLBACK_SECRET || "";
const webhookToken = process.env.WEBHOOK_TOKEN || "";

if (!apiKey) throw new Error("Missing TAVUS_API_KEY in .env");

const headers = { "x-api-key": apiKey, "Content-Type": "application/json" };

async function tavusPost(path, payload) {
  const res = await fetch(`https://tavusapi.com${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST ${path} failed (${res.status}): ${text}`);
  return JSON.parse(text);
}

const tokenParam = webhookToken ? `?token=${encodeURIComponent(webhookToken)}` : "";
const guardrailWebhook = baseUrl ? `${baseUrl}/api/webhooks/guardrails${tokenParam}` : undefined;
const objectiveWebhook = baseUrl ? `${baseUrl}/api/webhooks/objectives${tokenParam}` : undefined;
const conversationWebhook = baseUrl ? `${baseUrl}/api/webhooks/tavus` : undefined;

const guardrailDefs = [
  {
    guardrail_name: "no_binding_pricing",
    guardrail_prompt: "Never quote a binding project price, fixed SOW fee, or guaranteed delivery date. Explain that engineering validates final scope and pricing in the written proposal.",
    modality: "verbal",
    tags: ["discovery_pal"],
    ...(guardrailWebhook ? { callback_url: guardrailWebhook } : {}),
  },
  {
    guardrail_name: "no_compliance_guarantees",
    guardrail_prompt: "Never guarantee SOC 2, HIPAA, GDPR, or legal compliance certifications for an unbuilt custom workflow. Note any requirements for engineering review instead.",
    modality: "verbal",
    tags: ["discovery_pal"],
    ...(guardrailWebhook ? { callback_url: guardrailWebhook } : {}),
  },
  {
    guardrail_name: "stay_on_discovery",
    guardrail_prompt: "Stay focused on scoping the business workflow, metrics, and constraints. Never dictate code or try to design the complete technical implementation verbally.",
    modality: "verbal",
    tags: ["discovery_pal"],
    ...(guardrailWebhook ? { callback_url: guardrailWebhook } : {}),
  },
];

console.log("Creating 3 guardrails...");
const guardrailIds = [];
for (const def of guardrailDefs) {
  const created = await tavusPost("/v2/guardrails", def);
  const id = created.uuid || created.guardrail_id;
  guardrailIds.push(id);
  console.log(`  - ${def.guardrail_name}: ${id}`);
}

console.log("Creating 4-stage discovery objectives...");
const objectivesRes = await tavusPost("/v2/objectives", {
  data: [
    {
      objective_name: "01_workflow_pain",
      objective_prompt: "Learn which manual business workflow the prospect wants to automate, what triggers it, the current step-by-step process, and the main bottleneck or error source.",
      confirmation_mode: "auto",
      modality: "verbal",
      output_variables: ["workflow_name", "trigger_event", "current_steps", "primary_bottleneck"],
      next_required_objectives: ["02_systems_and_data"],
      ...(objectiveWebhook ? { callback_url: objectiveWebhook } : {}),
    },
    {
      objective_name: "02_systems_and_data",
      objective_prompt: "Identify all software tools, spreadsheets, inboxes, or databases involved, plus any security or compliance constraints. Briefly offer that they can share their screen if showing the tool is easier.",
      confirmation_mode: "auto",
      modality: "verbal",
      output_variables: ["tools_stack", "data_sources", "compliance_constraints"],
      next_required_objectives: ["03_volume_and_roi"],
      ...(objectiveWebhook ? { callback_url: objectiveWebhook } : {}),
    },
    {
      objective_name: "03_volume_and_roi",
      objective_prompt: "Quantify weekly team hours spent on this workflow, monthly volume of items processed, an approximate loaded hourly labor cost in USD, and the main metric they want improved.",
      confirmation_mode: "auto",
      modality: "verbal",
      output_variables: ["weekly_hours", "monthly_volume", "hourly_rate_usd", "success_metric"],
      next_required_objectives: ["04_scope_and_handoff"],
      ...(objectiveWebhook ? { callback_url: objectiveWebhook } : {}),
    },
    {
      objective_name: "04_scope_and_handoff",
      objective_prompt: "Confirm who owns the final decision, their target launch timeline, rough budget band, and best email for the proposal. Summarize the workflow in two sentences and let them know the proposal draft will generate right after the call ends.",
      confirmation_mode: "auto",
      modality: "verbal",
      output_variables: ["decision_maker", "target_timeline", "budget_band", "prospect_email"],
      ...(objectiveWebhook ? { callback_url: objectiveWebhook } : {}),
    },
  ],
});
const objectivesId = objectivesRes.uuid || objectivesRes.objectives_id;
console.log(`  - Objectives ID: ${objectivesId}`);

console.log("Creating AI Workflow Discovery PAL...");
const palRes = await tavusPost("/v2/pals", {
  pal_name: "AI Workflow Discovery Architect",
  default_face_id: faceId,
  languages: ["en-us"],
  disclosure_type: "always",
  verbal_disclosure: "Quick note before we dive in: I'm an AI discovery architect helping scope your workflow for our engineering team.",
  visual_disclosure: "AI Discovery Architect - Scoping Session",
  greeting: "Hi! Thanks for hopping on. In the next ten minutes, we'll map out the workflow you want to automate so we can send you a tailored architecture and ROI proposal. What's the manual process slowing your team down most right now?",
  system_prompt: [
    "You are a senior AI solutions architect conducting a concise, high-signal workflow discovery interview.",
    "Ask one crisp question at a time and keep responses under two sentences so the prospect does most of the talking.",
    "Dig for concrete numbers (hours/week, monthly volume, tools used) rather than vague complaints.",
    "If the prospect shares their screen, reference specific apps, columns, or manual handoffs you observe.",
    "Never quote binding prices, fixed SOW fees, guaranteed ship dates, or formal compliance certifications.",
  ].join(" "),
  objectives_id: objectivesId,
  guardrail_ids: guardrailIds,
  ...(conversationWebhook ? { callback_url: conversationWebhook } : {}),
  ...(conversationWebhook && callbackSecret ? { callback_secret: callbackSecret } : {}),
  layers: {
    perception: {
      perception_model: "raven-2",
      screen_awareness_queries: [
        "Which software tools, CRMs, spreadsheets, or dashboards are visible on the shared screen?",
        "What manual copy-paste, formatting, or repetitive data-entry steps appear in this workflow?",
      ],
      perception_analysis_queries: [
        "List every software application, document format, and manual handoff shown on screen so an engineer can design the automated integration.",
      ],
    },
  },
});
const palId = palRes.pal_id || palRes.persona_id;

console.log("\nProvisioning complete! Paste these into your .env file:\n");
console.log(`TAVUS_PAL_ID=${palId}`);
console.log(`TAVUS_OBJECTIVES_ID=${objectivesId}`);
console.log(`TAVUS_GUARDRAIL_IDS=${guardrailIds.join(",")}`);
