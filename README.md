# Discovery PAL

**Live App:** [https://discovery-pal.vercel.app](https://discovery-pal.vercel.app)

Discovery PAL turns live workflow discovery calls into structured scoping telemetry, deterministic ROI models, and client-ready technical proposals. Built with Node.js, Vercel Serverless Functions, Neon Postgres, Tavus PAL (Raven-2 screen perception + Conferencing Layer), and Anthropic Claude Sonnet 5.5.

---

## Why Discovery PAL Exists

Most AI scoping breaks down between the call and the proposal:

1. **Discovery is inconsistent:** Architects ask ad-hoc questions and miss key inputs like weekly hours, manual handoffs, or compliance constraints.
2. **LLMs hallucinate math:** Asking a generative model to calculate labor savings, build estimates, payback months, and ROI percentage produces inconsistent numbers across runs.
3. **Scope guardrails get missed:** Sales or discovery calls can drift into binding pricing or unverified compliance claims unless guarded explicitly.

Discovery PAL separates **structured capture** (Tavus PAL + 4-stage objectives + Raven-2 screen perception + guardrails), **deterministic financial calculation** (`lib/roi.js`), and **schema-constrained narrative synthesis** (`lib/proposal.js` via Claude Sonnet 5.5).

---

## Architecture at a Glance

```text
Dashboard / Calendar Invite (dewald-discovery@tavusinvite.com)
        │
        ▼
api/start-session.js ──► Tavus Conversations API (Raven-2 + Conferencing)
        │
        ▼  Signed / Token-Auth Webhooks (deduped by event_id)
api/webhooks/{tavus,objectives,guardrails}.js
        │
        ▼
Neon Postgres (discovery_sessions, webhook_events)
        │
        ▼  On transcription_ready (or on-demand via /api/generate-proposal)
lib/roi.js (Deterministic Math) + lib/proposal.js (Claude Sonnet 5.5)
        │
        ▼
Client-Ready Markdown Proposal + ROI Telemetry (public/)
```

### Key Design Choices & Trade-Offs

* **Deterministic ROI outside the LLM (`lib/roi.js`):** Financial metrics—annual manual hours, hours saved, labor savings, complexity tier, build estimate, monthly run cost, net savings, payback period, and Year-1 ROI—are computed in pure JavaScript and rendered directly into Markdown tables rather than calculated by Claude. *Trade-off:* Requires clean objective extraction and a strict JSON schema from Claude for narrative sections, in exchange for repeatable math and lower token latency.
* **Raven-2 screen perception (`layers.perception`):** Captures software tools, document formats, and manual copy-paste handoffs visible during screen shares rather than relying solely on verbal descriptions. *Trade-off:* Higher video session cost than audio-only bots, offset by higher scoping accuracy.
* **Idempotent webhook ingestion (`lib/webhook-auth.js`, `lib/db.js`):** Verifies Tavus HMAC signatures on lifecycle events, validates tokens on objective/guardrail callbacks, and deduplicates events in Neon Postgres so retries do not corrupt state or re-run synthesis. *Trade-off:* Adds webhook plumbing upfront, preventing duplicate proposals and lost telemetry under retries.
* **Zero-build vanilla JS dashboard + serverless functions:** Keeps cold starts fast and deployment friction low on Vercel (`300s` max duration on synthesis, webhook and sweep routes). *Trade-off:* Uses 4-second polling instead of WebSockets and ships without multi-tenant authentication in v1.

---

## Repository Structure

| Path | Role |
| :--- | :--- |
| `public/index.html`, `public/styles.css`, `public/app.js` | Session launcher, embedded video room, 4-stage objective tracker, ROI KPIs, and proposal viewer |
| `api/start-session.js` | Creates a Tavus PAL session with prospect context and signed callback URL |
| `api/sessions.js` | Owner-only (`x-start-token`): lists recent sessions and fetches full telemetry/proposals by conversation ID |
| `api/generate-proposal.js` | Owner-only (`x-start-token`): runs deterministic ROI + Claude Sonnet 5.5 proposal synthesis and persists results |
| `api/webhooks/tavus.js` | Handles HMAC-verified lifecycle callbacks, perception analysis, and auto-synthesis on `transcription_ready` |
| `api/webhooks/objectives.js` | Captures structured variables across the 4 discovery stages |
| `api/webhooks/guardrails.js` | Records guardrail triggers during live discovery calls |
| `lib/roi.js` | Deterministic ROI and complexity-tier calculation engine |
| `lib/proposal.js` | Anthropic Claude Sonnet 5.5 synthesis and Markdown proposal renderer |
| `lib/db.js` & `lib/webhook-auth.js` | Neon Postgres schema/queries, idempotency checks, and signature/token verification |
| `scripts/test-proposal.mjs` | Local verification harness for ROI math and Claude proposal generation |
| `scripts/sync-tavus-webhooks.mjs` | Syncs production webhook URLs and secrets to the Tavus PAL, objectives, and guardrails |
| `scripts/enable-conferencing.mjs` | Provisions the `@tavusinvite.com` conferencing email and organizer allowlist |

---

## Local Setup & Verification

1. **Install dependencies:**
   ```bash
   npm install
   ```
2. **Configure `.env`:**
   ```env
   DATABASE_URL=
   DATABASE_URL_UNPOOLED=
   TAVUS_API_KEY=
   TAVUS_PAL_ID=
   TAVUS_OBJECTIVES_ID=
   TAVUS_GUARDRAIL_IDS=
   TAVUS_CALLBACK_SECRET=
   WEBHOOK_TOKEN=
   ANTHROPIC_API_KEY=
   ANTHROPIC_MODEL=claude-sonnet-4-5 # or your configured Claude model ID
   APP_BASE_URL=https://discovery-pal.vercel.app
   ```
3. **Run the proposal & ROI test harness:**
   ```bash
   node scripts/test-proposal.mjs
   ```

---

## Gmail drafts setup

After each calendar-booked discovery call, Discovery PAL creates an unsent Gmail draft with the proposal. It never sends anything. The Tavus webhook triggers it, and a sweep endpoint retries anything missed.

1. **Google Cloud:** create a project named `discovery-pal` and enable the Gmail API and the Google Calendar API.
2. **Consent screen:** set the user type to External and publish it **In production**. In Testing mode refresh tokens expire after 7 days. Expect a one-time "Google hasn't verified this app" warning at consent; choose Advanced, then continue.
3. **OAuth client:** create a Desktop app OAuth client. Put its ID and secret in `.env` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
4. **Refresh token:** run `node --env-file=.env scripts/google-auth.mjs`, open the printed URL, approve with both permission boxes ticked, and copy the printed `GOOGLE_REFRESH_TOKEN=...`. The scopes are `gmail.compose` and `calendar.events` only (calendar write access is needed to add the PAL to Calendly bookings); the script refuses to print a token that is missing either.
5. **Alerts:** failure alerts are emailed from your Gmail to itself using the same Google sign-in, so no extra service is needed.
6. **Database (do this first, before any push or deploy):** run `node --env-file=.env scripts/init-db.mjs` against production. The migration is additive and safe for the running code, but the new code reads and writes the new columns, so deploying first breaks the dashboard and the webhooks.
7. **Vercel env vars:** set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `DISCOVERY_PAL_INVITE_EMAIL`, `DRAFT_EXCLUDE_EMAILS`, `CRON_SECRET`, and `DRAFTS_START_AT`. Set `DRAFTS_START_AT` to the deploy time as an ISO timestamp (for example `2026-12-10T15:00:00Z`); sessions created earlier are never drafted.
8. **Deploy:** only after step 6, push to `main` (Vercel deploys). `vercel.json` bundles `config/` (the email signature) with the webhook and sweep functions.
9. **Sweep schedule:** the Hobby plan only allows a daily Vercel cron, so there is no Vercel cron for this. Create a free job at cron-job.org that calls `https://<APP_BASE_URL>/api/cron/sweep-drafts` every 15 minutes with the header `Authorization: Bearer <CRON_SECRET>` (GET or POST). A sweep can take minutes: it stops starting new sessions after 120 seconds (reported as `deferred` and picked up by the next run), but a session already running may take up to the 300-second limit. Set the job's request timeout to the maximum and check its auto-disable-on-failure setting. The sweep also emails the retry-limit alert for sessions whose last attempt was cut off before it could alert (reported as `alerted`).
10. **Verify:** confirm a real draft for a test call is addressed to the other attendee and ends with your signature, and send one to yourself to check the headers the recipient receives.

### Calendly booking

Prospects book through one Calendly link: **https://calendly.com/jwd-jwd/ai-workflow-discovery** (event type "AI Workflow Discovery": 30 min, Google Meet, one-on-one; questions "Company" (required) and "What would you most like to automate?"). Calendly adds the booking to the owner's Google Calendar; it cannot add a fixed extra guest itself.

Every 15-minute sweep then adds the discovery PAL (`DISCOVERY_PAL_INVITE_EMAIL`) as an attendee to each upcoming booking of that type in the next 14 days that lacks it, with `sendUpdates=all` so the PAL gets its invitation (the prospect gets one "updated invitation" email). Only the attendee list changes. It runs whenever Google is configured and `DISCOVERY_PAL_INVITE_EMAIL` is set, even if `DRAFTS_START_AT` is not; the sweep reports it as `invites: { invited, skipped, inviteErrors, scopeMissing }`.

- **Which events:** Calendly titles events "<invitee> and <host>", so a booking is recognised by its description: it must contain a Calendly cancellation link and an `Event Name` line equal to `DISCOVERY_EVENT_TYPE_NAME` (default `AI Workflow Discovery`). Hand-made events, other event types, cancelled, all-day and already-started events are never touched.
- **Minimum notice:** keep Calendly's minimum scheduling notice at 60 minutes or more, so a sweep always runs before the call starts.
- **Prospect research:** at the end of each sweep, in whatever time drafting left (no new research after 220 s, at most 60 s each), every upcoming discovery and AI Proposal Review booking is researched once, soonest call first: Claude (`RESEARCH_MODEL`, default `claude-opus-5-5`) reads the prospect's company website and runs up to 3 web searches, and the brief is stored in `prospect_research`. At most 25 runs a day; past that the sweep emails one "research paused" alert a day and calls go ahead without a brief. A closing booking reuses a discovery brief under the same email from the last 60 days. The discovery PAL fetches the brief with its `lookup_prospect_brief` tool (`/api/tools/lookup-prospect`); the closer gets it, plus the Call 1 answers, inside `lookup_deal`'s brief. Research is labelled unverified and is only used to choose questions; what the prospect typed when booking is passed as theirs. To add the tool, prompt line and short greeting to the existing discovery PAL in place: `node --env-file=.env scripts/update-discovery-pal.mjs` (dry run), then again with `--apply`.
- **After deploying this code:** re-run `node --env-file=.env scripts/google-auth.mjs`, then put the new `GOOGLE_REFRESH_TOKEN` in `.env` and Vercel and redeploy. Until then the sweep reports `scopeMissing: true`, emails one alert a day, and drafting keeps working.

### Dry run

Preview what the pipeline would draft for an existing session, without creating a draft, generating a proposal or writing to the database:

```bash
node --env-file=.env scripts/draft-dry-run.mjs <conversation_id> [--event <json-file>]
```

It uses the real Calendar API when Google is configured, or the given event fixture. It prints the recipient, subject and owner notes, and writes the HTML to `discovery-pal-dry-run-<id>.html` in your temp directory. The session must already have a stored proposal.

---

## Disclaimer

Financial figures, timelines, and scoping outputs generated by Discovery PAL are **indicative engineering estimates** for scoping purposes—not binding quotes, legal advice, or formal compliance certifications.

## Optional limits for a demo deployment

Each limit is a setting, off unless it is set. `START_SESSION_TOKEN` is also the owner token: `/api/sessions`, `/api/generate-proposal` and `/api/deals` refuse every request without it, so the dashboard's session list needs it set.

| Setting | Effect |
|---|---|
| `START_SESSION_TOKEN` | `POST /api/start-session` needs the header `x-start-token` with this value, or it answers 403 and calls nothing. It also enables `POST /api/end-session`, which ends a running conversation with the same header. The dashboard asks for the token once per tab and keeps it in `sessionStorage` under `dpal_start_token`. |
| `MAX_CALL_SECONDS` | Tavus ends each conversation after this many seconds, 10 seconds after the participant leaves, or 60 seconds if nobody joins. |
| `REFUSE_MEETING_URL` | `true`: a `meetingUrl` in the request is refused, so the PAL joins only its own room. |

Whatever the settings, when Tavus refuses a new conversation because another one is already running on the account, `POST /api/start-session` answers 409 with a plain message instead of a generic Tavus error.
