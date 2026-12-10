# Calendly booking → PAL on the invite (project 2 of the sales pipeline)

## Intent

The owner sends prospects one Calendly link. When a prospect books, the call must become a Google Meet that the owner and the discovery PAL both join, with no manual invite editing. The prospect's real, self-typed email then reaches the auto-drafted proposal (project 1), so drafts are addressed correctly without the "unconfirmed recipient" note.

Pipeline context (owner's vision): booking → discovery PAL call → indicative proposal draft (live) → closing PAL call, allowed only when a proposal exists → firm proposal draft → Stripe draft invoice. This project is only the booking step.

## Facts established

- Calendly account: jwd@jwd.nyc, **Standard** plan (already paid). Its calendar connection is **jeromekjerome@gmail.com**: it checks that calendar for conflicts and **adds booked events to it**. This is the same calendar auto-drafts reads.
- Existing event types: "Brief check, back in 48 hours" (15 min), "Consultation" (30 min), "30 Minute Meeting" (30 min). All are Google Meet, one-on-one, Mon–Sun 5 am–8 pm.
- The discovery PAL joins a Meet when `dewald-discovery@tavusinvite.com` is an attendee of the calendar event that the owner's Gmail organizes. That's how every past call ran, using manual invites.
- Calendly cannot add a fixed extra guest to bookings.
- The PAL ends calls at 20 minutes (`max_call_duration`).
- Google OAuth today: `gmail.compose` + `calendar.readonly`. Adding attendees needs a calendar write scope.
- Vercel Hobby: there is no exact-time scheduler. A 15-minute external sweep (cron-job.org → `/api/cron/sweep-drafts`) already runs.

## Goals

1. A new Calendly event type, **"AI Workflow Discovery"**:
   - 30 minutes, Google Meet, one-on-one;
   - minimum scheduling notice of at least 60 minutes;
   - two booking questions: "Company" (required) and "What would you most like to automate?" (optional).
2. Every booked "AI Workflow Discovery" event on the owner's primary calendar gets the PAL added as an attendee before it starts, automatically.
3. Only that event type gets the PAL. Other bookings and ordinary meetings are untouched.
4. Rescheduled bookings keep the PAL, and cancelled bookings are left alone.
5. Auto-drafts addresses the draft to the invitee who booked.

## Non-goals

- A Calendly API key, Calendly webhooks or any Calendly integration in code. The calendar is the only interface.
- Starting the PAL at an exact time via the Tavus API.
- Passing booking answers into the PAL's live conversation. Invite-joined conversations are created by Tavus, not by us; revisit if Tavus supports context for them.
- Stopping the PAL from joining meetings the owner invites it to by hand, such as the weekly coaching session.
- The closing PAL, and Stripe.

## Anti-goals

- The app adding the PAL to any event that is not an "AI Workflow Discovery" booking.
- The app changing anything else on an event: time, title, description, other guests, or the Meet link.
- Duplicate PAL attendees, or repeated "updated invitation" emails to the prospect on every sweep.

## Approaches considered

- **A. Sweep-based (chosen by owner).** Each 15-minute sweep lists upcoming events on the primary calendar, picks "AI Workflow Discovery" bookings that lack the PAL, and adds it. Trade-off: up to 15 minutes' delay, which the ≥60-minute minimum notice covers. Nothing new to pay for or secure.
- **B. Calendly webhook.** Instant, but adds a Calendly token, webhook subscription and signature verification for speed the minimum notice already makes unnecessary.
- **C. Tavus starts the PAL into the Meet at start time.** Rejected: there's no exact-time scheduler on Hobby, and it would bypass the proven invite path.

## Design (decided)

- **Event identification:**
  - The event is on the primary calendar, starts in the future within the lookahead window (next 14 days), and `status != cancelled`.
  - Its title matches the Calendly event-type name. Calendly's default title format is "<Event name> between <host> and <invitee>"; verify the real format with the first test booking.
  - It has a Google Meet conference.
  - It has at least one external attendee that isn't the owner, the PAL, or an excluded address.
  - Calendly is the creator. Check `description` contains a calendly.com link, or another marker found on the test booking.
  - Name the type in config: `DISCOVERY_EVENT_TYPE_NAME`, default "AI Workflow Discovery".
- **Add the PAL:**
  - `PATCH events/{id}` with the full existing `attendees` list plus `{email: DISCOVERY_PAL_INVITE_EMAIL}`.
  - Use `sendUpdates=all`. The PAL learns of the meeting by its invitation email, so the PAL's address must receive one. Consequence: the prospect gets one "updated invitation" email showing the added guest. Accepted.
  - Skip the event if the PAL is already present, which makes the step idempotent across sweeps.
  - Send only the attendees field (PATCH semantics); never touch other fields.
- **OAuth scope:**
  - Replace `calendar.readonly` with `https://www.googleapis.com/auth/calendar.events`, plus `gmail.compose` unchanged.
  - Update `scripts/google-auth.mjs` and its scope check, then re-run it once: the owner clicks Allow and updates the token in `.env` and Vercel.
  - Code must treat a missing write scope as a config problem: log, show it on the dashboard and alert once a day. It must not crash the sweep or block draft processing.
- **Sweep wiring:**
  - The invite step runs in the existing `/api/cron/sweep-drafts` handler, before draft processing, inside the same time budget.
  - Its failure never blocks drafting, and vice versa.
  - Report `{invited: [eventIds], inviteErrors: n}` in the sweep response.
- **Recipient:** no change is needed in auto-drafts. `resolveRecipients` already takes event attendees, and a Calendly invitee is an attendee with their typed email.
- **Calendly setup:** done in the owner's Chrome with them signed in. Create the event type, set minimum notice, add the questions, and copy the link for the owner.

## Calls made after the builder check (owner to confirm when reading)

- **Scope-error surfacing:**
  - Log it, and send at most one alert email a day via the existing `claimDailyAlert` (`app_alerts` table) and `sendAlert`. No schema change.
  - The dashboard (`public/`) gets no new UI in this project.
- **Independent of drafting:** the invite step runs whenever Google is configured and `DISCOVERY_PAL_INVITE_EMAIL` is set, regardless of `DRAFTS_START_AT`. Switching drafting off must not silently stop invites.
- **Order of work:**
  - First create the Calendly event type and make one real test booking with an address the owner controls (with the owner's OK).
  - Read that event back from the calendar to confirm the title format, the Calendly marker, that the invitee is in `attendees`, and that the owner is `self`.
  - Then code the matcher against that real event as a test fixture. If the invitee is not an attendee, Goal 5 becomes real work and this doc is updated before planning.
- **Scope rollout:**
  - Ship code first. Reads keep working on the old token.
  - The owner re-authorizes with `calendar.events` right after deploy.
  - Until then the invite step reports the missing scope and drafting is unaffected.

## Left to the builder

- Exact title or description matching, confirmed against one real test booking.
- Whether to record invited event ids in the database or rely on the attendee check alone; idempotence must hold either way.
- Tests: matching (positive, wrong type, cancelled, past, no Meet, PAL already present), PATCH body preserves attendees, scope-error handling, sweep isolation.

## Verification

- Book a test slot on the new event type using a second address the owner controls. Within one sweep, the PAL appears on the event and the owner's other events are unchanged.
- Reschedule the booking: the PAL remains. Cancel it: nothing breaks.
