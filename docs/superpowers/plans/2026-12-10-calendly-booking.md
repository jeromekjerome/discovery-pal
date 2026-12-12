# Calendly Booking → PAL Invite Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every upcoming "AI Workflow Discovery" Calendly booking on the owner's calendar gets the discovery PAL added as an attendee by the 15-minute sweep.

**Architecture:**
- A pure matcher (`lib/invite.js`) decides which calendar events are discovery bookings that lack the PAL.
- An orchestrator in the same file lists upcoming events through `lib/google.js`, patches the attendee list, and reports results.
- The existing cron handler runs it before draft processing, isolated from drafting.
- The OAuth scope moves from `calendar.readonly` to `calendar.events`.

**Tech Stack:** Node 24 ESM, `node:test`, plain `fetch` against Google Calendar REST v3, Vercel functions, Neon (`claimDailyAlert` only).

**Spec:** `docs/superpowers/specs/2026-12-10-calendly-booking-design.md`

## Global Constraints

- Calendly event type name: **"AI Workflow Discovery"**; 30 min; Google Meet; one-on-one; minimum notice ≥ 60 minutes; questions "Company" (required) and "What would you most like to automate?" (optional).
- Config: `DISCOVERY_EVENT_TYPE_NAME` (default `"AI Workflow Discovery"`) and `DISCOVERY_PAL_INVITE_EMAIL` (already set: `dewald-discovery@tavusinvite.com`).
- Lookahead window: now → now + 14 days. Never touch past, cancelled, or all-day events.
- PATCH sends **only** `attendees` (the full existing list plus the PAL) with `sendUpdates=all`. No other field may change.
- Idempotent: skip if the PAL is already an attendee (case-insensitive). Never add duplicates.
- No Calendly API, key or webhook in code.
- Invite step runs whenever `googleConfigured(env)` and `DISCOVERY_PAL_INVITE_EMAIL` are set, **independent of `DRAFTS_START_AT`**. An invite failure never blocks drafting, and vice versa.
- Missing write scope (`GoogleAuthError`):
  - log it;
  - alert at most once a day via `claimDailyAlert('calendar-write-scope')` + `sendAlert`;
  - no dashboard change.
- OAuth scopes become exactly `https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/calendar.events`.
- Owner-gated actions (ask first): test booking, re-authorization, push and deploy.

## Review Focus

1. **Non-Calendly event with the type name in its title** (for example "AI Workflow Discovery — prep"). It must NOT get the PAL. Require the Calendly marker found in Task 0. Test in Task 1.
2. **PAL already present with different casing or a displayName.** No second PAL is added and no PATCH is sent. Test in Task 1.
3. **Reschedule.** Calendly may update the same event or cancel it and create a new one. Either way, the active future event ends up with exactly one PAL. Covered by the Task 1 cancelled and already-present tests; the Task 5 live check confirms it.
4. **Booking whose attendees are only the owner** (invitee missing). Skip it, with no PATCH. Test in Task 1.
5. **One event's PATCH fails (500).** The other matching events in the same sweep are still invited; the count shows in `inviteErrors`. Test in Task 3.

---

### Task 0: Create the event type and capture a real booking (owner-assisted)

**Files:**
- Create: `tests/fixtures/calendly-event.json` (sanitized)
- Modify: this plan's Task 1 (fill in `CALENDLY_MARKER`)

- [ ] **Step 1:** In the owner's Chrome, signed in to Calendly as jwd@jwd.nyc, create the event type with the Global Constraints values. Copy its booking link for the owner.
- [ ] **Step 2 (ask owner first):** Book one slot at least 2 hours ahead, using the invitee address the owner approves. Answer "Company" with `Test Co`.
- [ ] **Step 3:** Read the event back with `createGoogleClient().listEventsAround(<booking start>, 5)`. Record:
  - `summary` format;
  - the Calendly marker in `description` (a stable substring such as `calendly.com`);
  - the `attendees` entries, including `self` and `organizer`;
  - `conferenceData`.
- [ ] **Step 4:** Save a sanitized copy as the fixture: replace the invitee email with `prospect@example.com`, and the Meet code and event id with fakes. Write the marker in Task 1, Step 3.
- [ ] **Step 5:** If the invitee is not in `attendees`, stop and update the spec (Goal 5) before Task 1.
- [ ] **Step 6:** Commit `test: add sanitized Calendly booking fixture`.

