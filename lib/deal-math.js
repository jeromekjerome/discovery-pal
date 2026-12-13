const toBool = (v) => v === true || String(v ?? "").trim().toLowerCase() === "true";
// Absent, blank or unfilled-template values fall back to the deal's default.
const toNum = (v, fb) => (v == null || String(v).trim() === "" || !Number.isFinite(Number(v)) ? fb : Number(v));

export function buildSchedule(finalTotalUsd, depositPct, milestoneSplits) {
  const depositUsd = Math.round(finalTotalUsd * (depositPct / 100));
  const remainingUsd = finalTotalUsd - depositUsd;
  const splits = Array.isArray(milestoneSplits) && milestoneSplits.length
    ? milestoneSplits
    : [{ name: "Milestone 1 - Staging & QA", pct: 40 }, { name: "Milestone 2 - Production Launch", pct: 40 }];
  const totalPct = splits.reduce((s, m) => s + Number(m.pct || 0), 0) || 80;
  let allocated = 0;
  const milestones = splits.map((m, i) => {
    const amountUsd = i === splits.length - 1 ? remainingUsd - allocated : Math.round(remainingUsd * (Number(m.pct || 0) / totalPct));
    allocated += amountUsd;
    return { name: m.name, pct: Number(m.pct), amount_usd: amountUsd };
  });
  return { deposit_pct: depositPct, deposit_usd: depositUsd, milestones };
}

export function evaluateDealTerms(deal, raw = {}) {
  const maxDisc = Number(deal.max_discount_pct ?? 15);
  const minDep = Number(deal.deposit_pct ?? 20);
  const maxNet = Number(deal.invoice_net_days ?? 7);
  const dropOpt = toBool(raw.drop_optional_phase);
  const discPct = toNum(raw.discount_pct, 0);
  const depPct = toNum(raw.deposit_pct, minDep);
  const netDays = toNum(raw.net_days, maxNet);

  const hasOpt = Boolean(deal.optional_phase_name && Number(deal.optional_phase_price_usd) > 0);
  const scopedBaseUsd = Math.max(0, Number(deal.list_price_usd) - (dropOpt && hasOpt ? Number(deal.optional_phase_price_usd) : 0));
  const violations = [];
  if (dropOpt && !hasOpt) violations.push("No optional phase is configured to drop.");
  if (discPct < 0 || discPct > maxDisc) violations.push(`Maximum approved discount is ${maxDisc}%.`);
  if (depPct < minDep || depPct > 100) violations.push(`Minimum upfront deposit is ${minDep}%.`);
  if (netDays < 1 || netDays > maxNet) violations.push(`Maximum invoice due window is Net ${maxNet}.`);

  const appliedDisc = Math.min(Math.max(discPct, 0), maxDisc);
  const discountUsd = Math.round(scopedBaseUsd * (appliedDisc / 100));
  const finalTotalUsd = scopedBaseUsd - discountUsd;
  return {
    approved: violations.length === 0, violations, deal_id: deal.deal_id, company_name: deal.company_name,
    list_price_usd: Number(deal.list_price_usd),
    dropped_optional_phase: dropOpt && hasOpt ? deal.optional_phase_name : null,
    optional_phase_available: hasOpt ? { name: deal.optional_phase_name, price_usd: Number(deal.optional_phase_price_usd) } : null,
    scoped_base_usd: scopedBaseUsd, discount_pct: appliedDisc, discount_usd: discountUsd,
    final_total_usd: finalTotalUsd, net_days: Math.min(Math.max(netDays, 1), maxNet),
    ...buildSchedule(finalTotalUsd, Math.max(depPct, minDep), deal.milestone_splits),
  };
}
