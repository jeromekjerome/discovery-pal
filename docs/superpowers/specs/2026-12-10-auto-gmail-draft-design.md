# Automatic Gmail proposal draft — design

Date: 2026-12-10
Status: Draft, awaiting approval (owner answers from 2026-12-10 folded in)

## Where this fits

Project 1 of 3 in the sales pipeline the owner described:

1. Prospect agrees to a discovery call.
2. Booking via Calendly → Google Meet with the discovery PAL invited. (Project 2: Calendly API.)
3. Discovery call: PAL interviews, owner moderates.
4. **Indicative proposal → owner's Gmail drafts, addressed to prospect. (This project.)**
5. Owner reviews and sends.
6. Review call with a second PAL: walk through the proposal, get a go-ahead. (Project 3.)
7. Firm-cost proposal → owner's Gmail drafts, addressed to prospect. (Project 3.)

Build this project so projects 2 and 3 can reuse its Google access, draft creation, recipient resolution and failure alerts.

## Why

Today a discovery call ends, the proposal is (sometimes) generated, and it sits in Neon until someone asks for it. On 2026-12-10 the call with Eric ended at 14:19 UTC, the auto-proposal failed silently, and the prospect had been promised the draft "right after we hop off this call." The owner wants every completed call to produce a proposal that shows up in their Gmail as a draft addressed to the prospect, ready to review and send, with no manual step.

## Goals

- After each real discovery call, a Gmail draft exists in the owner's mailbox containing the client-ready proposal, addressed to the prospect.
- Failures (generation timeout, Gmail API error) are retried automatically until they succeed; nothing silently dies.
- Exactly one draft per real call, no matter how many times webhooks retry or the sweep runs.

## Non-goals

