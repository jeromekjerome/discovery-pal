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

// Races the call against its budget and aborts the request when the budget ends, so a slow
// call stops billing instead of running on in the background.
function withTimeout(start, ms) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error(`research timed out after ${ms}ms`)); }, ms);
  });
  return Promise.race([start(controller.signal), timeout]).finally(() => clearTimeout(timer));
}

// The API refused the request itself (bad shape, key or permission): every booking would fail
// the same way, so stop the run and keep the attempt.
const isConfigError = (err) => [400, 401, 403].includes(err?.status);
const CONFIG_ALERT_KEY = "research-config";
const EXHAUSTED_ALERT_KEY = "research-exhausted";

export async function researchUpcoming({
  google, db, research, env = process.env, now = () => new Date(), deadline,
  claimDailyAlert, alert, findOpenDealByEmail, callTimeoutMs = 60_000,
}) {
  const result = { researched: [], reused: [], failed: [], skipped: 0, capped: 0, deferred: 0 };
  const alertOnce = async (key, subject, text) => {
    if (alert && claimDailyAlert && (await claimDailyAlert(key))) await alert({ subject, text });
  };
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

      // Only start a call that has its full budget; a late start would pay for a partial
      // call and use up an attempt. The next sweep picks the booking up.
      if (deadline - now().getTime() < callTimeoutMs) { result.deferred++; continue; }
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
        const brief = await withTimeout((signal) => research({ facts, eventType: type.eventType, dealCompany, signal, timeoutMs: callTimeoutMs }), callTimeoutMs);
        await db.saveResearchDone(facts.eventId, brief);
        result.researched.push(facts.eventId);
      } catch (err) {
        const message = String(err?.message || err);
        console.error(`[research] ${facts.eventId}: ${message}`);
        if (isConfigError(err)) {
          await db.refundAttempt(facts.eventId, message);
          await alertOnce(CONFIG_ALERT_KEY, "Prospect research is not working", `The research request was refused (${err.status}): ${message.slice(0, 300)}. Research has stopped until the next sweep; calls go ahead without a brief. Check ANTHROPIC_API_KEY and RESEARCH_MODEL.`);
          return { ...result, error: message };
        }
        await db.saveResearchFailed(facts.eventId, message);
        result.failed.push(facts.eventId);
        if (claim.attempts >= 3) {
          await alertOnce(EXHAUSTED_ALERT_KEY, "Prospect research gave up on a booking", `Research failed 3 times for the call on ${facts.start} (event ${facts.eventId}): ${message.slice(0, 300)}. The call goes ahead without a brief.`);
        }
      }
    } catch (err) {
      result.failed.push(facts.eventId);
      console.error(`[research] ${facts.eventId}: ${err?.message || err}`);
    }
  }
  return result;
}
