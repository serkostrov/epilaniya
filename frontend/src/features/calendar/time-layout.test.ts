import test from "node:test";
import assert from "node:assert/strict";
import { calendarDates, daySegments, dayScrollOffset } from "./time-layout";

test("calendar clips overnight visits in the branch timezone", () => {
  const visits = [
    {
      id: "overnight",
      startsAt: "2026-09-10T20:30:00Z",
      endsAt: "2026-09-10T22:00:00Z",
    },
  ];
  const first = daySegments(visits, "2026-09-10", "Europe/Moscow");
  const second = daySegments(visits, "2026-09-11", "Europe/Moscow");
  assert.deepEqual([first[0].startMinute, first[0].endMinute], [1410, 1440]);
  assert.deepEqual([second[0].startMinute, second[0].endMinute], [0, 60]);
  assert.equal(daySegments(visits, "2026-09-12", "Europe/Moscow").length, 0);
});
test("overlap lanes separate conflicting intervals and reuse space after the group", () => {
  const visits = [
    {
      id: "a",
      startsAt: "2026-09-11T09:00:00Z",
      endsAt: "2026-09-11T10:00:00Z",
    },
    {
      id: "b",
      startsAt: "2026-09-11T09:30:00Z",
      endsAt: "2026-09-11T10:30:00Z",
    },
    {
      id: "c",
      startsAt: "2026-09-11T10:30:00Z",
      endsAt: "2026-09-11T11:00:00Z",
    },
  ];
  const segments = daySegments(visits, "2026-09-11", "UTC");
  assert.deepEqual(
    segments.map(({ lane, lanes }) => [lane, lanes]),
    [
      [0, 2],
      [1, 2],
      [0, 1],
    ],
  );
});
test("week starts on Monday across month boundaries", () => {
  assert.deepEqual(calendarDates("2026-10-01", "week"), [
    "2026-09-28",
    "2026-09-29",
    "2026-09-30",
    "2026-10-01",
    "2026-10-02",
    "2026-10-03",
    "2026-10-04",
  ]);
});
test("initial day scroll shows the first visit with one hour of context", () => {
  assert.equal(
    dayScrollOffset({ firstHour: 8, earliestMinute: 12 * 60 }),
    3 * 88,
  );
  assert.equal(
    dayScrollOffset({ firstHour: 8, earliestMinute: 12 * 60 + 30 }),
    3.5 * 88,
  );
  assert.equal(dayScrollOffset({ firstHour: 0, earliestMinute: 30 }), 0);
});
test("first visit takes priority over now; empty days use now only when supplied", () => {
  assert.equal(
    dayScrollOffset({ firstHour: 8, earliestMinute: 12 * 60, currentHour: 18 }),
    3 * 88,
  );
  assert.equal(dayScrollOffset({ firstHour: 8, currentHour: 15 }), 6 * 88);
  assert.equal(dayScrollOffset({ firstHour: 8, currentHour: 6 }), 0);
  assert.equal(dayScrollOffset({ firstHour: 8 }), 0);
});
