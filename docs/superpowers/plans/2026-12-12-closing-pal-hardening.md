# Closing PAL Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the uncommitted closing-PAL / Stripe code safe to ship. That means a draft invoice you approve, deals that can't leak to other prospects, no closing call without a discovery proposal, endpoints that refuse access unless configured, and webhooks that survive retries. Every behaviour gets a test written first.

**Architecture:**
- **Handlers:** every new endpoint becomes a `createXHandler(deps)` factory, the same pattern as `createSweepHandler`. Tests inject fake `db`, `stripe`, `google`, `alert` and `env`.
- **Database:** SQL moves into one data-access module, `lib/deals-db.js`.
- **Function count:** the three tool endpoints collapse into one dynamic route, and starting a closing session moves into `api/deals.js`. That brings the deployment to exactly 12 functions, the Hobby limit.

**Tech Stack:** Node 24 ESM, `node:test`, `stripe` ^23 (injected; never called in tests), Neon via `getSql()`, Vercel Hobby functions, Tavus PAL tools.

**Spec:** No separate design doc. The binding sources are:
- (a) the owner's pipeline vision in memory: closing PAL → firm proposal → Stripe invoice. Hard rule: no closing call unless a discovery proposal exists. Every outward step passes owner review.
- (b) the 2026-12-12 code review of the WIP, findings 1–7, Important and Lower, which is summarized in this plan's tasks.

**Owner decision assumed (confirm before Task 5):** the closing call produces a **draft** Stripe invoice that the owner reviews and sends. If the owner chooses direct send, only Task 5 changes.

## Global Constraints

- TDD on every task: write the test, run it and watch it fail for the stated reason, implement, run `npm test` and see it fully green, then commit. No production line lands without a failing test first.
- `npm test` stays green at every commit. Baseline before Task 1: 128 tests passing.
- **Function count:** at most **12** files under `api/` (Vercel Hobby). Enforced by a test in Task 4.
- **Fail closed:**
  - an unset `START_SESSION_TOKEN` means the `/api/deals` endpoints return 403;
  - an unset or short `TAVUS_TOOL_SECRET` (under 32 chars) means the tool endpoints return 401.
- **Stripe:** never call `invoices.sendInvoice` or `invoices.finalizeInvoice`. Create with `collection_method: "send_invoice"`, `auto_advance: false`.
- **Deal statuses:**
  - `ready_to_close` → `negotiating` → `invoicing` → `invoice_drafted`;
  - plus `invoice_error`, `deposit_paid` and `closed_lost` (reserved).
  - The "open" statuses are `ready_to_close` and `negotiating`.
- **Prospect email:** never overwrite `deals.prospect_email` from a tool call. A spoken billing email is stored in `agreed_terms.billing_email` and flagged to the owner when it differs.
- **Limits:** discount, deposit and Net days come from the deal row, never from literals in prompts, guardrails or handlers. Defaults stay in the schema: 15 / 20 / 7.
- **Secrets:** never log or return Stripe or Tavus keys, or `TAVUS_TOOL_SECRET`. Error responses to Tavus tools carry no stack traces or Stripe raw messages.
- **Owner-gated** (ask first): the migration against production, Vercel env changes, provisioning the closing PAL, deploying, and any live Stripe call.

## Review Focus

1. **A caller on a closing call asks for another company's deal** ("look up Acme"). Expected: nothing found. Lookup takes only an exact `deal_id` or an exact prospect email, and only for open deals. Test in Task 4.
2. **The Stripe draft is created but the next step fails** (item create or DB write). Expected: the invoice id is persisted, the status becomes `invoice_error` and the owner is alerted. Never reset to `negotiating` with an orphan invoice. Test in Task 5.
3. **A Stripe or Tavus webhook is retried after a failed DB update.** Expected: the retry applies the update instead of being swallowed as a duplicate, and the alert is sent at most once. Test in Task 6.
4. **An "AI Proposal Review" booking whose invitee has no open deal.** Expected: the closing PAL is not invited. Test in Task 7.
5. **A function crashes while a deal is `invoicing`.** Expected: after 5 minutes a retry can take the lock again. Inside 5 minutes it gets "in progress". Test in Task 5.

