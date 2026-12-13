import crypto from "node:crypto";

// Optional limits on starting a conversation. Each is a setting and is off unless it is set, so a deployment
// without them behaves as before.
//   START_SESSION_TOKEN  when set, POST /api/start-session (and /api/end-session) needs the header
//                        x-start-token with this value; without it nothing is sent to Tavus
//   MAX_CALL_SECONDS     when set, Tavus ends each conversation after this many seconds, and soon after the
//                        participant leaves or never joins
//   REFUSE_MEETING_URL   when "true", a meetingUrl in the request is refused: the PAL joins only its own room

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function startTokenRequired(env = process.env) {
  return Boolean(env.START_SESSION_TOKEN);
}

export function startTokenOk(request, env = process.env) {
  if (!startTokenRequired(env)) return true;
  return safeEqual(request.headers.get("x-start-token"), env.START_SESSION_TOKEN);
}

// Owner-only endpoints (deals): unlike startTokenOk, an unset START_SESSION_TOKEN refuses everything.
export function ownerTokenOk(request, env = process.env) {
  if (!env.START_SESSION_TOKEN) return false;
  return safeEqual(request.headers.get("x-start-token"), env.START_SESSION_TOKEN);
}

export function conversationProperties(env = process.env) {
  const seconds = Number.parseInt(env.MAX_CALL_SECONDS || "", 10);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return { max_call_duration: seconds, participant_left_timeout: 10, participant_absent_timeout: 60 };
}

export function meetingUrlRefused(env = process.env) {
  return String(env.REFUSE_MEETING_URL || "").toLowerCase() === "true";
}

// Tavus refuses a new conversation while the account's one call slot is in use. Its exact wording is not
// documented, so this matches the status and the words such a refusal uses.
export function isBusyRefusal(status, text) {
  if (status === 429) return true;
  if (status !== 400 && status !== 403 && status !== 409) return false;
  return /concurren|maximum number of|active conversation|limit reached|too many/i.test(String(text || ""));
}

export const BUSY_MESSAGE = "Tavus refused a new call: another conversation is already running on this account. Start again once it has ended.";
