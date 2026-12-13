// What a Calendly booking tells us: the guest and their answers to the booking questions.
// Calendly writes answers into the Google event description, either as "Label: value" or as the
// question on one line and the answer below it. Everything here is untrusted prospect text.
import { descriptionText } from "./invite.js";

const MAX = 300;
const lc = (s) => String(s || "").trim().toLowerCase();
const oneLine = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, MAX);
// Calendly's own blocks, never answers.
const NOT_ANSWER = /^(event name|location|need to make changes|cancel|reschedule|powered by|invitee|https?:)/i;

function readAnswers(description) {
  const answers = {};
  const blocks = descriptionText(description).split(/\n\s*\n/).map((b) => b.split("\n").map((l) => l.trim()).filter(Boolean)).filter((b) => b.length);
  for (const lines of blocks) {
    const first = lines[0];
    if (NOT_ANSWER.test(first)) continue;
    const colon = first.indexOf(":");
    if (colon > 0 && colon < 120 && !/https?:/i.test(first.slice(0, colon + 1))) {
      const value = oneLine([first.slice(colon + 1), ...lines.slice(1)].join(" "));
      if (value) answers[oneLine(first.slice(0, colon))] = value;
    } else if (lines.length >= 2) {
      answers[oneLine(first)] = oneLine(lines.slice(1).join(" "));
    }
  }
  return answers;
}

const pick = (answers, re) => Object.entries(answers).find(([label]) => re.test(label))?.[1] || "";

export function bookingFacts(event, palEmail) {
  const pal = lc(palEmail);
  const guest = (event?.attendees || []).find((a) => !a.self && !a.resource && a.email && lc(a.email) !== pal);
  const answers = readAnswers(event?.description);
  return {
    eventId: event?.id || "",
    start: event?.start?.dateTime || "",
    guestName: oneLine(guest?.displayName || ""),
    guestEmail: lc(guest?.email),
    company: pick(answers, /company/i),
    goal: pick(answers, /automate|workflow|goal/i),
    answers,
  };
}
