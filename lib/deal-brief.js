// A compact, spoken-friendly brief of the approved proposal for the closing PAL: scope, phases,
// ROI and assumptions, taken from the discovery session. Capped so the PAL's prompt stays small.
const MAX_CHARS = 3500;
const usd = (n) => `$${Math.round(Number(n)).toLocaleString("en-US")}`;
const num = (n) => Number(n).toLocaleString("en-US");
const has = (v) => v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v));
const clip = (s, n) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const list = (a, n, each = 160) => (Array.isArray(a) ? a : []).slice(0, n).map((x) => clip(x, each)).filter(Boolean);

export function buildDealBrief(proposal, roi) {
  const p = proposal && typeof proposal === "object" ? proposal : null;
  const r = roi && typeof roi === "object" ? roi : null;
  if (!p && !r) return "";
  const m = r?.metrics || {};
  const lines = ["PROPOSAL BRIEF (quote only the facts and figures in this brief; for anything not here, say Jerome will follow up):"];

  if (p?.title) lines.push(`Project: ${clip(p.title, 120)}`);
  if (p?.executive_summary) lines.push(`Summary: ${clip(p.executive_summary, 500)}`);
  const pains = list(p?.current_state?.bottlenecks, 3);
  if (pains.length) lines.push(`Current bottlenecks: ${pains.join("; ")}`);
  if (p?.proposed_architecture?.overview) lines.push(`Solution: ${clip(p.proposed_architecture.overview, 300)}`);
  if (p?.proposed_architecture?.human_in_the_loop) lines.push(`Human checkpoint: ${clip(p.proposed_architecture.human_in_the_loop, 200)}`);

  const phases = (Array.isArray(p?.implementation_phases) ? p.implementation_phases : []).slice(0, 6).map((ph, i) => {
    const w = Number(ph?.duration_weeks);
    const dur = Number.isFinite(w) && w > 0 ? ` (${num(w)} week${w === 1 ? "" : "s"})` : "";
    const del = list(ph?.deliverables, 4, 80).join(", ");
    return `  ${i + 1}. ${clip(ph?.phase || `Phase ${i + 1}`, 80)}${dur}${del ? `: ${del}` : ""}`;
  });
  if (phases.length) lines.push("Phases:", ...phases);

  const roiBits = [
    has(m.annual_hours_saved) && `${num(m.annual_hours_saved)} hours saved per year`,
    has(m.annual_labor_savings_usd) && `${usd(m.annual_labor_savings_usd)} annual labor savings`,
    has(m.net_annual_savings_usd) && `${usd(m.net_annual_savings_usd)} net annual savings`,
    has(m.monthly_run_cost_usd) && `${usd(m.monthly_run_cost_usd)}/month to run`,
    has(m.payback_months) && `payback ${num(m.payback_months)} months`,
    has(m.first_year_roi_pct) && `first-year ROI ${num(m.first_year_roi_pct)}%`,
  ].filter(Boolean);
  if (roiBits.length) lines.push(`ROI: ${roiBits.join("; ")}`);
  const assumptions = list(r?.assumptions, 4);
  if (assumptions.length) lines.push(`ROI assumptions: ${assumptions.join("; ")}`);
  const risks = list(p?.risks_and_compliance, 4);
  if (risks.length) lines.push(`Risks & compliance: ${risks.join("; ")}`);

  const text = lines.join("\n");
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS - 1)}…` : text;
}
