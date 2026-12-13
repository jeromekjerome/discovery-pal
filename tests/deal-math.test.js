import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateDealTerms, buildSchedule } from "../lib/deal-math.js";

const DEAL = {
  deal_id: "deal-00000001", company_name: "Test Co",
  list_price_usd: 22000, optional_phase_name: "Phase 2", optional_phase_price_usd: 4000,
  max_discount_pct: 15, deposit_pct: 20, invoice_net_days: 7,
  milestone_splits: [{ name: "M1", pct: 40 }, { name: "M2", pct: 40 }],
};

test("list price with no requested changes", () => {
  const r = evaluateDealTerms(DEAL, {});
  assert.equal(r.approved, true);
  assert.equal(r.final_total_usd, 22000);
  assert.equal(r.deposit_usd, 4400);
  assert.deepEqual(r.milestones.map((m) => m.amount_usd), [8800, 8800]);
  assert.equal(r.net_days, 7);
});

test("dropping the optional phase (string 'true') plus 10% discount", () => {
  const r = evaluateDealTerms(DEAL, { drop_optional_phase: "true", discount_pct: 10 });
  assert.equal(r.approved, true);
  assert.equal(r.scoped_base_usd, 18000);
  assert.equal(r.final_total_usd, 16200);
  assert.equal(r.dropped_optional_phase, "Phase 2");
});

test("discount above the deal's limit is refused and clamped", () => {
  const r = evaluateDealTerms(DEAL, { discount_pct: 50 });
  assert.equal(r.approved, false);
  assert.ok(r.violations.includes("Maximum approved discount is 15%."));
  assert.equal(r.discount_pct, 15);
});

test("deposit below minimum and Net days above maximum are refused", () => {
  assert.ok(evaluateDealTerms(DEAL, { deposit_pct: 10 }).violations.includes("Minimum upfront deposit is 20%."));
  assert.ok(evaluateDealTerms(DEAL, { net_days: 30 }).violations.includes("Maximum invoice due window is Net 7."));
});

test("unfilled Tavus template placeholders fall back to the deal defaults", () => {
  const r = evaluateDealTerms(DEAL, { discount_pct: "0", deposit_pct: "{deposit_pct}", net_days: "{net_days}" });
  assert.equal(r.approved, true);
  assert.equal(r.deposit_pct, 20);
  assert.equal(r.net_days, 7);
});

test("dropping a phase when none is configured is refused", () => {
  const r = evaluateDealTerms({ ...DEAL, optional_phase_name: null, optional_phase_price_usd: 0 }, { drop_optional_phase: true });
  assert.ok(r.violations.includes("No optional phase is configured to drop."));
});

test("limits come from the deal row, not constants", () => {
  const r = evaluateDealTerms({ ...DEAL, max_discount_pct: 5 }, { discount_pct: 10 });
  assert.equal(r.approved, false);
  assert.ok(r.violations.includes("Maximum approved discount is 5%."));
});

test("deposit plus milestones always equals the final total", () => {
  let seed = 7;
  const rand = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  for (let i = 0; i < 20; i++) {
    const total = 1000 + Math.floor(rand() * 99000);
    const dep = 10 + Math.floor(rand() * 40);
    const splits = [{ name: "a", pct: 1 + Math.floor(rand() * 60) }, { name: "b", pct: 1 + Math.floor(rand() * 60) }, { name: "c", pct: 1 + Math.floor(rand() * 60) }];
    const s = buildSchedule(total, dep, splits);
    assert.equal(s.deposit_usd + s.milestones.reduce((a, m) => a + m.amount_usd, 0), total, `total ${total} dep ${dep}`);
  }
});

test("M5: empty or null optional values fall back to the deal's defaults", () => {
  for (const v of ["", null, undefined, "  "]) {
    const r = evaluateDealTerms(DEAL, { discount_pct: v, deposit_pct: v, net_days: v });
    assert.equal(r.approved, true, JSON.stringify(v));
    assert.equal(r.deposit_pct, 20);
    assert.equal(r.net_days, 7);
  }
});