### Task 1: Matcher (`lib/invite.js`, pure)

**Files:** Create `lib/invite.js`, `tests/invite.test.js`

**Interfaces — Produces:**
- `isDiscoveryBooking(event, { eventTypeName, palEmail, now: Date, lookaheadDays = 14 }) -> boolean`. True only if all of these hold:
  - `status !== 'cancelled'`;
  - `start.dateTime` exists, is ≥ now and ≤ now + lookaheadDays;
  - the description's `Event Name` line equals `eventTypeName` (Calendly's summary is "<invitee> and <host>", it does not carry the type name — Task 0 finding);
  - `description` includes `CALENDLY_MARKER` = `calendly.com/cancellations/`;
  - `conferenceData` exists;
  - there's ≥ 1 attendee that is not `self`, not `resource`, and not `palEmail`.
- `hasPal(event, palEmail) -> boolean`: case-insensitive check on `attendees[].email`.
- `attendeesWithPal(event, palEmail) -> Array`: the existing attendees unchanged plus `{ email: palEmail }`.

- [ ] **Step 1: Tests** in `tests/invite.test.js`, using the Task 0 fixture as the base event:
  - `isDiscoveryBooking(fixture)` → true when `now` is 1 hour before start.
  - false when `status:'cancelled'`.
  - false when start is in the past.
  - false when start is more than 14 days out.
  - false for an all-day event (`start.date` only).
  - false when the description's Event Name line is a different type (or only the summary has the type name).
  - false when the description lacks the marker (Review Focus 1).
  - false without `conferenceData`.
  - false when the only attendees are self plus the PAL (Review Focus 4).
  - `hasPal` is true for `DEWALD-Discovery@TavusInvite.com` with a displayName (Review Focus 2).
  - `attendeesWithPal(fixture).length === fixture.attendees.length + 1`, and existing entries are deep-equal, unchanged.
- [ ] **Step 2:** Run `node --test tests/invite.test.js`. Expect FAIL (module missing).
- [ ] **Step 3:** Implement, with `const CALENDLY_MARKER = 'calendly.com/cancellations/'`.
- [ ] **Step 4:** Run `npm test`. Expect all to pass.
- [ ] **Step 5:** Commit `feat: match Calendly discovery bookings that need the PAL`.

### Task 2: Google client calendar write + scope

**Files:** Modify `lib/google.js`, `scripts/google-auth.mjs`, `tests/google.test.js`

**Interfaces — Produces** (on the `createGoogleClient` object):
- `listUpcomingEvents(from: Date, days: number) -> Array`: `events.list` with `timeMin=from`, `timeMax=from+days`, `singleEvents=true`, `orderBy=startTime`, `maxResults=100`.
- `patchEventAttendees(eventId: string, attendees: Array) -> object`: `PATCH ${CAL_URL}/${encodeURIComponent(eventId)}?sendUpdates=all` with body `{"attendees": attendees}` exactly. Uses the existing `api()`, so a 403 for insufficient scope throws `GoogleAuthError`.

- [ ] **Step 1: Tests:**
  - `patchEventAttendees` sends method `PATCH`, a URL ending `?sendUpdates=all`, and a body whose only key is `attendees`.
  - The event id is URL-encoded.
  - A 403 body containing `insufficient` scope text rejects with `GoogleAuthError`.
  - `listUpcomingEvents` query carries `timeMin`/`timeMax` 14 days apart and `singleEvents=true`.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement both methods. In `scripts/google-auth.mjs`, set `SCOPES` to the Global Constraints value and update its granted-scope check to require `calendar.events`.
- [ ] **Step 4:** Run `npm test`. Expect all to pass.
- [ ] **Step 5:** Commit `feat: calendar write access for adding the PAL`.

### Task 3: Orchestrator

**Files:** Modify `lib/invite.js`, `tests/invite.test.js`