---

### Task 0: Baseline branch

**Files:** none new.

- [ ] **Step 1:** `git checkout -b feat/closing-pal-hardening`, then commit the current WIP exactly as it is (`lib/invite.js`, `package*.json`, `scripts/init-db.mjs`, `vercel.json`, `api/deals.js`, `api/start-closing-session.js`, `api/tools/`, `api/webhooks/stripe.js`, `api/webhooks/tavus-closing.js`, `lib/deal-math.js`, `lib/tool-auth.js`, `scripts/provision-closing-pal.mjs`). Message: `wip: closing PAL + Stripe draft (unreviewed baseline)`. Leave `scripts/provision-client-pal.mjs` out (unrelated).
- [ ] **Step 2:** Run `npm test`. Expect 128 passing.

### Task 1: Deal math under test

**Files:** Test: `tests/deal-math.test.js` (create). Modify `lib/deal-math.js` only if a test fails.

**Interfaces — Produces** (unchanged signatures):
- `evaluateDealTerms(deal, raw) -> { approved, violations[], final_total_usd, discount_pct, net_days, deposit_pct, deposit_usd, milestones[], dropped_optional_phase, ... }`
- `buildSchedule(totalUsd, depositPct, splits)`

Use this deal: `{ list_price_usd: 22000, optional_phase_name: "Phase 2", optional_phase_price_usd: 4000, max_discount_pct: 15, deposit_pct: 20, invoice_net_days: 7, milestone_splits: [{name:"M1",pct:40},{name:"M2",pct:40}] }`.

- [ ] **Step 1: Tests**
  - list price, no args: approved, `final_total_usd 22000`, `deposit_usd 4400`, milestones `8800 + 8800`, `net_days 7`.
  - `drop_optional_phase: "true"` (string) plus `discount_pct: 10`: base 18000, total `16200`, approved.
  - `discount_pct: 50`: not approved, violation `"Maximum approved discount is 15%."`, `discount_pct` clamped to 15.
  - `deposit_pct: 10`: violation `"Minimum upfront deposit is 20%."`. `net_days: 30`: violation `"Maximum invoice due window is Net 7."`.
  - Unfilled Tavus template strings (`deposit_pct: "{deposit_pct}"`, `net_days: "{net_days}"`) fall back to deal defaults and stay approved.
  - Dropping when no optional phase is configured: violation `"No optional phase is configured to drop."`.
  - Invariant over 20 seeded (prices, splits) combinations: `deposit_usd + sum(milestones.amount_usd) === final_total_usd`.
  - Custom limits come from the row: `max_discount_pct: 5` with `discount_pct: 10` gives the violation `"Maximum approved discount is 5%."`.
- [ ] **Step 2:** `node --test tests/deal-math.test.js`. Any test that fails here is a real defect: fix `lib/deal-math.js` in Step 3. If all pass, this task's TDD evidence is mutation: temporarily break the rounding in `buildSchedule` and confirm the invariant test fails, then revert. Write that down in the ledger.
- [ ] **Step 3:** Fix whatever Step 2 showed.
- [ ] **Step 4:** `npm test`, all green.
- [ ] **Step 5:** Commit `test: pin closing deal math`.

### Task 2: Fail-closed auth + deals data module + schema

**Files:**
- Create: `lib/deals-db.js`, `tests/tool-auth.test.js`
- Modify: `lib/tool-auth.js`, `lib/limits.js`, `scripts/init-db.mjs`, `tests/limits.test.js` (create if absent)

