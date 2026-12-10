import Anthropic from "@anthropic-ai/sdk";
import { getSession, saveProposal } from "./db.js";
import { calculateRoi, flattenObjectiveVars } from "./roi.js";

const PROPOSAL_MAX_TOKENS = 16000;
const usd = (n) => `$${Number(n || 0).toLocaleString("en-US")}`;

function formatTranscript(t) {
  if (!t) return "No transcript captured yet.";
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.map((x) => `${x.role || x.speaker || "speaker"}: ${x.content || x.text || ""}`).join("\n");
  return JSON.stringify(t);
}

function parseJson(text) {
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const s = cleaned.indexOf("{"), e = cleaned.lastIndexOf("}");
  return JSON.parse(s !== -1 && e !== -1 ? cleaned.slice(s, e + 1) : cleaned);
}

function renderProposalMarkdown(p, roi) {
  const m = roi.metrics;
  const bullets = (arr) => (arr || []).map((x) => `- ${x}`).join("\n");
  const phases = (p.implementation_phases || [])
    .map((ph) => `### ${ph.phase} (${ph.duration_weeks} weeks)\n${bullets(ph.deliverables)}`)
    .join("\n\n");
  return [
    `# ${p.title || "AI Workflow Automation Proposal"}`,
    `> **Indicative Estimate Only:** Financial and timeline figures are non-binding engineering estimates pending technical kickoff.`,
    `## Executive Summary\n${p.executive_summary || ""}`,
    `## Deterministic ROI Model (${m.complexity_tier})\n| Metric | Value |\n|---|---|\n| Annual Manual Hours | ${m.annual_manual_hours} hrs |\n| Est. Hours Saved (70%) | ${m.annual_hours_saved} hrs/yr |\n| Annual Labor Savings | ${usd(m.annual_labor_savings_usd)} |\n| Indicative Build Estimate | ${usd(m.estimated_build_cost_usd)} |\n| Est. Monthly Run Cost | ${usd(m.monthly_run_cost_usd)}/mo |\n| Net Annual Savings | ${usd(m.net_annual_savings_usd)} |\n| Payback Period | ${m.payback_months ? `${m.payback_months} months` : "N/A"} |\n| Year-1 ROI | ${m.first_year_roi_pct}% |\n\n**Assumptions:**\n${bullets(roi.assumptions)}`,
    `## Current State\n${p.current_state?.workflow || ""}\n\n**Bottlenecks:**\n${bullets(p.current_state?.bottlenecks)}\n\n**Systems Observed:**\n${bullets(p.current_state?.systems_observed)}`,
    `## Proposed Architecture\n${p.proposed_architecture?.overview || ""}\n\n**Components:**\n${bullets(p.proposed_architecture?.components)}\n\n**Human-in-the-Loop:** ${p.proposed_architecture?.human_in_the_loop || ""}`,
    `## Implementation Roadmap\n${phases}`,
    `## Risks & Compliance\n${bullets(p.risks_and_compliance)}`,
    `## Next Steps\n${bullets(p.next_steps)}`,
  ].join("\n\n");
}

const SYSTEM_PROMPT = [
  "You are a Principal AI Solutions Architect writing a concise, client-ready workflow automation proposal.",
  "Use ONLY the provided discovery data, screen perception notes, and deterministic ROI figures.",
  "Quote any financial figures from roi_metrics verbatim. Frame pricing as indicative, never a binding SOW.",
  "In executive_summary and all prose, state ROI figures in plain business language with dollar formatting (e.g. \"$153,790 a year\"); never write JSON keys or snake_case identifiers.",
  "Return ONLY valid JSON with keys: title, executive_summary (2-3 sentences), current_state ({workflow, bottlenecks[], systems_observed[]}), proposed_architecture ({overview, components[], human_in_the_loop}), implementation_phases ([{phase, duration_weeks, deliverables[]}]), risks_and_compliance ([]), next_steps ([]). Do NOT include a proposal_markdown key.",
].join("\n");

export async function generateProposalForSession(conversationId, { force = false } = {}) {
  const session = await getSession(conversationId);
  if (!session) throw new Error(`Session not found: ${conversationId}`);
  if (session.proposal_markdown && !force) {
    return { conversation_id: conversationId, cached: true, roi_metrics: session.roi_metrics, proposal_markdown: session.proposal_markdown, proposal_json: session.proposal_json };
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("Missing ANTHROPIC_API_KEY in environment.");

  const roiMetrics = calculateRoi(session);
  const client = new Anthropic({ apiKey });
  const model = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
  const userPayload = {
    conversation_id: conversationId,
    extracted_objectives: flattenObjectiveVars(session.objectives),
    perception_analysis: session.perception_analysis || null,
    guardrail_events: session.guardrail_events || [],
    roi_metrics: roiMetrics,
    transcript: formatTranscript(session.transcript),
  };

  const res = await client.messages.create({
    model, max_tokens: PROPOSAL_MAX_TOKENS, system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: JSON.stringify(userPayload, null, 2) }],
  });
  if (res.stop_reason === "max_tokens") throw new Error("Claude output hit max_tokens before closing JSON.");

  const rawText = res.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  const proposalJson = parseJson(rawText);
  const proposalMarkdown = renderProposalMarkdown(proposalJson, roiMetrics);

  await saveProposal(conversationId, { roiMetrics, proposalMarkdown, proposalJson });
  return { conversation_id: conversationId, cached: false, roi_metrics: roiMetrics, proposal_markdown: proposalMarkdown, proposal_json: proposalJson };
}
