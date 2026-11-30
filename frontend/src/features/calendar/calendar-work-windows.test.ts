import assert from "node:assert/strict";
import test from "node:test";
import { calendarWorkWindows, workWindowLabel } from "./calendar-work-windows";

test("working windows use the selected master's shift and subtract a break", () => {
  const windows = calendarWorkWindows(
    [
      { id: "1", employeeId: "master", kind: "work", startsAt: "2026-09-29T13:00:00Z", endsAt: "2026-09-29T17:50:00Z" },
      { id: "2", employeeId: "master", kind: "break", startsAt: "2026-09-29T15:00:00Z", endsAt: "2026-09-29T15:30:00Z" },
      { id: "3", employeeId: "other", kind: "work", startsAt: "2026-09-29T06:00:00Z", endsAt: "2026-09-29T12:00:00Z" },
    ],
    "master", "2026-09-29", "Europe/Moscow",
  );
  assert.deepEqual(windows, [
    { startMinute: 960, endMinute: 1080 },
    { startMinute: 1110, endMinute: 1250 },
  ]);
  assert.equal(workWindowLabel(windows), "16:00–18:00, 18:30–20:50");
});

test("shifts outside the selected day do not create windows", () => {
  assert.deepEqual(
    calendarWorkWindows(
      [{ id: "1", employeeId: "master", kind: "work", startsAt: "2026-09-30T13:00:00Z", endsAt: "2026-09-30T17:00:00Z" }],
      "master", "2026-09-29", "Europe/Moscow",
    ),
    [],
  );
});