**Interfaces — Produces:**
- `verifyToolBearer(request, env = process.env) -> boolean`: false when `TAVUS_TOOL_SECRET` is unset or shorter than 32 chars. Constant-time compare otherwise.
- `ownerTokenOk(request, env = process.env) -> boolean` in `lib/limits.js`: false when `START_SESSION_TOKEN` is unset (unlike `startTokenOk`). Otherwise compares the `x-start-token` header.
- `lib/deals-db.js`: thin SQL functions, each one query, no logic. They are used through injection, so handler tests never touch SQL.
  - `getDeal(dealId)`
  - `listDeals(limit = 20)`
  - `insertDeal(fields)`
  - `findOpenDealByEmail(email)`: case-insensitive exact match, open statuses only, newest first.
  - `markNegotiating(dealId)`
  - `lockForInvoicing(dealId)`: the UPDATE succeeds when the status is open, or when it is `invoicing` with `invoicing_started_at < NOW() - interval '5 minutes'`. It sets `status='invoicing'` and `invoicing_started_at=NOW()`, and returns a boolean.
  - `saveDraftInvoice(dealId, { customerId, invoiceId, hostedUrl })`: sets `stripe_*` and keeps the status `invoicing`.
  - `finishInvoice(dealId, { agreedTerms })`: sets `status='invoice_drafted'`.
  - `markInvoiceError(dealId, message)`
  - `releaseInvoicing(dealId)`: back to `negotiating`, only allowed when `stripe_invoice_id IS NULL`.
  - `setDealStatusByInvoice(invoiceId, status)`
  - `linkClosingConversation(dealId, conversationId)`
  - `saveClosingTranscript(conversationId, transcript) -> number` (rows updated)
  - `firstSeenAt(conversationId) -> Date|null`: `MIN(received_at)` from `webhook_events`.
- **Schema** (additive, in `init-db.mjs`): `ALTER TABLE deals ADD COLUMN IF NOT EXISTS invoicing_started_at TIMESTAMPTZ`, `... invoice_error TEXT`.

- [ ] **Step 1: Tests**
  - `verifyToolBearer`:
    - false with the secret unset;
    - false with a 21-char secret even when the header matches;
    - true with a 40-char secret and a matching `Bearer` header;
    - false with a wrong token of equal length.
  - `ownerTokenOk`: false with `START_SESSION_TOKEN` unset whatever the header; true with a matching header; false with a mismatch.
- [ ] **Step 2:** Run them. Expect FAIL: the short secret passes, and `ownerTokenOk` is not exported.
- [ ] **Step 3:** Implement both functions, write `lib/deals-db.js` and the migration lines.
- [ ] **Step 4:** `npm test`, all green. Also `node --input-type=module -e "await import('./lib/deals-db.js')"` loads.
- [ ] **Step 5:** Commit `feat: fail-closed tool and owner auth; deals data module`.

### Task 3: Deals API with proposal gate (absorbs start-closing-session)

**Files:**
- Modify: `api/deals.js`
- Delete: `api/start-closing-session.js`
- Test: `tests/deals-endpoint.test.js`

**Interfaces:**
- Consumes `ownerTokenOk` and `lib/deals-db.js`, plus `getSession(conversationId)` from `lib/db.js`.
- **Produces** `createDealsHandler({ db, getSession, startTavus, env = () => process.env }) -> { GET, POST }`, where `startTavus(body) -> {conversation_id, room_url}` POSTs to Tavus `/v2/conversations`. The default exports are `GET` and `POST` from `createDealsHandler()`.
- **Routes:**
  - `GET /api/deals[?id=]`: owner token required.
  - `POST /api/deals`: create.
  - `POST /api/deals?action=start-closing`: body `{deal_id, meetingUrl?}`, with the existing start-closing behaviour and context text.

- [ ] **Step 1: Tests** (fakes for `db`, `getSession`, `startTavus`)
  - GET or POST without a valid owner token: 403. With `START_SESSION_TOKEN` unset: 403 even with a header.
  - Create without `discovery_conversation_id`: 400 `"discovery_conversation_id required"`.
  - Create for a session with no `proposal_json`: 409 `"No discovery proposal for that session"`. `db.insertDeal` is not called.
  - Create with a proposal:
    - `insertDeal` receives `company_name` from the body;
    - `list_price_usd` comes from the body, else `roi_metrics.metrics.estimated_build_cost_usd`;
    - `prospect_email` comes from the body, else `draft_recipient`;
    - status 201.
  - Create where neither the body nor the session gives a list price: 400 `"list_price_usd required"`. There is no 22000 default.
  - Create without a company name: 400 `"company_name required"`. There is no "Client" default.
  - `action=start-closing`:
    - for a deal in `invoice_drafted`: 409 `"Deal is not open"`;
    - for an open deal: `startTavus` receives `pal_id` from `env.TAVUS_CLOSING_PAL_ID`, and `conversational_context` includes the deal's own `max_discount_pct`/`deposit_pct`/`invoice_net_days` (assert using 5/30/14 values);
    - then `db.linkClosingConversation` is called with the returned id.
  - `start-closing` when `TAVUS_CLOSING_PAL_ID` is unset: 503 `"Closing PAL not provisioned"`, and Tavus is not called.
