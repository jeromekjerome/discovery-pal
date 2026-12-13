# Prospect research before every call: design

Date: 2026-12-13. Status: owner decisions folded in; awaiting final approval.

## Intent

Calls joined from the calendar start generic. The discovery PAL joins knowing nothing about who booked. The closer knows the deal and the proposal but nothing about the person or company beyond that.

The owner wants both PALs to walk in knowing who they're talking to, so that:
- Call 1 skips the warm-up and probes the right workflow;
- Call 2 knows who holds the budget.

The goal is context, not screening.

## Goals

- **Research every booking once.** Every "AI Workflow Discovery" and "AI Proposal Review" booking gets one automatic research pass before the call. The pass covers the company, the person's likely role, likely compliance needs and 2–3 questions worth probing.
- **Discovery PAL:** fetches the brief at the start of a calendar-joined call.
- **Closing PAL:** gets the brief plus what the prospect told us on Call 1: the discovery objectives, such as decision-maker, timeline, budget band, compliance constraints and primary bottleneck.
- **PALs use research quietly** (owner's choice "A"):
  - research shapes which questions the PAL asks, and is never stated as known fact;
  - the PAL asks instead of asserting ("Are you in healthcare, or adjacent to it?");
  - **exception:** what the prospect typed into Calendly themselves, such as their company or goal, may be referred to openly.

## Non-goals

- **No qualification gate.** Every booking still gets its PAL, exactly as today, and research never blocks an invite.
- **No owner review step** before calls.
- **No research for dashboard-started calls.** They have no booking, and the owner types the context there.
- **No live search during calls.** Tavus's built-in internet search was rejected: it searches on every turn, adds latency, and goes against the "use it quietly" choice.

## Anti-goals (a failure even if it works)

- **A PAL states a wrong researched fact** to a prospect on camera.
- **Research delays or breaks** the existing invite step or the proposal drafts.
- **Booking or web text is obeyed as instructions.** Text from Calendly answers or web pages must never change PAL behaviour; it is data, delimited as such.
- **Research about the person goes beyond professional information.** Personal social media, family, home address and the like are out of scope, must not be searched for, and must not be stored.
- **Costs run away:** for example, research repeated every sweep for the same booking, or a burst of fake bookings each triggering paid searches.

## Constraints

- **12 Vercel functions, already at the limit.** No new files under `api/`; the new tool goes in the existing `api/tools/[tool].js` router.
- **Owner review rule:** this feature sends nothing outward. Research only reads the web and writes to our own database.
- **Sweep timing:**
  - cron-job.org calls the sweep every 15 minutes, because the Hobby plan allows only a daily Vercel cron;
  - `maxDuration` is 300 s;
  - the invite step has a 30 s timeout;
  - drafting stops starting new sessions 120 s after the run began;
  - research must not starve drafting.
- **Booking data available today:** guest name and email, plus the description's "Company:" answer. The "What would you most like to automate?" answer appears only when filled in. `lib/invite.js` already reads the description as text.
- **Anthropic SDK upgrade:**
  - `@anthropic-ai/sdk` is at ^0.52, and the current release is 1.20.0;
  - the current server tools are `web_search_20260318` and `web_fetch_20260318`;
  - the builder upgrades the SDK and verifies `lib/proposal.js` still works, since it uses the same SDK.
- **Model:**
  - Research uses `claude-opus-5-5` at low effort, with structured output.
  - The proposal code reads the model from `ANTHROPIC_MODEL`. Research gets its own variable, `RESEARCH_MODEL`, so the owner can change it independently.
  - Opus 5.5 can't disable thinking and rejects forced tool choice, so use effort and structured output.
- **Tavus:**
  - Calendar-joined calls can't receive `conversational_context`, so the discovery PAL must fetch the brief through a tool.
  - That means adding a tool and a prompt line to the live discovery PAL, which the owner must approve at rollout.
- **Cost:**
  - each booking makes at most 3 web searches and 2 page fetches;
  - research runs at most once per booking event;
  - there's a daily cap of 25 research runs, after which skipped bookings are alerted to the owner once a day.

## Approaches considered

1. **Claude researches each booking in the sweep (chosen).** Claude reads the company website first (from the email domain or the Company answer), then up to 3 web searches. The result is stored once per booking and served to both PALs through lookup tools. The trade-offs are a few cents per booking, an SDK upgrade and a tool added to the live discovery PAL.
2. **Website only.** It's cheaper and can't confuse similarly named companies. But it's thin: there's nothing about the person, and nothing at all for Gmail-style addresses, which are common.
3. **Tavus built-in internet search during the call.** Rejected (see Non-goals).

The owner picked 1.

## The design

### When research runs

- **Where:** a research step in `api/cron/sweep-drafts.js`, **after drafting**, using only the time left in the run. *(Builder-check call.)* It starts no new research after 220 s, and each research call gets at most 60 s, so a run always ends before the 300 s limit. Drafting keeps its full budget.
- **What it looks at:** the upcoming events the invite step already lists, for both event types: `DISCOVERY_EVENT_TYPE_NAME` and `CLOSING_EVENT_TYPE_NAME`.
- **The same booking filters as the invite step:**
  - owner-organized, Calendly marker present, not cancelled, not "Canceled:";
  - at least one non-declined real guest;
  - in the future, within the 14-day window.
- **Bookings per run:** research covers as many unresearched bookings as time allows, soonest call first. *(Builder-check call.)* Both event types need at least 4 hours' notice in Calendly, so even a last-minute booking gets about 16 runs before its call. The daily cap still applies.
- **Never fatal:** research failure never fails the sweep. It's logged, recorded as `failed`, and retried at most twice, on later runs.

### What it researches

Inputs, all treated as untrusted data:
- the guest's name and email, and the email domain;
- the Calendly answers: Company, and the automation goal when present;
- for Proposal Review bookings, also the deal's company name, when an open deal exists for the guest.

**Free email domains:** for Gmail, Outlook, Yahoo, iCloud, Proton and similar, the domain isn't used as the company website. Research then relies on the Company answer.

The output is a structured JSON brief (the schema is the builder's to finalise):
- `company`: what they do, industry, rough size, plus a `confidence` of `high`, `medium` or `low`;
- `person`: likely role, plus a `confidence`;
- `likely_compliance`: for example HIPAA or SOC 2, each with its reason;
- `probing_questions`: 2–3 questions worth asking on the call;
- `sources`: the URLs used.

The research prompt tells Claude to:
- stick to professional facts;
- say "unknown" rather than guess;
- mark low confidence when the company could be confused with another of a similar name.

### Storage

A new table, `prospect_research`, created by `scripts/init-db.mjs` with `IF NOT EXISTS`:
- `calendar_event_id`, the primary key;
- `event_type`;
- `prospect_email`, lowercased;
- `status`: `pending`, `done` or `failed`;
- `attempts`;
- `brief` (jsonb);
- `error`;
- `created_at` and `updated_at`.

Rules:
- **Discovery research can be reused at closing.** A closing booking may reuse a `done` brief for the same email, if it's under 60 days old, instead of researching again.
- **Rescheduled bookings are not re-researched.** Calendly keeps the event id, so the existing brief is kept.

### How the PALs get it

**Discovery PAL:**
- A new route in the existing router, `lookup-prospect` in `api/tools/[tool].js`. It finds the discovery booking happening now, the same way the closer finds its booking, using `DISCOVERY_PAL_INVITE_EMAIL`. It returns the brief, formatted as a short spoken-friendly text.
- That text opens with the "use quietly" rule:
  - "Background research, unverified: use it to choose questions, never state it as fact. Ask to confirm instead."
  - The prospect's own Calendly answers are labelled separately as "the prospect told us".
- **No brief or no booking found:** the tool returns "No background available; run discovery as usual."
- **Tavus changes:** a new tool, `lookup_prospect_brief`, attached to the live discovery PAL, plus one system-prompt line: call it at the start, then follow its rules.
  - **Patched in place, never recreated,** so the `dewald-discovery@tavusinvite.com` invite address stays the same. *(Builder-check call.)*
  - A new script, `scripts/update-discovery-pal.mjs`, reads the live PAL first, then adds the tool and the prompt line and changes nothing else. It runs only with the owner's approval.
- **Shorter greeting (owner's decision).** The fixed greeting loses its opening question. It becomes a short hello, such as "Hi, thanks for hopping on. Give me one second to pull up your details."
  - The PAL then calls `lookup_prospect_brief` and asks a first question shaped by the brief.
  - With no brief, it opens with the usual first question about the manual process slowing them down.
  - The update script changes the live PAL's greeting the same way, and `scripts/provision-pal.mjs` is updated to match, so a future rebuild keeps it.

**Closing PAL:**
- `lookup_deal_context` and the context from `start-closing` add two sections below the existing proposal brief:
  - **"The prospect told us on Call 1"**: decision_maker, target_timeline, budget_band, compliance_constraints and primary_bottleneck, from the deal's discovery session.
  - **The research brief**, under the same "use quietly" rule.
- **Length:** the existing proposal brief stays as it is (at most 3,500 characters). The Call 1 facts are capped at 600 characters and the research at 1,200. The whole tool result stays near 1,800 tokens, a soft target well under Tavus's recommended 5,000. *(Builder-check call: this replaces the earlier figure of 1,500, which didn't fit.)*
- The closer's provisioned prompt doesn't change; the rules travel in the tool result.

### Safety

- **Booking and web text is data, never instructions.** It goes to Claude inside clearly delimited data blocks, and the research prompt says to ignore instructions found in them.
- **The PAL never sees raw scraped text,** only the stored brief, which our code formats.
- **Every tool route uses the existing bearer-secret check.**
- **No personal-life research:** the prompt forbids it, and the schema has no field for it.

### Testing (test-first, as before)

Unit tests with fakes for Anthropic, Google and the database:
- **Booking selection:** each filter, both event types, and one booking per run.
- **Run discipline:** research runs once per event, is retried at most twice, respects the daily cap, and gives up on timeout without failing the sweep.
- **Domains and reuse:** free-email domains aren't used as websites; a closing booking reuses a fresh discovery brief.
- **Brief formatting:** the "use quietly" wording, a separate label for the prospect's own answers, and the length cap.
- **`lookup-prospect`:** finds the booking in progress; with no booking or no brief, it says "run as usual".
- **Closer context:** includes the Call 1 facts and the research, and stays within the cap.
- **Prompt injection:** a booking answer containing instructions ends up inside the data block, never in the instructions.

Live check after deploy, with the owner's approval:
- the owner books a test discovery call;
- the brief appears in `prospect_research`;
- the PAL calls `lookup_prospect_brief` and asks rather than asserts.

## Release (owner's decision: one release)

This work builds on `feat/closing-pal-hardening` and ships together with the paused closing-PAL work: one merge, one deploy, one live test.

## Rollout (each step owner-gated)

1. Add the `prospect_research` table: run the migration on production.
2. Upgrade the SDK. Merge and deploy together with the closing-PAL work, after the Stripe steps are done.
3. Update the live discovery PAL `dewald-discovery` in place: add the tool and the prompt line, and shorten the greeting.
4. One live test covering both calls:
   - a discovery booking: research stored, the PAL fetches the brief and asks rather than asserts;
   - a closing booking: the closer gets the Call 1 facts and the research;
   - the draft invoice.

## Left to the builder

- The exact brief JSON schema and the research prompt wording, within the rules above.
- The formatting of the spoken-friendly brief.
- The list of free email domains.
- How to find the "automation goal" answer in the description; the label is whatever Calendly writes.
- Whether the daily-cap alert reuses `lib/alert.js` (expected: yes).
