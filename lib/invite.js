// Adds the discovery PAL as an attendee on upcoming Calendly "AI Workflow
// Discovery" bookings. Calendly titles events "<invitee> and <host>", so the
// event type is read from the description's "Event Name" line.

// Present on every Calendly-created event, absent on hand-made ones.
export const CALENDLY_MARKER = "calendly.com/cancellations/";

const DAY_MS = 24 * 60 * 60 * 1000;
const lower = (s) => String(s || "").trim().toLowerCase();

// Plain text from a description Google may have rewritten as HTML.
function descriptionText(description) {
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
  const startRaw = event.start?.dateTime;
  if (!startRaw) return false;
  const start = new Date(startRaw).getTime();
  if (!(start >= now.getTime() && start <= now.getTime() + lookaheadDays * DAY_MS)) return false;
  const description = String(event.description || "");
  if (!description.includes(CALENDLY_MARKER)) return false;
  if (eventName(description) !== eventTypeName) return false;
  if (!event.conferenceData) return false;
  const pal = lower(palEmail);
  return (event.attendees || []).some((a) => !a.self && !a.resource && lower(a.email) !== pal);
}
