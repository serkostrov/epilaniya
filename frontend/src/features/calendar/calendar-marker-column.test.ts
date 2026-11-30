import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CalendarBoard,
  type CalendarEmployee,
  type CalendarPointVisit,
} from "./calendar-board";
import { calendarMarkerEmployeeColumn } from "./calendar-marker-column";

const staff = [
  { id: "41", name: "Максюкова Татьяна Александровна" },
  { id: "42", name: "Нарбекова Светлана Николаевна" },
];
const marker = (employeeName: string, id = "source-1"): CalendarPointVisit => ({
  id,
  employeeName,
  startsAtLocal: "2026-10-02T12:30:00",
  title: `Клиент ${id}`,
  service: "Тестовая услуга",
});
const render = (
  archiveVisits: CalendarPointVisit[],
  employees = staff,
  nameCandidates: CalendarEmployee[] = employees,
) =>
  renderToStaticMarkup(
    createElement(CalendarBoard, {
      date: "2026-10-02",
      view: "day",
      timeZone: "Europe/Moscow",
      appointments: [],
      resources: [],
      employees,
      employeeNameCandidates: nameCandidates,
      archiveVisits,
      onAppointmentClick: () => {},
      onArchiveClick: () => {},
      onSlotClick: () => {},
      canCreateSlot: () => false,
    }),
  );
const headings = (markup: string) =>
  [
    ...markup.matchAll(
      /class="calendar-column-heading"[^>]*><div[^>]*><strong[^>]*>([^<]*)/g,
    ),
  ].map((match) => match[1]);

test("exact full name and unique two-word source name use the canonical visible column", () => {
  assert.equal(
    calendarMarkerEmployeeColumn(marker(staff[0].name), staff),
    "41",
  );
  assert.equal(
    calendarMarkerEmployeeColumn(marker("  Максюкова   Татьяна "), staff),
    "41",
  );
  assert.equal(
    calendarMarkerEmployeeColumn(marker("нарбекова светлана"), staff),
    "42",
  );
  const source = [
    marker("Максюкова Татьяна"),
    marker("Нарбекова Светлана", "source-2"),
  ];
  const before = structuredClone(source);
  const markup = render(source);
  assert.deepEqual(
    headings(markup),
    staff.map((employee) => employee.name),
  );
  assert.deepEqual(source, before);
  assert.equal(Object.hasOwn(source[0], "employeeId"), false);
  assert.equal(
    (markup.match(/class="calendar-archive-marker"/g) ?? []).length,
    2,
  );
  assert.match(markup, /Время окончания неизвестно/);
  assert.doesNotMatch(markup, /Создать запись:/);
});

test("short-name ambiguity survives employee selection and retains every marker", () => {
  const candidates = [
    ...staff,
    { id: "43", name: "Максюкова Татьяна Ивановна" },
  ];
  const source = marker("Максюкова Татьяна");
  assert.equal(
    calendarMarkerEmployeeColumn(source, [staff[0]], candidates),
    undefined,
  );
  assert.deepEqual(headings(render([source], [staff[0]], candidates)), [
    staff[0].name,
    source.employeeName,
  ]);
  assert.match(render([source], [staff[0]], candidates), /Клиент source-1/);
  assert.equal(
    calendarMarkerEmployeeColumn(
      marker(staff[0].name),
      [staff[0]],
      [...staff, { id: "44", name: staff[0].name }],
    ),
    undefined,
  );
});

test("unknown names, initials, and unsupported patronymics keep their source columns", () => {
  for (const name of ["Другой Мастер", "Максюкова Т.", "Татьяна", ""]) {
    assert.equal(calendarMarkerEmployeeColumn(marker(name), staff), undefined);
  }
  assert.equal(
    calendarMarkerEmployeeColumn(marker("Максюкова Татьяна"), [
      { id: "41", name: "Максюкова Татьяна Неизвестное" },
    ]),
    undefined,
  );
  const unknown = marker("Другой Мастер");
  const markup = render([unknown]);
  assert.deepEqual(headings(markup), [
    ...staff.map((employee) => employee.name),
    unknown.employeeName,
  ]);
  assert.equal(
    (markup.match(/class="calendar-archive-marker"/g) ?? []).length,
    1,
  );
});

test("branch/view change recomputes grouping and cannot move a marker to a filtered or foreign employee", () => {
  const source = marker("Максюкова Татьяна");
  assert.equal(calendarMarkerEmployeeColumn(source, staff, staff), "41");
  assert.equal(
    calendarMarkerEmployeeColumn(source, [staff[1]], staff),
    undefined,
  );
  assert.deepEqual(headings(render([source], [staff[1]], staff)), [
    staff[1].name,
    source.employeeName,
  ]);
  const nextBranch = [{ id: "80", name: "Другой Мастер Николаевич" }];
  assert.equal(calendarMarkerEmployeeColumn(source, nextBranch), undefined);
  assert.deepEqual(headings(render([source], nextBranch)), [
    nextBranch[0].name,
    source.employeeName,
  ]);
  assert.equal(calendarMarkerEmployeeColumn(source, [], staff), undefined);
  assert.deepEqual(headings(render([source], [], staff)), [
    source.employeeName,
  ]);
});

test("a real employee reference owns the column and never falls back by source name", () => {
  const known = { ...marker("Нарбекова Светлана"), employeeId: "41" };
  assert.equal(calendarMarkerEmployeeColumn(known, staff), "41");
  assert.equal(
    calendarMarkerEmployeeColumn(known, [staff[1]], staff),
    undefined,
  );
  assert.deepEqual(headings(render([known], [staff[1]], staff)), [
    staff[1].name,
    known.employeeName,
  ]);
});

test("moving mode retains disabled unknown-end markers after name grouping", () => {
  const source = marker("Максюкова Татьяна");
  const markup = renderToStaticMarkup(
    createElement(CalendarBoard, {
      date: "2026-10-02",
      view: "day",
      timeZone: "Europe/Moscow",
      appointments: [],
      archiveVisits: [source],
      resources: [],
      employees: staff,
      reschedule: { locked: false, onPreview: () => {}, onSelect: () => {} },
      onAppointmentClick: () => {},
    }),
  );
  assert.match(markup, /class="calendar-archive-marker"[^>]* disabled=""/);
  assert.match(markup, /Время окончания неизвестно/);
  assert.equal(
    (markup.match(/class="calendar-archive-marker"/g) ?? []).length,
    1,
  );
});