- Sending the email. The owner always reviews and sends manually.
- Editing or regenerating a draft once it exists (a later `force` regeneration does not touch Gmail).
- Notifications other than the draft itself and the failure alert below (no Slack, no SMS, no "draft ready" email).
- Booking automation and the review call (projects 2 and 3).
- Backfill: sessions before deploy get no drafts (Eric's was drafted by hand).
- Fixing why Tavus creates two conversations per call (tracked separately; this design only filters the empty one out).

## Anti-goals (would be a failure even if it works)

- A draft is ever sent automatically.
- The owner's inbox fills with junk drafts from empty/duplicate sessions or retries.
- A draft goes to a wrong recipient (e.g. a guessed or garbled address presented as confirmed).
- Client-facing text shows raw field names (`annual_labor_savings_usd of 153790`) or negative ROI from a $0 rate (the latter fixed in 4166ac4).

## Constraints and facts found

- Vercel serverless, Node ESM, no Google libraries installed. `vercel.json` caps `api/webhooks/tavus.js` and `api/generate-proposal.js` at 60s. Proposal generation (Claude, 4096 max tokens, ~67-line transcript) likely exceeded 60s on 2026-12-10, which is the most probable cause of the silent failure; confirm in Vercel logs during build.
- Each call currently produces two Tavus conversations ~50ms apart. One gets the real objectives and transcript; the other has `objectives = {}` and a ~6-line transcript.
- Prospect email is captured only in objective `04_scope_and_handoff.prospect_email`. Calls hit the 20-minute `max_call_duration` cap (demo limits, commit b1aa17f) and often never reach stage 4. When captured it can be garbled by speech-to-text.
- Tavus webhook payloads carry no attendee data. Calls are started by inviting `<username>@tavusinvite.com` to a Google Calendar event, so the calendar event holds the real attendee emails.
- Owner's Gmail/Calendar account: jeromekjerome@gmail.com, a personal (non-Workspace) Gmail. It organized the 2026-12-10 invite. The discovery PAL attends as `dewald-discovery@tavusinvite.com`. A second PAL, `brooklyn-winery-client@tavusinvite.com`, exists for role-play and must never match.
- The 2026-12-10 invite also listed `boardy@boardy.ai` (an AI intro agent) and spelled the prospect `eric.ezenwanne@` while his own mail comes from `ericezenwanne@`. Calendar attendee lists contain bots and can contain wrong addresses.
- The owner has a Google Cloud account but no project for this app. `gmail.compose` is a restricted scope: an OAuth app left in "Testing" issues refresh tokens that expire after 7 days, so the app must be set to "In production" (unverified is fine for a single user; one warning screen at consent).

## Approaches considered

1. **Inline + 15-minute sweep (chosen).** Webhook generates the proposal and creates the draft immediately; a scheduled sweep retries any session missing a proposal or a draft. Recovers from timeouts and API errors without the owner noticing. Cost: needs a scheduler that runs every 15 minutes (Vercel Pro cron, or an external scheduler on Hobby).
2. Inline only. Simpler, but the 2026-12-10 failure mode would still drop drafts silently.
3. External automation (n8n) watching the database. No app code, but a second system to maintain and retry logic outside the repo.

Owner picked option 1.

## Decided design

### Google access
- New Google Cloud project "discovery-pal" in the owner's existing account; Gmail API and Calendar API enabled; OAuth consent screen External, published "In production"; OAuth client of type Desktop (for the local consent script). Setup steps documented in the README.
- One-time OAuth consent for the owner's Google account with scopes `gmail.compose` and `calendar.readonly`, run by a local script (`scripts/google-auth.mjs`) that prints a refresh token.
- Stored in Vercel env: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`. If any are missing, drafting is skipped and logged (the proposal pipeline still works).
- Gmail and Calendar REST called with `fetch` (no new dependency); access token minted from the refresh token per invocation.

### Which sessions get a draft
A session gets a draft only when all of these hold (owner decision: only real calendar-booked prospect calls):
- it has a transcript and at least one completed objective (filters out the empty duplicate conversation);
- a matching calendar event exists: an event on the owner's primary calendar with `dewald-discovery@tavusinvite.com` (env `DISCOVERY_PAL_INVITE_EMAIL`) as an attendee, starting within ±30 minutes of the session's `created_at`;
- the session was created after the deploy cutoff (env `DRAFTS_START_AT`), so there is no backfill.
Dashboard-started calls, role-play PAL calls and test-script sessions have no matching event and are skipped. The matched calendar event id is stored on the session (`calendar_event_id`); one event yields at most one draft, even if Tavus produced two conversations for it.

### Recipient resolution
- To: the matched event's attendees, minus excluded addresses: the owner, anything `@tavusinvite.com`, and the list in env `DRAFT_EXCLUDE_EMAILS` (initially `boardy@boardy.ai`). Multiple remaining attendees all go in To.
- If `prospect_email` from objective 4 is a valid address that differs from every To address, the draft's first line (a note to the owner, to be deleted before sending) says so, quoting both.
- If no attendees remain after exclusion: the draft is still created with an empty To and the subject prefixed `[ADD RECIPIENT] `.

### Draft content
- Subject: `Proposal draft: <proposal title, shortened>`.
- HTML body rendered from `proposal_json` + `roi_metrics` (not from the Markdown): greeting by first name when known, one-line intro, executive summary, ROI table, current state, architecture, roadmap, risks, next steps, "Best," then the owner's signature.
- Signature (builder's call, approved via this doc): stored as `config/signature.html` in the repo and appended to the body. Drafts created through the API get no automatic signature, and reading it from Gmail would need an extra scope.
- The Claude system prompt is changed so the executive summary references the ROI in plain business language and never emits raw field names.
- Same indicative-estimate disclaimer as the Markdown proposal.

### Idempotency and state
- New columns on `discovery_sessions`: `calendar_event_id TEXT`, `gmail_draft_id TEXT`, `draft_recipient TEXT`, `attempts INT DEFAULT 0`, `last_error TEXT`, `lease_until TIMESTAMPTZ`, `alerted_at TIMESTAMPTZ`. Added by `scripts/init-db.mjs` with `ADD COLUMN IF NOT EXISTS`. Unique partial index on `calendar_event_id` where `gmail_draft_id IS NOT NULL`.
- One attempt counter covers both proposal generation and draft creation (builder's call: stops a session whose generation keeps failing from paying for Claude every 15 minutes for a week).
- Each run takes a lease: `UPDATE ... SET lease_until = NOW() + interval '5 minutes', attempts = attempts + 1 WHERE (lease_until IS NULL OR lease_until < NOW()) AND gmail_draft_id IS NULL RETURNING`. Only the lease holder proceeds.
- Every draft carries a custom header `X-Discovery-Pal-Session: <conversation_id>`. Before creating a draft, the run searches existing drafts for that session id; if one exists (a crash after creation but before saving the id), it adopts that draft id instead of creating another.
- Session status gains `draft_ready` after `proposal_ready`.

### Triggers
- Inline: in `api/webhooks/tavus.js` on `application.transcription_ready`, after proposal generation, create the draft. `maxDuration` raised to 300s for the webhook and generate endpoints.
- Sweep: new `api/cron/sweep-drafts.js`, every 15 minutes, protected by `CRON_SECRET` (Vercel cron bearer header). Picks draftable sessions from the last 7 days with no proposal or no draft and fewer than 5 attempts, oldest first, processes up to 3 per run.
- After 5 failed attempts the session is left alone with `last_error` set, and shown in the existing session list in the UI.

### Failure alerts (owner decision: email notification)
- The owner gets an email when (a) a session exhausts its 5 attempts, or (b) Google access fails (refresh token revoked or expired, `invalid_grant`). At most one email per session for (a), stamped in `alerted_at`; at most one per day for (b).
- Sent through Resend (builder's call), not Gmail: when the Google login is the thing that broke, Gmail can't deliver the alert. Env: `RESEND_API_KEY`, `ALERT_EMAIL_TO` (owner's address). Free tier is enough at this volume. If `RESEND_API_KEY` is unset, alerts fall back to console logs only.
- Alert body: which session, prospect if known, the error, and the one action to take (re-run `scripts/google-auth.mjs`, or trigger `/api/generate-proposal` by hand).

## Left to the builder

- Exact HTML/CSS of the email body (keep it simple, inline styles, table for ROI).
- Module layout (suggested: `lib/google.js` for token + REST, `lib/draft.js` for recipient resolution and rendering).
- Whether the scheduler is Vercel cron or an external caller (check the Vercel plan; Hobby allows daily cron only, in which case use an external scheduler hitting the same endpoint with the secret).
- Tests: extend `scripts/test-proposal.mjs` or add a script that exercises recipient resolution and rendering without calling Gmail.
