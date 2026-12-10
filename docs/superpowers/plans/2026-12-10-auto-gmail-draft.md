# Automatic Gmail Proposal Draft Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After each calendar-booked discovery call, a client-ready proposal lands in the owner's Gmail as an unsent draft addressed to the prospect, with automatic retries and an email alert when it can't.

**Architecture:** One orchestration function, `processSession`, owns the whole path (eligibility → calendar match → lease → proposal → draft → record). The Tavus webhook calls it inline, and a 15-minute cron sweep calls it for anything unfinished. Pure logic (event matching, recipients, rendering, MIME) lives in `lib/draft.js`, and Google REST calls live in `lib/google.js`. Both are injected into the pipeline so it can be tested with fakes.

**Tech Stack:** Node 24 ESM on Vercel serverless functions, Neon Postgres (`@neondatabase/serverless`), Anthropic SDK, Gmail and Calendar REST through `fetch` (no Google SDK), Resend REST for alerts, and `node:test` for tests.

**Spec:** `docs/superpowers/specs/2026-12-10-auto-gmail-draft-design.md`

## Global Constraints

- The app never sends prospect email. It only calls `users.drafts.create`, and the only send path in the codebase is the Resend alert to `ALERT_EMAIL_TO`.
- OAuth scopes are exactly `https://www.googleapis.com/auth/gmail.compose` and `https://www.googleapis.com/auth/calendar.readonly`.
- No new npm dependencies.
- Env vars: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `DISCOVERY_PAL_INVITE_EMAIL` (= `dewald-discovery@tavusinvite.com`), `DRAFT_EXCLUDE_EMAILS` (comma-separated, initially `boardy@boardy.ai`), `DRAFTS_START_AT` (ISO time), `RESEND_API_KEY`, `ALERT_EMAIL_TO`, `CRON_SECRET`. If Google vars are missing, the app keeps today's behavior (proposal only) and logs. If `RESEND_API_KEY` is missing, alerts go to `console.error` only.
- Calendar match: the event must have `DISCOVERY_PAL_INVITE_EMAIL` as an attendee and a start within ±30 minutes of the session's `created_at`.
- Exclusions from To: attendees with `self: true`, `resource: true`, any `@tavusinvite.com` address, and `DRAFT_EXCLUDE_EMAILS`. Comparisons are case-insensitive.
- No To left after exclusion → empty To, and the subject is prefixed `[ADD RECIPIENT] `.
- Retry cap: 5 attempts per session, one counter shared by proposal generation and drafting. Lease length is 5 minutes. The sweep only looks at sessions from the last 7 days created at or after `DRAFTS_START_AT`, oldest first, at most 3 per run.
- Alerts: one per session when it exhausts its attempts (stamped in `alerted_at`), and at most one per 24 h for Google auth failure (`invalid_grant`).
- `maxDuration` is 300 for `api/webhooks/tavus.js`, `api/generate-proposal.js` and `api/cron/sweep-drafts.js`.
- The draft carries `Message-ID: <discovery-pal-<conversation_id>@discovery-pal.app>` and `X-Discovery-Pal-Session: <conversation_id>`. Before creating a draft, the pipeline looks for an existing one by listing recent `"Proposal draft"` drafts and matching the `X-Discovery-Pal-Session` header. (Gmail rewrites Message-ID on `drafts.create` but keeps custom headers verbatim, so the header is the dedupe key.)

## Review Focus

