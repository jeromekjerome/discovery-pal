// A discovery session shaped like production's proposal_json + roi_metrics (made-up values).
export const RICH_SESSION = {
  conversation_id: "c1",
  draft_recipient: "pat@example.com",
  proposal_json: {
    title: "Invoice automation",
    executive_summary: "Cut accounts-payable processing time by automating invoice intake and approval routing.",
    current_state: { workflow: "Manual invoice keying", bottlenecks: ["Re-keying PDFs into QuickBooks", "Approval emails get lost", "Month-end backlog"], systems_observed: ["QuickBooks", "Gmail"] },
    proposed_architecture: { overview: "An intake agent reads invoices and routes approvals.", components: ["Inbox watcher", "OCR", "Approval router"], human_in_the_loop: "Controller approves anything over $5,000." },
    implementation_phases: [
      { phase: "Discovery & mapping", deliverables: ["Process map", "Field schema"], duration_weeks: 1 },
      { phase: "Intake agent build", deliverables: ["Inbox watcher", "OCR extraction"], duration_weeks: 3 },
    ],
    risks_and_compliance: ["Vendor bank-detail changes need human review", "SOC 2 data handling"],
    next_steps: ["Sign off", "Kickoff"],
  },
  roi_metrics: {
    inputs: { weekly_hours: 20, hourly_rate_usd: 45 },
    metrics: { payback_months: 4.2, first_year_roi_pct: 186, annual_hours_saved: 832, annual_labor_savings_usd: 37440, net_annual_savings_usd: 33840, monthly_run_cost_usd: 300, estimated_build_cost_usd: 18000 },
    assumptions: ["80% of invoices arrive as PDF", "Loaded rate $45/hour"],
  },
};