- [ ] **Step 2:** Run them. Expect FAIL (no factory).
- [ ] **Step 3:** Implement and delete `api/start-closing-session.js`. Reuse `conversationProperties`, `meetingUrlRefused`, `isBusyRefusal` and `BUSY_MESSAGE` as the WIP did.
- [ ] **Step 4:** `npm test`, all green.
- [ ] **Step 5:** Commit `feat: deals API requires a discovery proposal and the owner token`.

### Task 4: One tool router, exact-match lookup, function budget

**Files:**
- Create: `api/tools/[tool].js`, `tests/tools-endpoint.test.js`, `tests/function-budget.test.js`
- Delete: `api/tools/lookup-deal.js`, `api/tools/evaluate-terms.js`, `api/tools/send-invoice.js`
- Modify: `vercel.json` (the `api/tools/[tool].js` key, `maxDuration: 60`)

**Interfaces:**
- **Produces** `createToolsHandler({ db, sendInvoice, env = () => process.env }) -> POST`. Dispatch is on the last path segment: `lookup-deal`, `evaluate-terms`, `send-invoice`. `sendInvoice` is the Task 5 function. Until Task 5 lands, the default is a stub returning `{ ok:false, error:"Invoicing is not available yet." }`. Tavus tool URLs keep the same paths.

- [ ] **Step 1: Tests**
  - Every route without a valid bearer: 401. An unknown tool name: 404.
  - `lookup-deal`:
    - `{query: "Acme"}` (a company name): `found:false`, and `db.findOpenDealByEmail` and `db.getDeal` are not called with a LIKE pattern;
    - `{query: ""}`: `found:false` (no "newest deal" fallback);
    - `{query: "PAT@Example.com"}`: calls `findOpenDealByEmail("pat@example.com")`;
    - `{query: "deal-ab12cd34"}`: calls `getDeal`, and a non-open status gives `found:false`;
    - the response contains no `stripe_*` fields and no `closing_transcript`.
  - `evaluate-terms`: returns `evaluateDealTerms` output and calls `markNegotiating` only for an open deal. A closed deal gives `approved:false`, `"Deal is not open"`.
  - `send-invoice` delegates to the injected `sendInvoice(deal, args)` and returns its JSON.
  - Function budget: count of `*.js` files under `api/` (recursive) is `<= 12`.
- [ ] **Step 2:** Run them. Expect FAIL (no router; the count is 15).
- [ ] **Step 3:** Implement the router and delete the three files. Exact-match rule: `/^deal-[0-9a-f]{8}$/` means a deal id. A string containing `@` means an email. Anything else is not found.
- [ ] **Step 4:** `npm test`, all green. The budget test reports 12.
- [ ] **Step 5:** Commit `feat: single tool router with exact-match deal lookup`.

### Task 5: Draft invoice with safe failure states

**Files:**
- Create: `lib/invoice.js`, `tests/invoice.test.js`
- Modify: the router's default deps to use `createDraftInvoice`

**Interfaces:**
- Consumes `lib/deals-db.js`, `evaluateDealTerms`, and `sendAlert({subject,text},{google,env})`.
- **Produces** `createDraftInvoice({ db, stripe, alert, env }) -> (deal, args) -> Promise<object>`. It never throws to the caller.