1. **Google login revoked mid-week.** Every run hits `invalid_grant`. Expected: one alert a day and no attempts used up, so sessions recover by themselves after the owner re-runs `scripts/google-auth.mjs`. → Task 5 test `auth failure refunds the attempt and alerts once per day`.
2. **Two Tavus conversations for one calendar event, both with objectives.** Expected: one draft. → Task 5 test `second session for an already-drafted event is skipped`.
3. **Dashboard poller after a new status.** `public/app.js` polls until `proposal_ready`. A session that moves on to `draft_ready` (or is skipped) would otherwise poll forever. → Task 6 step that stops polling on `proposal_ready` or `draft_ready`.
4. **Webhook retry after a crash between draft creation and the DB write.** Expected: the existing draft is adopted, not duplicated. → Task 5 test `adopts an existing draft found by session header`.
5. **Model still writes snake_case field names in the summary.** Expected: the draft is created with a note to the owner at the top, not silently. → Task 2 test `flags raw field names`.
6. **Calendar address is wrong.** On 2026-12-10 the invite said `eric.ezenwanne@` but Eric mails from `ericezenwanne@`, and no email was captured on the call. Expected: any To address not confirmed by a valid captured `prospect_email` gets an owner note ("unconfirmed recipient, check before sending"). → Task 1 test `unconfirmed recipient note when nothing was captured`.
7. **A booked call whose session starts more than 30 min off its event** gets no draft. Expected: the skip reason is visible in the dashboard. Accepted gap (no alert), because dashboard-started calls hit the same path and alerting would be noise. → Task 6 dashboard step.

## Known unknowns

