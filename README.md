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
* **Zero-build vanilla JS dashboard + serverless functions:** Keeps cold starts fast and deployment friction low on Vercel (`60s` timeout on synthesis and webhook routes). *Trade-off:* Uses 4-second polling instead of WebSockets and ships without multi-tenant authentication in v1.

---

## Repository Structure

| Path | Role |
| :--- | :--- |
| `public/index.html`, `public/styles.css`, `public/app.js` | Session launcher, embedded video room, 4-stage objective tracker, ROI KPIs, and proposal viewer |
| `api/start-session.js` | Creates a Tavus PAL session with prospect context and signed callback URL |
| `api/sessions.js` | Lists recent sessions and fetches full telemetry/proposals by conversation ID |
| `api/generate-proposal.js` | Runs deterministic ROI + Claude Sonnet 5.5 proposal synthesis and persists results |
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

## Disclaimer

Financial figures, timelines, and scoping outputs generated by Discovery PAL are **indicative engineering estimates** for scoping purposes—not binding quotes, legal advice, or formal compliance certifications.

## Optional limits for a demo deployment

Each limit is a setting, off unless it is set, so a deployment without them behaves as before.

| Setting | Effect |
|---|---|
| `START_SESSION_TOKEN` | `POST /api/start-session` needs the header `x-start-token` with this value, or it answers 403 and calls nothing. It also enables `POST /api/end-session`, which ends a running conversation with the same header. The dashboard sends the token if it is in the tab's `sessionStorage` under `dpal_start_token`. |
| `MAX_CALL_SECONDS` | Tavus ends each conversation after this many seconds, 10 seconds after the participant leaves, or 60 seconds if nobody joins. |
| `REFUSE_MEETING_URL` | `true`: a `meetingUrl` in the request is refused, so the PAL joins only its own room. |

Whatever the settings, when Tavus refuses a new conversation because another one is already running on the account, `POST /api/start-session` answers 409 with a plain message instead of a generic Tavus error.
