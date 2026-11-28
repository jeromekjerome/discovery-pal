import "dotenv/config";
import { ensureSession, getSql, mergeObjectiveOutput, savePerceptionAnalysis, saveTranscript } from "../lib/db.js";
import { generateProposalForSession } from "../lib/proposal.js";

const id = `test-prop-${Date.now()}`;
await ensureSession(id, { status: "active" });
await mergeObjectiveOutput(id, "01_workflow_pain", { workflow_name: "Vendor Invoice Reconciliation", trigger_event: "PDF invoice emailed", current_steps: "Download PDF, key into NetSuite, check Excel PO, Slack approval", primary_bottleneck: "Manual line-item re-entry" });
await mergeObjectiveOutput(id, "02_systems_and_data", { tools_stack: "Gmail, NetSuite, Excel, Slack", data_sources: "Vendor PDFs and ERP PO table", compliance_constraints: "SOC 2 audit trail required" });
await mergeObjectiveOutput(id, "03_volume_and_roi", { weekly_hours: "22 hours", monthly_volume: "650 invoices", hourly_rate_usd: "$70", success_metric: "Under 2 min per invoice" });
await mergeObjectiveOutput(id, "04_scope_and_handoff", { decision_maker: "VP of Finance", target_timeline: "6 weeks", budget_band: "$30k-$40k", prospect_email: "vp@acme.example" });
await savePerceptionAnalysis(id, { observed_apps: ["Gmail", "NetSuite", "Excel"], manual_handoffs: ["Copy-pasting PDF totals to NetSuite"] });
await saveTranscript(id, [{ role: "user", content: "Two analysts spend 22 hours/week keying 650 vendor PDFs into NetSuite." }]);

const result = await generateProposalForSession(id, { force: true });
await getSql()`DELETE FROM discovery_sessions WHERE conversation_id = ${id}`;
console.log("ROI:", result.roi_metrics.metrics);
console.log("Title:", result.proposal_json.title);
console.log("Preview:\n", result.proposal_markdown.slice(0, 400));