- [ ] **Step 1: Tests** (fake `stripe` with `customers.create`, `invoices.create`, `invoiceItems.create`, each recording calls; `sendInvoice` and `finalizeInvoice` throw if touched)
  - Missing `prospect_confirmed: true`, `billing_email` or `company_name`: `ok:false`, and no Stripe call.
  - Terms out of bounds: `ok:false` with `violations`. No lock is taken.
  - Happy path:
    - `invoices.create` is called with `auto_advance:false`, `collection_method:"send_invoice"`, `days_until_due` = the evaluated `net_days`, and `metadata.deal_id`;
    - one invoice item for `deposit_usd*100` cents;
    - `saveDraftInvoice`, then `finishInvoice` with `agreedTerms.billing_email`;
    - no `sendInvoice` or `finalizeInvoice`;
    - the owner alert subject is `"Draft invoice ready: <company> (<deal_id>)"`;
    - the response says the invoice will be reviewed and sent by the team, and contains no Stripe URL.
  - Billing email differs from `deal.prospect_email` (case-insensitive): still drafted. The alert text includes `"Billing email differs from the prospect email on file"`. `prospect_email` is not updated (no db call writes it).
  - Customer: reuses `deal.stripe_customer_id` when set. Otherwise `customers.create` with `metadata.deal_id`. `customers.list` is never called.
  - `invoiceItems.create` rejects after the invoice was created: `saveDraftInvoice` was already called, then `markInvoiceError`, an alert `"Invoice error: <deal_id>"`, `ok:false` with the generic message `"I couldn't finish the invoice; the team will follow up."`. `releaseInvoicing` is not called.
  - `invoices.create` rejects: `releaseInvoicing` is called (no orphan), plus an alert, `ok:false`.
  - `lockForInvoicing` returns false: `ok:false`, `"Invoice generation already in progress."`, and no Stripe call.
  - Deal already has `stripe_invoice_id`: `ok:true, already_drafted:true`, and no Stripe call.
  - Idempotency keys include the deal id and the evaluated `final_total_usd`, for example `deal-inv-<id>-<total>`.
- [ ] **Step 2:** Run them. Expect FAIL (no module).
- [ ] **Step 3:** Implement. Order: validate → evaluate → `getDeal` re-read → lock → customer → `invoices.create` → `saveDraftInvoice` → item → `finishInvoice` → alert. Wire it as the router's `sendInvoice`. `new Stripe(env.STRIPE_SECRET_KEY)` is built only in the default deps.
- [ ] **Step 4:** `npm test`, all green.
- [ ] **Step 5:** Commit `feat: closing call drafts the Stripe deposit invoice for owner review`.

### Task 6: Retry-safe webhooks; link invite-joined closing calls

**Files:**
- Modify: `api/webhooks/stripe.js`, `api/webhooks/tavus-closing.js`
- Test: `tests/closing-webhooks.test.js`

**Interfaces:**
- **Produces** `createStripeWebhookHandler({ db, verify, recordWebhookEvent, alert, env })` and `createTavusClosingHandler({ db, verify, recordWebhookEvent, google, env })`. `verify` wraps `stripe.webhooks.constructEvent` or `verifyTavusSignature`.
- Consumes `findMatchingEvent(events, palEmail, createdAt, 30)` from `lib/draft.js`, `google.listEventsAround(date, 30)` and `db.firstSeenAt`.
- **Rule for both handlers:** apply the idempotent DB update first, then `recordWebhookEvent`. Side effects that must not repeat (alerts) run only when the insert returned true.

- [ ] **Step 1: Tests**
  - Stripe, bad signature: 400, and nothing written.
  - Stripe `invoice.paid` with `metadata.deal_id`:
    - `setDealStatusByInvoice(invoice.id, "deposit_paid")`, then record, then alert `"Deposit paid: <deal_id>"`;
    - a second delivery (record returns false) runs the update again but sends no alert;
    - if the update throws, the response is 500 and record is NOT called, so Stripe's retry is processed.
  - Stripe `invoice.paid` without a `deal_id`: recorded, and no deal update.
  - Tavus closing, bad signature: 401.
  - Tavus closing `application.transcription_ready` for a conversation already linked: `saveClosingTranscript` returns 1, then record.
  - Linking an invite-joined conversation:
    - when `saveClosingTranscript` returns 0, the handler takes `firstSeenAt` (or now), lists events, and finds the event with `CLOSING_PAL_INVITE_EMAIL`;
    - it takes the attendee emails, finds an open deal with `findOpenDealByEmail`, then calls `linkClosingConversation` and `saveClosingTranscript` again;
    - with no event or no deal, the transcript is still recorded in `webhook_events` and an owner alert `"Closing call not matched to a deal: <conversation_id>"` is sent once.
  - Tavus closing update throws: 500, record not called.