- The cause of the 2026-12-10 auto-proposal failure is unconfirmed. Vercel runtime logs were already gone the same afternoon (consistent with the Hobby plan's short retention). The 60s timeout is the leading guess. The pipeline stores every error in `last_error`, so the next failure is recorded in Neon regardless of log retention.
- Vercel plan (decided in Task 0).

---

### Task 0: Confirm the Vercel plan (before any code)

- [ ] **Step 1:** Ask the owner, or check the Vercel dashboard billing page, whether the team `jerome-w-dewalds-projects` is on Hobby or Pro.
- [ ] **Step 2:** Record the decision at the top of this plan.
  - **Pro:** Task 6 adds the `*/15` cron to `vercel.json`.
  - **Hobby:** `vercel.json` gets no `crons` entry, since Hobby rejects crons more frequent than daily at deploy. The sweep is called every 15 minutes by an external scheduler (cron-job.org, free) with the bearer secret. `maxDuration: 300` is fine on both plans with fluid compute; confirm it's enabled in project settings.
- **Result (checked 2026-12-10 via `vercel api`):** team plan **hobby**. Project has Fluid Compute on, with a default function timeout of 300s. So this plan follows the Hobby branch: no `crons` in `vercel.json`, and cron-job.org calls the sweep. Note: the project default was already 300s, and `vercel.json` explicitly *lowered* the webhook to 60s. That strengthens the timeout theory for the 2026-12-10 failure.

### Task 1: Event matching and recipient resolution

**Files:**
- Create: `lib/draft.js`, `tests/draft-recipients.test.js`
- Modify: `package.json` (add `"test": "node --test tests/"`)

**Interfaces:**
- Produces:
  - `findMatchingEvent(events: CalendarEvent[], palEmail: string, createdAt: Date|string, windowMinutes = 30) -> CalendarEvent|null`: the closest-starting event within the window that has `palEmail` as an attendee.
  - `resolveRecipients(event: CalendarEvent, { excludeEmails: string[], prospectEmail?: string }) -> { to: string[], recipientNote: string|null }`. `recipientNote` is null only when every To address equals (case-insensitive) a valid captured `prospectEmail`.
  - `CalendarEvent` is the Google Calendar `events.list` item shape (`id`, `start.dateTime`, `attendees[{email, self?, resource?, displayName?}]`).

- [ ] **Step 1: Write failing tests.** Use the 2026-12-10 event as the fixture: attendees `boardy@boardy.ai`, `dewald-discovery@tavusinvite.com`, `eric.ezenwanne@commongroundbio.com`, `jeromekjerome@gmail.com` (self), start `2026-12-10T09:00:00-05:00`.
  - `matches event starting 46s after session creation`: createdAt `2026-12-10T13:59:14.341Z` → returns the fixture.
  - `ignores event outside ±30 min`: createdAt `2026-12-10T13:20:00Z` → null.
  - `ignores event without the discovery PAL`: same fixture with the attendee swapped to `brooklyn-winery-client@tavusinvite.com` → null.
  - `PAL email match is case-insensitive`.
  - `excludes self, tavusinvite and configured bots`: `to` deep-equals `['eric.ezenwanne@commongroundbio.com']` with excludeEmails `['Boardy@boardy.ai']`.
  - `empty to when only excluded attendees remain`: `to` deep-equals `[]`.
  - `notes mismatch with captured email`: prospectEmail `eric.ezanwani@commongroundbio.com` → recipientNote contains both addresses.
  - `unconfirmed recipient note when nothing was captured`: prospectEmail undefined, or garbled `eric.ezanwani— @commongroundbio.com` → recipientNote contains `eric.ezenwanne@commongroundbio.com` and the word `unconfirmed`.
  - `no note when captured email confirms the To`: prospectEmail `Eric.Ezenwanne@commongroundbio.com` → null.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement both functions in `lib/draft.js`.** A valid address is `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: calendar event matching and recipient resolution for drafts`

### Task 2: Draft rendering and MIME

**Files:**
- Modify: `lib/draft.js`, `lib/proposal.js` (`SYSTEM_PROMPT` only)
- Create: `config/signature.html`, `tests/draft-render.test.js`

**Interfaces:**
- Consumes: `proposal_json` shape from `lib/proposal.js` (`title, executive_summary, current_state{workflow,bottlenecks[],systems_observed[]}, proposed_architecture{overview,components[],human_in_the_loop}, implementation_phases[{phase,duration_weeks,deliverables[]}], risks_and_compliance[], next_steps[]`) and `roi_metrics` from `lib/roi.js`.
- Produces:
  - `findRawFieldNames(text: string) -> string[]`: tokens matching `/\b[a-z]+(?:_[a-z0-9]+)+\b/g`.
  - `buildSubject(title: string, hasRecipient: boolean) -> string`: `Proposal draft: <title>`, with the title cut to at most 80 chars at a word boundary, and `[ADD RECIPIENT] ` prefixed when `hasRecipient` is false.
  - `renderDraftHtml(proposalJson, roiMetrics, { firstName?: string, ownerNotes: string[], signatureHtml: string }) -> string`
  - `buildRawMessage({ to: string[], subject: string, html: string, conversationId: string }) -> string`: a base64url RFC 2822 message.

- [ ] **Step 1: Write failing tests.**
  - `flags raw field names`: `findRawFieldNames('annual_labor_savings_usd of 153790 and payback')` deep-equals `['annual_labor_savings_usd']`. Plain prose returns `[]`.
  - `subject truncates at word boundary and prefixes when no recipient`: uses the 2026-12-10 title (`Automated Logic-Bug Hunting Across Verified Code and LLM-Agent Simulations: Indicative Workflow Automation Proposal`). Length ≤ 96 with the prefix, and it ends on a whole word.
  - `html escapes model text`: an executive_summary containing `<script>` renders as `&lt;script&gt;`.
  - `html includes ROI figures formatted as dollars`: contains `$153,790` and `1.8 months` for the 2026-12-10 metrics.
  - `owner notes render above the greeting and greeting uses first name`: notes appear before `Hi Eric,`. With no firstName the greeting is `Hi,`.
  - `negative or null payback renders N/A`.
  - `raw message headers`: decoding gives `To: a@x.com, b@y.com`, `Message-ID: <discovery-pal-c0b7@discovery-pal.app>`, `X-Discovery-Pal-Session: c0b7`, `Content-Type: text/html; charset=UTF-8`. A non-ASCII subject is RFC 2047 encoded. An empty `to` omits the To header.
- [ ] **Step 2: Run** `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Body sections in order: owner notes (yellow box, "Note to you, delete before sending"), greeting, one-line intro ("Thanks for walking me through your workflow. Here's the proposal draft I promised."), indicative-estimate disclaimer, executive summary, ROI table (rows and labels as in `renderProposalMarkdown`), assumptions, current state, architecture, roadmap, risks, next steps, "Best,", then signature. Inline styles only. Create `config/signature.html` with `<p>Jerome-W Dewald</p>` as a placeholder the owner edits.
- [ ] **Step 4: Edit `SYSTEM_PROMPT`** in `lib/proposal.js`. Add this line: `"In executive_summary and all prose, state ROI figures in plain business language with dollar formatting (e.g. \"$153,790 a year\"); never write JSON keys or snake_case identifiers."`
- [ ] **Step 5: Run** `npm test`. Expected: PASS.
- [ ] **Step 6: Commit** `feat: render proposal drafts as HTML email with owner notes`

### Task 3: Google REST client

**Files:**
- Create: `lib/google.js`, `tests/google.test.js`

**Interfaces:**
- Produces:
  - `class GoogleAuthError extends Error`, thrown when the token endpoint returns `invalid_grant`, or on a 401 after refreshing.
  - `googleConfigured(env = process.env) -> boolean`
  - `createGoogleClient({ fetch = globalThis.fetch, env = process.env }) -> { listEventsAround(createdAt: Date, windowMinutes: number) -> Promise<CalendarEvent[]>, findDraftBySession(sessionId: string) -> Promise<string|null>, createDraft(raw: string) -> Promise<string> }`. The ids returned are Gmail draft ids. The access token is cached on the client instance.

- [ ] **Step 1: Write failing tests** with a fake `fetch` that records requests.
  - `refreshes token with client credentials`: POST `https://oauth2.googleapis.com/token`, form body has `grant_type=refresh_token`.
  - `invalid_grant throws GoogleAuthError`.
  - `listEventsAround queries primary calendar with singleEvents and window`: URL contains `calendars/primary/events`, `singleEvents=true`, and `timeMin`/`timeMax` 30 min either side.
  - `findDraftBySession` lists `"Proposal draft" newer_than:30d`, fetches each draft's metadata, and returns the first whose `X-Discovery-Pal-Session` header equals the session id, else null.
  - `createDraft posts message.raw and returns id`.
  - `non-2xx other than auth throws Error with status and body`.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement `lib/google.js`.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: minimal Gmail and Calendar REST client`

### Task 3b: Live Gmail spike (needs the owner; pulled forward from Task 8)

This proves the duplicate-adoption mechanism against the real mailbox before Tasks 4–6 depend on it. The fakes in Task 3 can't.
- [ ] **Step 1:** The owner does Google setup: Task 8 step 2 (project, APIs, consent screen published In production, Desktop client). `scripts/google-auth.mjs` from Task 7 is built first, as part of this task.
- [ ] **Step 2:** Run a throwaway script (`scratchpad`, not committed) using `createGoogleClient` with only the two scopes:
  - create a draft to the owner's own address with `Message-ID: <discovery-pal-spike-<ts>@discovery-pal.app>`;
  - `drafts.get?format=metadata` shows that same Message-ID;
  - `findDraftBySession` returns the draft's id (Gmail rewrites Message-ID, so the session header is what is matched);
  - delete it with `DELETE users/me/drafts/<id>`.
- [ ] **Step 3:** All four pass → continue. Any fail → stop and bring it back to the owner. The adoption design (Global Constraints, Message-ID line) has to change before Task 5.

### Task 4: Schema and DB functions

**Files:**
- Modify: `scripts/init-db.mjs`, `lib/db.js` (also `saveTranscript`: keep `draft_ready` as well as `proposal_ready`)

**Interfaces:**
- Produces (all in `lib/db.js`):
  - `acquireLease(conversationId) -> Promise<row|null>`: the spec's lease UPDATE, plus `attempts < 5`. Returns the row with the new `attempts`.
  - `refundAttempt(conversationId)`: `attempts = GREATEST(attempts - 1, 0)`, clears the lease.
  - `releaseLease(conversationId, error: string|null)`: sets `last_error`, clears the lease.
  - `recordDraft(conversationId, { gmailDraftId, calendarEventId, recipient })`: sets status `draft_ready`, clears `last_error` and the lease.
  - `markSkipped(conversationId, reason)`: sets `draft_skipped_reason`.
  - `findDraftedSessionForEvent(calendarEventId) -> Promise<string|null>`
  - `listSweepCandidates({ startAt: string, limit = 3 }) -> Promise<string[]>`: conversation ids where `transcript IS NOT NULL`, `objectives <> '{}'`, `gmail_draft_id IS NULL`, `draft_skipped_reason IS NULL`, `attempts < 5`, `created_at >= startAt`, `created_at > NOW() - interval '7 days'`, and the lease is free. Oldest first.
  - `markAlerted(conversationId)`
  - `claimDailyAlert(key: string) -> Promise<boolean>`: upsert into `app_alerts(key PK, sent_at)`. Returns true only if there's no row or `sent_at < NOW() - interval '24 hours'`.
- Schema: the spec's columns plus `draft_skipped_reason TEXT`. (Builder's addition, so that sessions with no calendar event aren't checked every 15 minutes forever.) Also the unique partial index on `calendar_event_id WHERE gmail_draft_id IS NOT NULL`, and table `app_alerts`.

- [ ] **Step 1: Add the `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` statements, the index and the table** to `scripts/init-db.mjs`.
- [ ] **Step 2: Run** `node --env-file=.env scripts/init-db.mjs`. Expected: prints `Neon tables ready`. These are additive changes only, safe on the live DB.
- [ ] **Step 3: Verify** with `SELECT column_name FROM information_schema.columns WHERE table_name='discovery_sessions'`, which should list the 8 new columns.
- [ ] **Step 4: Implement the functions in `lib/db.js`.**
- [ ] **Step 5: Smoke check** against the live DB with a throwaway conversation id `test-lease-<timestamp>`:
  - `acquireLease` returns a row with attempts 1.
  - A second call returns null.
  - `releaseLease` frees it.
  - Delete the row afterwards.
- [ ] **Step 6: Commit** `feat: draft state columns, lease and alert bookkeeping`

### Task 5: Alerts and the pipeline

**Files:**
- Create: `lib/alert.js`, `lib/pipeline.js`, `tests/pipeline.test.js`

**Interfaces:**
- Consumes: Tasks 1–4, and `generateProposalForSession` from `lib/proposal.js`.
- Produces:
  - `sendAlert({ subject, text }, { fetch, env }) -> Promise<void>`: POST to `https://api.resend.com/emails` with `from: env.ALERT_FROM || 'Discovery PAL <onboarding@resend.dev>'` and `to: env.ALERT_EMAIL_TO`. Never throws; logs on failure. Resend's shared `onboarding@resend.dev` sender only delivers to the Resend account's own signup address, so `ALERT_EMAIL_TO` must be that address unless a domain is verified and `ALERT_FROM` set. The README states this. Verify in Task 8 by sending one test alert.
  - `processSession(conversationId, deps = defaultDeps()) -> Promise<{ outcome: 'drafted'|'adopted'|'skipped'|'proposal_only'|'failed'|'busy', reason?: string }>`. `deps = { db, google /* createGoogleClient result or null */, generateProposal, alert, config: { palEmail, excludeEmails, startAt, signatureHtml }, now }`.
- Flow. Only free DB checks happen before the lease; every Google or Claude call happens under it, so every failure is counted:
  - Load session → no transcript: `skipped`.
  - `acquireLease`. Null → `busy`. (Covers ineligible sessions too, so their proposal generation is counted and capped.)
  - Not eligible (`objectives = {}` or `created_at < startAt`), or `google` is null → generate the proposal if missing (today's behavior), `markSkipped` with the reason when eligibility failed, `releaseLease(null)`, return `proposal_only`.
  - List events and `findMatchingEvent`. No match → generate the proposal if missing, `markSkipped('no matching calendar event')`, `releaseLease(null)`, return `proposal_only`.
  - Event already drafted by another session → `markSkipped('event already drafted by <id>')`, `releaseLease(null)`, return `skipped`.
  - Generate the proposal if missing.
  - `findDraftBySession`. Found → `recordDraft`, return `adopted`.
  - Otherwise render (owner notes = recipient mismatch note + raw-field-name warning), `createDraft`, `recordDraft`, return `drafted`.
  - Any error: `GoogleAuthError` → `refundAttempt`, and alert if `claimDailyAlert('google_auth')`. Anything else → `releaseLease(err.message)`, and if attempts reached 5, alert and `markAlerted`. Return `failed`.

- [ ] **Step 1: Write failing tests**, using an in-memory fake `db`, fake `google`, fake `generateProposal` and a spy `alert`, with the 2026-12-10 session and event as fixtures.
  - `drafts a calendar-booked session addressed to the prospect`: createDraft called once, the decoded raw message has `To: eric.ezenwanne@commongroundbio.com`, and the outcome is `drafted`.
  - `empty duplicate session gets proposal only, no draft`
  - `session before startAt is not drafted`
  - `no matching event marks skipped and still generates proposal`
  - `second session for an already-drafted event is skipped`
  - `adopts an existing draft found by session header`: createDraft is not called, recordDraft is called with the found id.
  - `busy when lease is held`
  - `lease is taken before any Google or Claude call`: a fake recording call order shows `acquireLease` before `listEventsAround` and `generateProposal`. A calendar error or a proposal error leads to `releaseLease` with the message, and attempts goes up by one.
  - `refund and release never run without a held lease`: with `acquireLease` returning null, neither is called.
  - `auth failure refunds the attempt and alerts once per day`: two runs → `refundAttempt` twice, alert once.
  - `fifth failure alerts once and marks alerted`
  - `google not configured keeps today's behavior`: the proposal is generated, the outcome is `proposal_only`, and no throw.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement `lib/alert.js` and `lib/pipeline.js`.** `defaultDeps()` reads env and `config/signature.html` and builds the real clients.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: draft pipeline with lease, retries and failure alerts`

### Task 6: Wiring: webhook, cron sweep, dashboard

**Files:**
- Modify: `api/webhooks/tavus.js` (replace the inline `generateProposalForSession` call with `processSession`, keeping the response's `proposal_generated` field true when the outcome isn't `failed`), `vercel.json`, `public/app.js:90,101`
- Create: `api/cron/sweep-drafts.js`

**Interfaces:**
- Consumes: `processSession`, `listSweepCandidates`.
- Produces: `GET /api/cron/sweep-drafts` returns 401 unless `Authorization: Bearer ${CRON_SECRET}`. Otherwise it runs `processSession` sequentially on up to 3 candidates and returns `{ processed: [{ conversation_id, outcome, reason }] }`.

- [ ] **Step 1: Implement the sweep endpoint.** In `vercel.json`, set `maxDuration: 300` for all three functions. Add `"crons": [{ "path": "/api/cron/sweep-drafts", "schedule": "*/15 * * * *" }]` only if Task 0 found Pro. On Hobby, the README's cron-job.org setup replaces it.
- [ ] **Step 2: Dashboard.**
  - Stop polling when status is `proposal_ready` or `draft_ready`.
  - Show `last_error` or `draft_skipped_reason` in the `activeMeta` line when set.
  - Add the new columns to `listRecentSessions`' SELECT.
- [ ] **Step 3: Verify locally** with `vercel dev`. `curl localhost:3000/api/cron/sweep-drafts` returns 401. With the bearer secret it returns 200 and `{"processed":[]}` (with `DRAFTS_START_AT` set to now).
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: run draft pipeline from webhook and 15-minute sweep`

### Task 7: Setup scripts, dry run and docs

**Files:**
- Create: `scripts/draft-dry-run.mjs` (`scripts/google-auth.mjs` is built in Task 3b)
- Modify: `.env.example`, `README.md`

**Interfaces:**
- `node --env-file=.env scripts/google-auth.mjs` starts a loopback server on `127.0.0.1` (random port) and prints the consent URL (`access_type=offline`, `prompt=consent`, the two scopes). It then exchanges the code and prints `GOOGLE_REFRESH_TOKEN=...`.
- `node --env-file=.env scripts/draft-dry-run.mjs <conversation_id>` runs matching, recipients and rendering against the live session using the real Calendar API if configured, otherwise a `--event <json-file>` fixture. It writes the HTML to the scratch path it prints and creates no draft.

- [ ] **Step 1: Implement the dry-run script.**
- [ ] **Step 2: Dry run** on `c0b7298006cce416` with the 2026-12-10 event fixture. Expected:
- To `eric.ezenwanne@commongroundbio.com`;
- an owner note at the top flagging it as an unconfirmed recipient (his real sending address is `ericezenwanne@`);
- a subject starting `Proposal draft: `;
- an HTML file with no raw field names in the summary.
- [ ] **Step 3: Docs.**
  - Add every env var from Global Constraints to `.env.example`.
  - Add a README "Gmail drafts setup" section covering: create the Google Cloud project "discovery-pal", enable the Gmail and Calendar APIs, set the consent screen to External and publish it "In production", create a Desktop OAuth client, run `google-auth.mjs`, create a Resend account and key, set the Vercel env vars, and set `DRAFTS_START_AT` to the deploy time.
  - Note the Vercel plan requirement: Hobby allows daily cron only. On Hobby, point cron-job.org at the endpoint with the bearer secret.
- [ ] **Step 4: Commit** `docs: Gmail draft setup and dry-run tooling`

### Task 8: Owner setup and deploy (needs the owner)

Not code. Each step needs the owner at a browser, or is outward-facing.

> Update: Resend was replaced by Gmail self-send (owner decision 2026-12-10: no paid APIs). Alerts are emailed from the owner's Gmail to itself; skip any Resend step below.
- [ ] **Step 1 (first, before any push):** Run `node --env-file=.env scripts/init-db.mjs` against production. The new code selects and writes the new columns (`attempts`, `gmail_draft_id`, `lease_token`, `alerted_at`, ...), so deploying before the migration breaks the dashboard (`/api/sessions`) and the webhooks. The migration is additive and safe to run on the old code.
- [ ] **Step 2:** Already done in Task 3b (Google project, OAuth client, consent as jeromekjerome@gmail.com). Re-run `google-auth.mjs` only if that token was revoked; leave both permission boxes ticked (the script refuses to print a token that is missing a scope).
- [ ] **Step 3:** The owner creates the Resend key.
- [ ] **Step 4:** Check the Vercel plan. Set the env vars in Vercel, including `DRAFTS_START_AT` = now and a fresh random `CRON_SECRET`.
- [ ] **Step 5:** With owner approval, and only after Step 1, push to `main` (Vercel deploys).
- [ ] **Step 6:** Verify:
  - The sweep endpoint returns 200 with the secret.
  - A test calendar event inviting `dewald-discovery@tavusinvite.com`, with a short call, produces a draft in Gmail drafts addressed to the other attendee.
  - The signature from `config/signature.html` appears at the bottom of that real draft (confirms `includeFiles` bundled it; Vercel logs show a `[pipeline] config/signature.html ...` warning if not).
  - cron-job.org: set the job's request timeout to its maximum and check its "disable after N failures" setting. The sweep can run for minutes (it stops starting sessions after 120s, but one in flight may run to 300s), so a short timeout would record false failures and may auto-disable the job. Confirm the job stays enabled after a sweep that processes a session.
  - Send the test draft from Gmail to an address you control and inspect the received message's headers. Check what the prospect sees: the `Message-ID` (`<discovery-pal-<id>@discovery-pal.app>`) and the `X-Discovery-Pal-Session` header, and whether Gmail keeps or rewrites them on send.
  - Revoking the token in Google account settings produces one alert email.
