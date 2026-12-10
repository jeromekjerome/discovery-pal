function parseNumeric(value, fallback) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return { value, assumed: false };
  }
  if (typeof value !== "string") {
    return { value: fallback, assumed: true };
  }

  const cleaned = value.replace(/,/g, "");
  const matches = cleaned.match(/\d+(?:\.\d+)?/g);
  if (!matches || matches.length === 0) {
    return { value: fallback, assumed: true };
  }

  const nums = matches.map(Number).filter(Number.isFinite);
  if (nums.length >= 2 && /[-–]|to/i.test(cleaned)) {
    return { value: (nums[0] + nums[1]) / 2, assumed: false };
  }
  return { value: nums[0], assumed: false };
}

export function flattenObjectiveVars(objectives = {}) {
  const merged = {};
  for (const stage of Object.values(objectives || {})) {
    if (stage?.variables && typeof stage.variables === "object") {
      Object.assign(merged, stage.variables);
    }
  }
  return merged;
}

export function calculateRoi(session) {
  const vars = flattenObjectiveVars(session?.objectives);
  const assumptions = [];

  const hours = parseNumeric(vars.weekly_hours, 12);
  if (hours.assumed) assumptions.push("Assumed 12 hrs/week (not quantified on call)");

  const rate = parseNumeric(vars.hourly_rate_usd, 65);
  if (rate.assumed) assumptions.push("Assumed $65/hr loaded labor rate");
  else if (rate.value <= 0) {
    // Unpaid/bootstrapped teams report $0; their hours still carry opportunity cost.
    rate.value = 65;
    assumptions.push("Prospect reported $0 labor cost (unpaid/bootstrapped team); hours valued at $65/hr opportunity cost");
  }

  const volume = parseNumeric(vars.monthly_volume, 250);
  if (volume.assumed) assumptions.push("Assumed 250 monthly workflow items");

  const toolsText = String(vars.tools_stack || "");
  const complianceText = String(vars.compliance_constraints || "");
  const toolCount = toolsText ? toolsText.split(/[,;&+/\n]+/).filter(Boolean).length : 2;
  const isRegulated = /hipaa|soc\s*2|gdpr|pci|iso\s*27001|fedramp/i.test(complianceText);

  let tier = "Standard Automation";
  let estimatedBuildCostUsd = 14000;
  let monthlyRunCostUsd = 350;

  if (isRegulated) {
    tier = "Regulated Enterprise Workflow";
    estimatedBuildCostUsd = 34000;
    monthlyRunCostUsd = 950;
  } else if (toolCount >= 4) {
    tier = "Multi-System Orchestration";
    estimatedBuildCostUsd = 22000;
    monthlyRunCostUsd = 600;
  }

  const automationCaptureRate = 0.7;
  const annualManualHours = Math.round(hours.value * 52);
  const annualHoursSaved = Math.round(annualManualHours * automationCaptureRate);
  const annualLaborSavingsUsd = Math.round(annualHoursSaved * rate.value);
  const annualRunCostUsd = monthlyRunCostUsd * 12;
  const netAnnualSavingsUsd = annualLaborSavingsUsd - annualRunCostUsd;
  const paybackMonths =
    netAnnualSavingsUsd > 0
      ? Number((estimatedBuildCostUsd / (netAnnualSavingsUsd / 12)).toFixed(1))
      : null;
  const firstYearRoiPct = Math.round(
    ((netAnnualSavingsUsd - estimatedBuildCostUsd) / estimatedBuildCostUsd) * 100
  );

  return {
    inputs: {
      workflow_name: vars.workflow_name || "Target Business Workflow",
      weekly_hours: hours.value,
      hourly_rate_usd: rate.value,
      monthly_volume: volume.value,
      detected_tool_count: toolCount,
      regulated: isRegulated,
    },
    assumptions: [
      "Conservative 70% automation capture rate (30% retained for human review and exceptions)",
      ...assumptions,
    ],
    metrics: {
      complexity_tier: tier,
      annual_manual_hours: annualManualHours,
      annual_hours_saved: annualHoursSaved,
      annual_labor_savings_usd: annualLaborSavingsUsd,
      estimated_build_cost_usd: estimatedBuildCostUsd,
      monthly_run_cost_usd: monthlyRunCostUsd,
      net_annual_savings_usd: netAnnualSavingsUsd,
      payback_months: paybackMonths,
      first_year_roi_pct: firstYearRoiPct,
    },
  };
}