**Interfaces:**
- Consumes Task 1 functions, Task 2 client methods, and `claimDailyAlert(key) -> boolean` (lib/db.js).
- Consumes `sendAlert({subject,text},{google,env})` (lib/alert.js).
- **Produces:** `inviteUpcoming({ google, env, now = () => new Date(), claimDailyAlert, alert }) -> Promise<{ invited: string[], skipped: number, inviteErrors: number, scopeMissing: boolean }>`. Never throws.

- [ ] **Step 1: Tests** with a fake google:
  - Two matching events without the PAL → two PATCH calls, `invited` holds both ids.
  - A matching event already with the PAL → no PATCH (Review Focus 2/3).
  - A non-matching event → no PATCH.
  - The first PATCH rejects with `Error('500')` → the second is still patched; `inviteErrors === 1` (Review Focus 5).
  - A PATCH rejecting with `GoogleAuthError` → `scopeMissing: true`; `claimDailyAlert('calendar-write-scope')` is called; `alert` is called only when the claim returns true. No further PATCHes are attempted that run.
  - `env.DISCOVERY_PAL_INVITE_EMAIL` missing → returns `{invited:[],skipped:0,inviteErrors:0,scopeMissing:false}` without calling google.
  - `DISCOVERY_EVENT_TYPE_NAME` overrides the default.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement. Alert subject: `Calendar write access missing: PAL not added to bookings`. The text says to re-run `node --env-file=.env scripts/google-auth.mjs` and update `GOOGLE_REFRESH_TOKEN` in `.env` and Vercel.
- [ ] **Step 4:** Run `npm test`. Expect all to pass.
- [ ] **Step 5:** Commit `feat: add the PAL to upcoming discovery bookings`.

### Task 4: Sweep wiring + docs

**Files:** Modify `api/cron/sweep-drafts.js`, `tests/sweep-endpoint.test.js`, `README.md`, `.env.example`

**Interfaces:** Consumes `inviteUpcoming`. `createSweepHandler` gains the option `invite = defaultInvite`. `defaultInvite` builds `{google, env, claimDailyAlert, alert}` from `defaultDeps()`, or returns null when Google isn't configured.

- [ ] **Step 1: Tests:**
  - With `DRAFTS_START_AT` unset, an authorized request still calls `invite` once, and the response includes `invites` while `processed` is `[]`.
  - `invite` rejecting does not prevent draft processing, and the response has `invites: { error: <message> }`.
  - An unauthorized request does not call `invite`.
  - The response shape when everything is set is `{ invites, processed, deferred, alerted }`.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:**
  - Call `invite` right after the auth check, wrapped in try/catch.
  - Then the existing `DRAFTS_START_AT` logic, whose early return now includes `invites`.
  - The invite step counts against the same `BUDGET_MS`.
  - README: a "Calendly booking" section (event type, booking link, minimum notice, re-auth after deploy). Add `DISCOVERY_EVENT_TYPE_NAME` to `.env.example`.
- [ ] **Step 4:** Run `npm test`. Expect all to pass.
- [ ] **Step 5:** Commit `feat: run PAL invites in the 15-minute sweep`.

### Task 5: Deploy and live verification (owner-gated)

- [ ] **Step 1 (owner OK):** Merge to `main`, push, and run `vercel deploy --prod --yes`. The project isn't git-connected.
- [ ] **Step 2:** Call the sweep with the `CRON_SECRET` bearer. Expect `invites.scopeMissing: true` on the old token. That proves isolation, and `processed` still works.
- [ ] **Step 3 (owner):** Run `node --env-file=.env scripts/google-auth.mjs` in their own terminal, click Allow, and paste the new `GOOGLE_REFRESH_TOKEN` into `.env`.
- [ ] **Step 4:** Update the Vercel value from `.env` without printing it, verify it matches, and redeploy.
- [ ] **Step 5:** Call the sweep. Expect the Task 0 test booking id in `invites.invited`. Then:
  - Read the event back: there's exactly one PAL attendee, and the other fields are unchanged versus the Task 0 snapshot.
  - Call the sweep again: `invited` is empty.
- [ ] **Step 6 (owner):** Reschedule the test booking. Confirm after the next sweep that the active event has exactly one PAL.
- [ ] **Step 7 (owner):** Cancel the test booking **before its start time**. Otherwise the PAL joins the Meet and auto-drafts writes a proposal. Report, and record results in the ledger.
