// The sweep's research step: researches each upcoming Calendly booking once, soonest call first,
// within the time the sweep has left and a daily cap. Never throws; failures are recorded.
import { isDiscoveryBooking } from "./invite.js";
import { bookingFacts } from "./booking.js";

export const DAILY_CAP = 25;
const LOOKAHEAD_DAYS = 14;
const CAP_ALERT_KEY = "research-cap";

function bookingTypes(env) {
  return [
    { eventType: "discovery", eventTypeName: String(env.DISCOVERY_EVENT_TYPE_NAME || "").trim() || "AI Workflow Discovery", palEmail: String(env.DISCOVERY_PAL_INVITE_EMAIL || "").trim() },
    { eventType: "closing", eventTypeName: String(env.CLOSING_EVENT_TYPE_NAME || "").trim() || "AI Proposal Review", palEmail: String(env.CLOSING_PAL_INVITE_EMAIL || "").trim() },
  ];
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`research timed out after ${ms}ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function researchUpcoming({
  google, db, research, env = process.env, now = () => new Date(), deadline,
  claimDailyAlert, alert, findOpenDealByEmail, callTimeoutMs = 60_000,
}) {
  const result = { researched: [], reused: [], failed: [], skipped: 0, capped: 0 };
  const at = now();
  let events;
  try {
    events = await google.listUpcomingEvents(at, LOOKAHEAD_DAYS);
  } catch (err) {
    console.error(`[research] listing upcoming events failed: ${err?.message || err}`);
    return { ...result, error: String(err?.message || err) };
  }

  const types = bookingTypes(env);
  const bookings = [];
  for (const event of events || []) {
    const type = types.find((t) => isDiscoveryBooking(event, { eventTypeName: t.eventTypeName, palEmail: t.palEmail, now: at, lookaheadDays: LOOKAHEAD_DAYS }));
    const facts = type && bookingFacts(event, type.palEmail);
    if (!type || !facts.eventId || !facts.guestEmail) { result.skipped++; continue; }
    bookings.push({ type, facts });
  }
  bookings.sort((a, b) => new Date(a.facts.start) - new Date(b.facts.start));

  let capAlerted = false;
  for (const { type, facts } of bookings) {
    try {
      const existing = await db.getResearch(facts.eventId);
      if (existing && (existing.status === "done" || (existing.status === "failed" && existing.attempts >= 3))) continue;

      if (type.eventType === "closing") {
        const fresh = await db.findFreshBriefByEmail(facts.guestEmail);
        if (fresh?.brief) {
          await db.saveReusedBrief({ eventId: facts.eventId, eventType: type.eventType, email: facts.guestEmail, brief: fresh.brief });
          result.reused.push(facts.eventId);
          continue;
        }
      }

      const remaining = deadline - now().getTime();
      if (remaining <= 0) break;
      if ((await db.countResearchToday()) >= DAILY_CAP) {
        result.capped++;
        if (!capAlerted && alert && claimDailyAlert && (await claimDailyAlert(CAP_ALERT_KEY))) {
          capAlerted = true;
          await alert({ subject: "Prospect research paused: daily limit reached", text: `${DAILY_CAP} prospect research runs have been used today. Upcoming bookings will be researched tomorrow; calls still go ahead without a brief.` });
        }
        continue;
      }

      const claim = await db.claimResearch({ eventId: facts.eventId, eventType: type.eventType, email: facts.guestEmail });
      if (!claim?.claimed) continue;
      const dealCompany = type.eventType === "closing" && findOpenDealByEmail ? (await findOpenDealByEmail(facts.guestEmail))?.company_name || "" : "";
      try {
        const brief = await withTimeout(research({ facts, eventType: type.eventType, dealCompany }), Math.min(callTimeoutMs, remaining));
        await db.saveResearchDone(facts.eventId, brief);
        result.researched.push(facts.eventId);
      } catch (err) {
        await db.saveResearchFailed(facts.eventId, String(err?.message || err));
        result.failed.push(facts.eventId);
        console.error(`[research] ${facts.eventId}: ${err?.message || err}`);
      }
    } catch (err) {
      result.failed.push(facts.eventId);
      console.error(`[research] ${facts.eventId}: ${err?.message || err}`);
    }
  }
  return result;
}
