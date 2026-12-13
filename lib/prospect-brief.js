// Spoken-friendly text the PALs receive. Research is unverified and labelled as such; what the
// prospect typed when booking is kept separate because they told us themselves. Every field is
// flattened to one line so text from a booking or a web page cannot start a line of its own.
export const RESEARCH_HEADER = "Background research (unverified): use it only to choose questions; never state it as fact; ask to confirm.";
const TOLD_HEADER = "The prospect told us when booking:";
const CALL1_HEADER = "The prospect told us on Call 1:";

const line = (s, n = 240) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const known = (v) => { const t = line(v); return t && !/^unknown$/i.test(t) ? t : ""; };
const cap = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function formatProspectBrief(brief, facts, { maxChars = 1500 } = {}) {
  const out = [];
  const told = [facts?.company && `- Company: ${line(facts.company, 120)}`, facts?.goal && `- Wants to automate: ${line(facts.goal, 200)}`].filter(Boolean);
  if (told.length) out.push(TOLD_HEADER, ...told);

  if (brief && typeof brief === "object") {
    const c = brief.company || {};
    const p = brief.person || {};
    const research = [];
    if (c.confidence !== "unknown") {
      const what = [known(c.what_they_do), known(c.industry) && `industry: ${known(c.industry)}`, known(c.size) && `size: ${known(c.size)}`].filter(Boolean).join("; ");
      if (what) research.push(`- Company (${c.confidence || "low"} confidence): ${what}`);
    }
    if (p.confidence !== "unknown" && known(p.likely_role)) research.push(`- Their likely role (${p.confidence || "low"} confidence): ${known(p.likely_role)}`);
    const regimes = (Array.isArray(brief.likely_compliance) ? brief.likely_compliance : []).slice(0, 3)
      .map((r) => known(r?.regime) && `${known(r.regime)}${known(r.reason) ? ` (${line(r.reason, 100)})` : ""}`).filter(Boolean);
    if (regimes.length) research.push(`- Possible compliance needs: ${regimes.join("; ")}`);
    const questions = (Array.isArray(brief.probing_questions) ? brief.probing_questions : []).slice(0, 3).map((q) => known(q)).filter(Boolean);
    if (questions.length) research.push("- Questions worth asking:", ...questions.map((q) => `  - ${line(q, 200)}`));
    if (research.length) out.push(RESEARCH_HEADER, ...research);
  }
  return cap(out.join("\n"), maxChars);
}

const CALL1_FIELDS = [
  ["decision_maker", "Decision-maker"],
  ["budget_band", "Budget"],
  ["target_timeline", "Timeline"],
  ["compliance_constraints", "Compliance constraints"],
  ["primary_bottleneck", "Main bottleneck"],
];

export function formatCall1Facts(objectives, { maxChars = 600 } = {}) {
  if (!objectives || typeof objectives !== "object") return "";
  const vars = Object.assign({}, ...Object.values(objectives).map((o) => (o && typeof o.variables === "object" ? o.variables : {})));
  const rows = CALL1_FIELDS.map(([key, label]) => known(vars[key]) && `- ${label}: ${line(vars[key], 200)}`).filter(Boolean);
  return rows.length ? cap([CALL1_HEADER, ...rows].join("\n"), maxChars) : "";
}
