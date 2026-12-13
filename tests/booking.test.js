import { test } from "node:test";
import assert from "node:assert/strict";
import { bookingFacts } from "../lib/booking.js";
import fixture from "./fixtures/calendly-event.json" with { type: "json" };

const PAL = "dewald-discovery@tavusinvite.com";
const withDescription = (description) => ({ ...fixture, description });
const TAIL = "\n\nNeed to make changes to this event?\nCancel: https://calendly.com/cancellations/x\nReschedule: https://calendly.com/reschedulings/x\n\nPowered by Calendly.com\n";
const HEAD = "Event Name\nAI Workflow Discovery\n\nLocation: This is a Google Meet web conference.\nhttps://calendly.com/events/x/google_meet\n\n";

test("the fixture booking gives its company, guest and event id, and no goal", () => {
  const f = bookingFacts(fixture, PAL);
  assert.equal(f.eventId, fixture.id);
  assert.equal(f.company, "Test Co");
  assert.equal(f.goal, "");
  assert.equal(f.guestEmail, "prospect@example.com");
  assert.equal(f.start, fixture.start.dateTime);
});

test("an answer written as 'Label: value' is read", () => {
  const f = bookingFacts(withDescription(HEAD + "Company: Acme\n\nWhat would you most like to automate?: Invoice intake" + TAIL), PAL);
  assert.equal(f.goal, "Invoice intake");
});

test("an answer on the line after its question is read", () => {
  const f = bookingFacts(withDescription(HEAD + "Company\nAcme Logistics\n\nWhat would you most like to automate?\nInvoice intake" + TAIL), PAL);
  assert.equal(f.company, "Acme Logistics");
  assert.equal(f.goal, "Invoice intake");
});

test("a multi-line answer is joined into one line", () => {
  const f = bookingFacts(withDescription(HEAD + "What would you most like to automate?\nInvoice intake\nand approvals" + TAIL), PAL);
  assert.equal(f.goal, "Invoice intake and approvals");
});

test("an HTML description is read the same way", () => {
  const html = "Event Name<br>AI Workflow Discovery<br><br>Company: Acme<br><br>Need to make changes to this event?<br>Cancel: https://calendly.com/cancellations/x";
  assert.equal(bookingFacts(withDescription(html), PAL).company, "Acme");
});

test("Calendly's own lines are never taken as answers", () => {
  const f = bookingFacts(fixture, PAL);
  for (const label of Object.keys(f.answers)) assert.doesNotMatch(label, /Event Name|Location|Cancel|Reschedule|Need to make changes|Powered by/i);
});

test("answers are capped at 300 characters", () => {
  const f = bookingFacts(withDescription(HEAD + "Company: " + "a".repeat(1000) + TAIL), PAL);
  assert.ok(f.company.length <= 300);
});

test("the guest is the first real attendee: not the owner, a room or the PAL", () => {
  const ev = { ...fixture, attendees: [{ email: "owner@x.com", self: true }, { email: PAL }, { email: "room@resource.calendar.google.com", resource: true }, { email: "Pat@Acme.com", displayName: "Pat Lee" }] };
  const f = bookingFacts(ev, PAL);
  assert.equal(f.guestEmail, "pat@acme.com");
  assert.equal(f.guestName, "Pat Lee");
});

test("no guest gives an empty email", () => {
  assert.equal(bookingFacts({ ...fixture, attendees: [{ email: "owner@x.com", self: true }] }, PAL).guestEmail, "");
});
