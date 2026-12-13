import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDealBrief } from "../lib/deal-brief.js";
import { RICH_SESSION } from "./fixtures/proposal-session.js";

const brief = () => buildDealBrief(RICH_SESSION.proposal_json, RICH_SESSION.roi_metrics);

test("brief carries each phase with its deliverables and duration", () => {
  const b = brief();
  assert.match(b, /Intake agent build \(3 weeks\): Inbox watcher, OCR extraction/);
  assert.match(b, /Discovery & mapping \(1 week\): Process map, Field schema/);
});

test("brief carries the ROI figures and their assumptions", () => {
  const b = brief();
  assert.match(b, /payback 4\.2 months/i);
  assert.match(b, /first-year ROI 186%/i);
  assert.match(b, /832 hours/);
  assert.match(b, /\$37,440/);
  assert.match(b, /80% of invoices arrive as PDF/);
});

test("brief carries bottlenecks, the human checkpoint and risks", () => {
  const b = brief();
  assert.match(b, /Re-keying PDFs into QuickBooks/);
  assert.match(b, /Controller approves anything over \$5,000/);
  assert.match(b, /SOC 2 data handling/);
});

test("brief tells the PAL to quote only these facts", () => {
  assert.match(brief(), /only.*(these|this brief)/i);
});

test("brief stays compact even for a very large proposal", () => {
  const huge = { ...RICH_SESSION.proposal_json, executive_summary: "x".repeat(20000), risks_and_compliance: Array(50).fill("r".repeat(300)) };
  assert.ok(buildDealBrief(huge, RICH_SESSION.roi_metrics).length <= 3500);
});

test("missing proposal or ROI gives an empty brief, never a crash", () => {
  assert.equal(buildDealBrief(null, null), "");
  assert.doesNotThrow(() => buildDealBrief({ title: "t" }, { metrics: {} }));
});
