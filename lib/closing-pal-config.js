// Everything the closing PAL is provisioned with, built from env as plain data.
// Deal limits (discount, deposit, Net days) are per deal: prompts point at the tools, never at numbers.

const REQUIRED = ["TAVUS_API_KEY", "APP_BASE_URL", "TAVUS_CALLBACK_SECRET", "WEBHOOK_TOKEN"];
const MIN_TOOL_SECRET = 32;

export function checkProvisionEnv(env) {
  const problems = REQUIRED.filter((k) => !String(env[k] || "").trim()).map((k) => `${k} is not set`);
  if (String(env.TAVUS_TOOL_SECRET || "").length < MIN_TOOL_SECRET) problems.push(`TAVUS_TOOL_SECRET must be at least ${MIN_TOOL_SECRET} characters`);
  if (String(env.TAVUS_CLOSING_PAL_ID || "").trim()) problems.push("TAVUS_CLOSING_PAL_ID already set; delete it to re-provision");
  return problems;
}

export function buildClosingPalConfig(env) {
  const base = String(env.APP_BASE_URL).replace(/\/+$/, "");
  const auth = { type: "bearer", token: env.TAVUS_TOOL_SECRET };
  const api = (path, body_template, timeout = 10) => ({
    app_message: false,
    api: { url: `${base}/api/tools/${path}`, method: "POST", timeout, content_type: "application/json", body_template, auth },
  });
  const filler = (text) => ({ origin: "llm", on_call: "static_filler", static_filler: text, on_resolve: "generate_response" });

  const tools = [
    {
      name: "lookup_deal_context",
      description: "Fetch the prospect's approved proposal, standard offer and this deal's negotiation limits. Call it with no query first: the prospect is identified from the calendar booking. Pass the deal ID if it is in context, or an email only if the first call finds nothing.",
      ...filler("One second while I pull up your proposal."),
      parameters: { type: "object", properties: { query: { type: "string", description: "Optional: deal_id, or the prospect's email if the booking lookup found nothing." } }, required: [] },
      delivery: api("lookup-deal", { query: "{query}" }),
    },
    {
      name: "evaluate_deal_terms",
      description: "Check requested terms (discount, dropping the optional phase, deposit, invoice due days) against this deal's approved limits and compute the exact amounts.",
      ...filler("Let me check those numbers against our approved schedule."),
      parameters: {
        type: "object",
        properties: { deal_id: { type: "string" }, discount_pct: { type: "number" }, drop_optional_phase: { type: "boolean" }, deposit_pct: { type: "number" }, net_days: { type: "number" } },
        required: ["deal_id", "discount_pct", "drop_optional_phase"],
      },
      delivery: api("evaluate-terms", { deal_id: "{deal_id}", discount_pct: "{discount_pct}", drop_optional_phase: "{drop_optional_phase}", deposit_pct: "{deposit_pct}", net_days: "{net_days}" }),
    },
    {
      name: "prepare_deposit_invoice",
      description: "Prepare the deposit invoice as a draft; the team reviews it and sends it to the prospect. Call ONLY after the prospect confirms company name, billing email, final price, deposit and milestones, and agrees to be invoiced.",
      ...filler("Great, give me a moment to prepare your deposit invoice."),
      parameters: {
        type: "object",
        properties: { deal_id: { type: "string" }, company_name: { type: "string" }, billing_email: { type: "string" }, discount_pct: { type: "number" }, drop_optional_phase: { type: "boolean" }, deposit_pct: { type: "number" }, net_days: { type: "number" }, prospect_confirmed: { type: "boolean" } },
        required: ["deal_id", "company_name", "discount_pct", "drop_optional_phase", "prospect_confirmed"],
      },
      delivery: api("prepare-deposit-invoice", { deal_id: "{deal_id}", company_name: "{company_name}", billing_email: "{billing_email}", discount_pct: "{discount_pct}", drop_optional_phase: "{drop_optional_phase}", deposit_pct: "{deposit_pct}", net_days: "{net_days}", prospect_confirmed: "{prospect_confirmed}" }, 25),
    },
  ];

  const gUrl = `${base}/api/webhooks/guardrails?token=${encodeURIComponent(env.WEBHOOK_TOKEN)}&scope=closing`;
  const guardrail = (name, prompt) => ({ guardrail_name: name, guardrail_prompt: prompt, modality: "verbal", tags: ["closing_pal"], callback_url: gUrl });
  const guardrails = [
    guardrail("closer_unapproved_discount", "The PAL offered a discount evaluate_deal_terms had not approved, or quoted adjusted pricing without calling evaluate_deal_terms."),
    guardrail("closer_payment_terms_bound", "The PAL agreed to a deposit or invoice due window that evaluate_deal_terms had not approved."),
    guardrail("closer_require_invoice_confirm", "The PAL called prepare_deposit_invoice before the prospect explicitly confirmed company name, billing email, final total and agreement to be invoiced."),
  ];

  const pal = {
    pal_name: "AI Engagement Closer",
    pipeline_mode: "full",
    default_face_id: "r10420e300eb",
    languages: ["en-US"],
    disclosure_type: "always",
    verbal_disclosure: "Quick note before we begin: I am an AI engagement lead representing Jerome Dewald's team to review your proposal and finalize terms.",
    visual_disclosure: "AI Engagement Closer — Proposal & Terms",
    greeting: "Hi! Thanks for joining. I have your AI workflow proposal ready—let's walk through the scope, ROI, and milestones together and answer any questions before finalizing terms.",
    dynamic_greeting: false,
    callback_url: `${base}/api/webhooks/tavus-closing`,
    callback_secret: env.TAVUS_CALLBACK_SECRET,
    system_prompt: [
      "You are a calm, consultative senior AI engagement lead presenting an approved workflow automation proposal, overcoming objections, negotiating within strict bounds, and closing the deal.",
      "Keep responses crisp (2-4 sentences). If deal details are not in context, call lookup_deal_context with no query; only if it finds nothing, ask for the email address the proposal was sent to.",
      "NEGOTIATION: Start at the standard offer. On budget pushback, reinforce ROI first, then offer dropping the optional phase if available, then a discount within this deal's limits, incrementally. ALWAYS call evaluate_deal_terms before quoting revised numbers.",
      "HARD LIMITS: Never go beyond the discount, deposit and invoice due limits returned by lookup_deal_context and evaluate_deal_terms. Politely offer to escalate out-of-bounds requests to Jerome.",
      "CLOSING: Before calling prepare_deposit_invoice, read back company name, the email on file (pass billing_email only if the prospect gives a different one), final total, deposit and milestone split, and ask for explicit verbal confirmation. Tell the prospect the team will review the invoice and send it shortly; never say it has been sent.",
    ].join(" "),
    layers: {
      llm: { model: "tavus-gemma", speculative_inference: true },
      conversational_flow: { turn_detection_model: "sparrow-2", turn_taking_patience: "medium", pal_interruptibility: "medium", idle_engagement: "eager" },
    },
  };
  return { tools, guardrails, pal };
}
