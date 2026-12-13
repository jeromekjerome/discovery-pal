// The discovery PAL's research hookup: its shorter greeting, the prompt line that tells it to
// fetch the prospect brief first, and the lookup_prospect_brief tool definition.
export const DISCOVERY_GREETING = "Hi, thanks for hopping on. Give me one second to pull up your details.";
const FALLBACK_QUESTION = "What's the manual process slowing your team down most right now?";

export const DISCOVERY_PROMPT_LINE = [
  "BEFORE YOUR FIRST QUESTION: call lookup_prospect_brief.",
  "Use what it returns only to choose sharper questions; never state background research as fact, ask to confirm it instead.",
  "You may mention what the prospect told us when booking.",
  `Then open with one question shaped by the brief, or, if it has no background, ask: "${FALLBACK_QUESTION}"`,
].join(" ");

export function buildProspectToolDef(env) {
  const base = String(env.APP_BASE_URL || "").replace(/\/+$/, "");
  return {
    name: "lookup_prospect_brief",
    description: "Fetch what the prospect told us when booking, plus unverified background research on their company, for the discovery call happening now. Call it once, before your first question.",
    origin: "llm", on_call: "static_filler", static_filler: "One moment.", on_resolve: "generate_response",
    parameters: { type: "object", properties: {}, required: [] },
    delivery: {
      app_message: false,
      api: {
        url: `${base}/api/tools/lookup-prospect`, method: "POST", timeout: 10, content_type: "application/json",
        body_template: {}, auth: { type: "bearer", token: env.TAVUS_TOOL_SECRET },
      },
    },
  };
}