- [ ] **Step 2:** Run them. Expect FAIL.
- [ ] **Step 3:** Implement both factories, with default exports built from the real deps.
- [ ] **Step 4:** `npm test`, all green.
- [ ] **Step 5:** Commit `fix: closing webhooks apply before dedupe; link calendar-joined closing calls`.

### Task 7: Closing invite requires an open deal

**Files:** Modify `lib/invite.js`, `api/cron/sweep-drafts.js` (`defaultInvite` passes `findOpenDealByEmail`), `tests/invite.test.js`.

**Interfaces:**
- `inviteUpcoming({ ..., findOpenDealByEmail })` gains this optional dependency. The closing target needs it. Without it, closing invites are disabled.
- The result gains `closingWithoutDeal: number`.

- [ ] **Step 1: Tests** (fixture with its description's Event Name changed to `AI Proposal Review`, env with both PAL emails)
  - Closing booking whose invitee has an open deal: PATCH adds `CLOSING_PAL_INVITE_EMAIL`, not the discovery PAL.
  - Closing booking whose invitee has no open deal: no PATCH, and `closingWithoutDeal === 1`.
  - `findOpenDealByEmail` not provided: no closing PATCH. Discovery bookings are still invited.
  - A discovery booking never gets the closing PAL, and a closing booking never gets the discovery PAL.
  - `CLOSING_EVENT_TYPE_NAME` unset: defaults to `AI Proposal Review`.
  - A `findOpenDealByEmail` rejection counts in `inviteErrors`, and other events are still processed.
- [ ] **Step 2:** Run them. Expect FAIL (the deal gate is missing and `closingWithoutDeal` is undefined).
- [ ] **Step 3:** Implement. The deal lookup uses the event's non-self, non-PAL attendee emails. Linking the call to the deal happens in Task 6, not here.
- [ ] **Step 4:** `npm test`, all green.
- [ ] **Step 5:** Commit `feat: invite the closing PAL only for prospects with an open deal`.

### Task 8: Provisioning script: config from one tested builder

**Files:**
- Create: `lib/closing-pal-config.js`, `tests/closing-pal-config.test.js`
- Modify: `scripts/provision-closing-pal.mjs`

**Interfaces — Produces:**
- `buildClosingPalConfig(env) -> { tools[], guardrails[], pal }`: pure.
- `checkProvisionEnv(env) -> string[]`: problems.

- [ ] **Step 1: Tests**
  - `checkProvisionEnv` reports a missing `TAVUS_API_KEY`, `APP_BASE_URL`, `TAVUS_CALLBACK_SECRET` or `WEBHOOK_TOKEN`, and a `TAVUS_TOOL_SECRET` under 32 chars. It also reports `"TAVUS_CLOSING_PAL_ID already set; delete it to re-provision"` when that is set.
  - Every tool URL is `<APP_BASE_URL>/api/tools/<name>` with no double slash. The `auth` token equals `TAVUS_TOOL_SECRET`.
  - No tool description, guardrail prompt or `system_prompt` contains the literals `15%`, `20%` or `Net 7`. They refer to "the limits returned by lookup_deal_context / evaluate_deal_terms".
  - `send_stripe_invoice` is renamed `prepare_deposit_invoice`. Its description says the invoice is drafted for the team to send.
- [ ] **Step 2:** Run them. Expect FAIL.
- [ ] **Step 3:** Implement. The script calls `checkProvisionEnv` and exits 1 on any problem, then posts `buildClosingPalConfig(process.env)`. The router accepts `prepare-deposit-invoice` as an alias of `send-invoice` (add the test in `tests/tools-endpoint.test.js`).
- [ ] **Step 4:** `npm test`, all green.
- [ ] **Step 5:** Commit `refactor: closing PAL provisioning from a tested config builder`.

### Task 9: Rollout (owner-gated)

- [ ] **Step 1:** Final whole-branch review by a fresh reviewer. Fix Critical and Important findings with RED→GREEN tests.
- [ ] **Step 2 (owner OK):** run `node --env-file=.env scripts/init-db.mjs` against production (additive).
- [ ] **Step 3 (owner):** real Stripe **test-mode** keys (`sk_test_…`, `whsec_…`) in `.env`. Set a random 48-char `TAVUS_TOOL_SECRET`.
- [ ] **Step 4 (owner OK):** run `scripts/provision-closing-pal.mjs`, put `TAVUS_CLOSING_PAL_ID` and `CLOSING_PAL_INVITE_EMAIL` in `.env`, then set every new var in Vercel production, including `START_SESSION_TOKEN`.
- [ ] **Step 5 (owner OK):** merge to `main`, push, run `vercel deploy --prod --yes`. Register the Stripe webhook endpoint `/api/webhooks/stripe` for `invoice.paid` in test mode.
- [ ] **Step 6 (owner):** live test with a real discovery session that has a proposal:
  1. create a deal;
  2. book "AI Proposal Review" as the deal's prospect email;
  3. after the sweep, the closer is on the invite;
  4. run the call, negotiate 10% off, confirm;
  5. a Stripe test-mode **draft** invoice appears, plus the owner alert;
  6. pay it in test mode, and the deal becomes `deposit_paid`.
  Cancel any leftover test bookings before they start.

### Task 10: Prospect identified from the calendar booking, not by voice (owner request, 2026-12-12)

**Why:** a calendar-joined closing call starts with no deal context. Relying on the PAL hearing an email exactly is fragile. The booking already holds the prospect's typed email.

**Files:** Modify `api/tools/[tool].js`, `lib/invoice.js`, `lib/closing-pal-config.js`, and the matching tests.

**Interfaces:**
- `createToolsHandler({ db, sendInvoice, env, google, now })` gains `google` (`listEventsAround(date, minutes)`) and `now`.
- New helper in the router: `dealFromCalendar(google, closerEmail, at) -> deal|null`. It uses `findMatchingEvent(events, CLOSING_PAL_INVITE_EMAIL, at, 30)`, then the first non-self, non-resource, non-PAL guest email that has an open deal.

**Lookup order:**
1. An exact `deal_id` (calls started with `start-closing` already carry it in context).
2. **The closing booking in progress now:** its guests' emails.
3. The spoken email, as a last resort.

Only one closing call runs at a time, because Tavus allows one concurrent conversation, so "the closing booking happening now" is unambiguous.

**Billing email:** `billing_email` becomes optional. When it is absent, the draft uses `deal.prospect_email`. The PAL reads the email on file back for confirmation instead of asking the prospect to spell it.

- [ ] **Step 1: Tests**
  - Lookup with an empty query, while a closing booking with guest `pat@example.com` is in progress: `found:true` for Pat's deal, and the response shows `source: "calendar"`.
  - Lookup with a wrong spoken email while that booking is in progress: still Pat's deal (the calendar wins).
  - No booking in progress and an exact email: falls back to the spoken email.
  - Booking in progress but no guest has an open deal, and no query: `found:false`.
  - A calendar read failure falls back to the query without throwing.
  - Invoice with no `billing_email` uses `deal.prospect_email` (no mismatch flag).
  - Config: `billing_email` is no longer in `prepare_deposit_invoice.required`. The system prompt says to read back the email on file.
- [ ] **Step 2:** Run them. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm test`, all green, and the function budget is still 12.
- [ ] **Step 5:** Commit `feat: identify the closing-call prospect from the calendar booking`.

## Out of scope (next project)

- The firm-cost proposal Gmail draft after the closing call (pipeline stage 3's "firm proposal lands in drafts").
- Auth on the pre-existing `GET /api/sessions`.
