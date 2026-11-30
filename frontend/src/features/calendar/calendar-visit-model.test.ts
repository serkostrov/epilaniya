import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CalendarBoard } from "./calendar-board";
import {
  calendarClientIds,
  calendarEmployeeIds,
  calendarVisitEntries,
  visitPersonLabel,
} from "./calendar-visit-model";
import type { RecordData } from "@/lib/types";

const row: RecordData = {
  recordID: "1",
  module: "visits",
  revision: 1,
  branch_id: "2",
  starts_at: "2026-09-28T09:30:00Z",
  ends_at: null,
  client_id: null,
  employee_id: null,
  client_name_snapshot: "Мария",
  employee_name_snapshot: "Анна",
};
test("missing references never become null IDs; snapshots are only used without a link", () => {
  assert.deepEqual(
    calendarEmployeeIds([
      row,
      { ...row, employee_id: "4" },
      { ...row, employee_id: "4" },
      { ...row, employee_id: "null" },
    ]),
    ["4"],
  );
  assert.deepEqual(
    calendarClientIds([
      row,
      { ...row, client_id: "3" },
      { ...row, client_id: "3" },
      { ...row, client_id: "null" },
    ]),
    ["3"],
  );
  assert.equal(visitPersonLabel(row, "client"), "Мария");
  assert.equal(
    visitPersonLabel({ ...row, client_id: "3" }, "client", "Мария Петрова"),
    "Мария Петрова",
  );
  assert.equal(
    visitPersonLabel({ ...row, client_id: "3" }, "client"),
    "Клиент",
  );
  assert.equal(
    visitPersonLabel({ ...row, client_id: "3" }, "client", "   "),
    "Клиент",
  );
  assert.equal(
    visitPersonLabel({ ...row, employee_id: "4" }, "employee", ""),
    "Сотрудник",
  );
});
test("nullable ordinary visit renders a start marker and selects the normal visit", () => {
  let selected = "";
  const model = calendarVisitEntries(
    [row],
    {},
    [],
    [],
    "Europe/Moscow",
    (id) => {
      selected = id;
    },
  );
  assert.equal(model.appointments.length, 0);
  assert.equal(model.pointVisits[0].startsAtLocal, "2026-09-28T12:30:00");
  model.pointVisits[0].onClick!();
  assert.equal(selected, "1");
  for (const view of ["day", "week", "list"] as const) {
    const markup = renderToStaticMarkup(
      createElement(CalendarBoard, {
        date: "2026-09-28",
        view,
        timeZone: "Europe/Moscow",
        ...model,
        resources: [],
        employees: [],
        onAppointmentClick: () => {},
      }),
    );
    assert.match(markup, /Мария/);
    assert.match(markup, /12:30/);
    assert.doesNotMatch(markup, /NaN|Invalid Date|YCLIENTS|архив|12:30–/i);
  }
});
test("known employee point is placed once in its real column; complete visit keeps its actual end", () => {
  const model = calendarVisitEntries(
    [
      { ...row, employee_id: "4" },
      { ...row, recordID: "5", ends_at: "2026-09-28T10:15:00Z" },
    ],
    {},
    [
      {
        recordID: "4",
        module: "employees",
        revision: 1,
        full_name: "Сотрудник А",
      },
    ],
    [],
    "Europe/Moscow",
    () => {},
  );
  assert.equal(model.appointments[0].endsAt, "2026-09-28T10:15:00Z");
  const markup = renderToStaticMarkup(
    createElement(CalendarBoard, {
      date: "2026-09-28",
      view: "day",
      timeZone: "Europe/Moscow",
      ...model,
      resources: [],
      employees: [{ id: "4", name: "Сотрудник А" }],
      onAppointmentClick: () => {},
    }),
  );
  assert.equal(
    (markup.match(/class="calendar-archive-marker"/g) ?? []).length,
    1,
  );
  assert.equal(model.pointVisits[0].employeeName, "Сотрудник А");
  assert.equal(model.appointments[0].employeeId, undefined);
});
