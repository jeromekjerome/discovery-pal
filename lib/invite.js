// Adds the discovery PAL as an attendee on upcoming Calendly "AI Workflow
// Discovery" bookings. Calendly titles events "<invitee> and <host>", so the
// event type is read from the description's "Event Name" line.

// Present on every Calendly-created event, absent on hand-made ones.
export const CALENDLY_MARKER = "calendly.com/cancellations/";

const DAY_MS = 24 * 60 * 60 * 1000;
const lower = (s) => String(s || "").trim().toLowerCase();

// Plain text from a description Google may have rewritten as HTML.
export function descriptionText(description) {
  return String(description || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\r\n?/g, "\n");
}

function eventName(description) {
  const lines = descriptionText(description).split("\n").map((l) => l.trim());
  const i = lines.indexOf("Event Name");
  return i >= 0 ? (lines.slice(i + 1).find((l) => l) ?? null) : null;
}

export function hasPal(event, palEmail) {
  const want = lower(palEmail);
  return (event.attendees || []).some((a) => lower(a.email) === want);
}

export function attendeesWithPal(event, palEmail) {
  return [...(event.attendees || []), { email: palEmail }];
}

export function isDiscoveryBooking(event, { eventTypeName, palEmail, now, lookaheadDays = 14 }) {
  if (event.status === "cancelled") return false;
  // Calendly cancels by renaming the event "Canceled: ..." and declining the guests;
  // the Google event itself stays confirmed.
  if (/^\s*cancel{1,2}ed:/i.test(String(event.summary || ""))) return false;
  // Only events the owner organizes: Calendly bookings on the owner's own link.
  if (!event.organizer?.self) return false;
  // A truncated attendee list would drop guests when written back.
  if (event.attendeesOmitted) return false;
  const startRaw = event.start?.dateTime;
  if (!startRaw) return false;
  const start = new Date(startRaw).getTime();
  if (!(start >= now.getTime() && start <= now.getTime() + lookaheadDays * DAY_MS)) return false;
  const description = String(event.description || "");
  if (!description.includes(CALENDLY_MARKER)) return false;
  if (eventName(description) !== eventTypeName) return false;
  if (!event.conferenceData) return false;
  const pal = lower(palEmail);
  return (event.attendees || []).some((a) => !a.self && !a.resource && lower(a.email) !== pal && a.responseStatus !== "declined");
}

const DEFAULT_EVENT_TYPE_NAME = "AI Workflow Discovery";
const LOOKAHEAD_DAYS = 14;
const SCOPE_ALERT_KEY = "calendar-write-scope";
const clip = (s) => (s.length > 300 ? s.slice(0, 300) + "..." : s);

async function reportAuthProblem(err, { google, env, claimDailyAlert, alert }) {
  console.error(clip(`[invite] Google calendar write access missing: ${err?.message || err}`));
  try {
    if (!(await claimDailyAlert(SCOPE_ALERT_KEY))) return;
    await alert(
      {
        subject: "Calendar write access missing: PAL not added to bookings",
        text: [
          "The 15-minute sweep could not add the discovery PAL to upcoming Calendly bookings:",
          "the Google refresh token lacks calendar write access (calendar.events), or was rejected.",
          "",
          "Fix:",
          "1. Run in your terminal: node --env-file=.env scripts/google-auth.mjs and click Allow.",
          "2. Put the printed GOOGLE_REFRESH_TOKEN in .env and in the Vercel project's environment, then redeploy.",
          "",
          `Error: ${clip(String(err?.message || err))}`,
        ].join("\n"),
      },
      { google, env },
    );
  } catch (alertErr) {
    console.error(clip(`[invite] scope alert failed: ${alertErr?.message || alertErr}`));
  }
}

/**
 * Add the PAL to every upcoming discovery booking that lacks it. Never throws.
 */
// The closing PAL is invited only when a guest has an open deal (no closing call without a proposal).
// Without findOpenDealByEmail, closing invites are off.
async function guestHasOpenDeal(event, palEmail, findOpenDealByEmail) {
  const pal = lower(palEmail);
  for (const a of event.attendees || []) {
    const email = lower(a.email);
    if (a.self || a.resource || !email || email === pal) continue;
    if (await findOpenDealByEmail(email)) return true;
  }
  return false;
}

export async function inviteUpcoming({ google, env = process.env, now = () => new Date(), claimDailyAlert, alert, findOpenDealByEmail }) {
  const result = { invited: [], skipped: 0, inviteErrors: 0, scopeMissing: false, closingWithoutDeal: 0 };
  const targets = [];
  const discEmail = String(env.DISCOVERY_PAL_INVITE_EMAIL || "").trim();
  if (discEmail) targets.push({ palEmail: discEmail, eventTypeName: String(env.DISCOVERY_EVENT_TYPE_NAME || "").trim() || DEFAULT_EVENT_TYPE_NAME });
  const closeEmail = String(env.CLOSING_PAL_INVITE_EMAIL || "").trim();
  if (closeEmail && findOpenDealByEmail) {
    targets.push({ palEmail: closeEmail, needsDeal: true, eventTypeName: String(env.CLOSING_EVENT_TYPE_NAME || "").trim() || "AI Proposal Review" });
  }
  if (!targets.length) return result;
  const at = now();
  const ctx = { google, env, claimDailyAlert, alert };

  let events;
  try {
    events = await google.listUpcomingEvents(at, LOOKAHEAD_DAYS);
  } catch (err) {
    if (err?.name === "GoogleAuthError") {
      result.scopeMissing = true;
      await reportAuthProblem(err, ctx);
    } else {
      result.inviteErrors++;
      console.error(clip(`[invite] listing upcoming events failed: ${err?.message || err}`));
    }
    return result;
  }

  for (const event of events) {
    const match = targets.find((t) => isDiscoveryBooking(event, { eventTypeName: t.eventTypeName, palEmail: t.palEmail, now: at, lookaheadDays: LOOKAHEAD_DAYS }) && !hasPal(event, t.palEmail));
    if (!match) {
      result.skipped++;
      continue;
    }
    try {
      if (match.needsDeal && !(await guestHasOpenDeal(event, match.palEmail, findOpenDealByEmail))) {
        result.closingWithoutDeal++;
        result.skipped++;
        continue;
      }
      await google.patchEventAttendees(event.id, attendeesWithPal(event, match.palEmail), { etag: event.etag });
      result.invited.push(event.id);
    } catch (err) {
      if (err?.status === 412) {
        // Changed since listing (e.g. the prospect just replied); next sweep retries.
        result.skipped++;
        continue;
      }
      if (err?.name === "GoogleAuthError") {
        result.scopeMissing = true;
        await reportAuthProblem(err, ctx);
        break;
      }
      result.inviteErrors++;
      console.error(clip(`[invite] adding PAL to event ${event.id} failed: ${err?.message || err}`));
    }
  }
  return result;
}
