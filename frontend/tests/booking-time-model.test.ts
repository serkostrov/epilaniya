import assert from "node:assert/strict";
import test from "node:test";
import {
  bookingDisplayMinutes,
  bookingEndFromTime,
} from "../src/features/commands/booking-time-model";

test("end-time editing carries midnight into the next calendar day", () => {
  assert.equal(
    bookingEndFromTime("2026-11-12T23:30", "00:15"),
    "2026-11-13T00:15",
  );
  assert.equal(
    bookingDisplayMinutes(
      "2026-11-12T23:30",
      "2026-11-13T00:15",
      "Europe/Moscow",
    ),
    45,
  );
  assert.equal(
    bookingEndFromTime("2026-11-12T23:30", "23:45"),
    "2026-11-12T23:45",
  );
});

test("duration uses real elapsed time and rejects ambiguous or missing DST times", () => {
  assert.equal(
    bookingDisplayMinutes(
      "2026-03-29T01:30",
      "2026-03-29T03:30",
      "Europe/Berlin",
    ),
    60,
  );
  assert.equal(
    bookingDisplayMinutes(
      "2026-03-29T02:30",
      "2026-03-29T03:30",
      "Europe/Berlin",
    ),
    undefined,
  );
  assert.equal(
    bookingDisplayMinutes(
      "2026-10-25T02:30",
      "2026-10-25T03:30",
      "Europe/Berlin",
    ),
    undefined,
  );
});

test("empty and invalid times do not invent a duration or end date", () => {
  assert.equal(bookingEndFromTime("", "09:30"), "");
  assert.equal(bookingEndFromTime("2026-11-12T09:00", ""), "");
  assert.equal(
    bookingDisplayMinutes(
      "2026-11-12T10:00",
      "2026-11-12T09:00",
      "Europe/Moscow",
    ),
    undefined,
  );
  assert.equal(
    bookingDisplayMinutes(
      "2026-11-12T09:00",
      "2026-11-13T09:01",
      "Europe/Moscow",
    ),
    undefined,
  );
});
