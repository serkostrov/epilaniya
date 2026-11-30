import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BranchCalendar,
  groupCalendarByBranch,
  type BranchAppointment,
  type BranchResource,
} from "./branch-calendar";
import { CalendarBoard, archiveStartMinute } from "./calendar-board";

const branches = [
  { id: "a", name: "Ворошиловский" },
  { id: "b", name: "Красноармейский" },
  { id: "c", name: "Дзержинский" },
  { id: "d", name: "Кировский" },
];
const resources: BranchResource[] = [
  { id: "laser-a", name: "Лазер", branchId: "a" },
  { id: "laser-b", name: "Лазер", branchId: "b" },
  { id: "hidden", name: "Чужой аппарат", branchId: "foreign" },
];
const employees = [
  { id: "employee-a", name: "Мастер А", branchId: "a" },
  { id: "employee-b", name: "Мастер Б", branchId: "b" },
];
const appointment = (
  id: string,
  branchId: string,
  resourceId?: string,
): BranchAppointment => ({
  id,
  branchId,
  title: `Запись ${id}`,
  startsAt: "2026-09-25T09:00:00Z",
  endsAt: "2026-09-25T10:00:00Z",
  resourceId,
});

test("all-branches calendar has four separate branch groups, including empty branches", () => {
  const groups = groupCalendarByBranch(branches, resources, employees, [
    appointment("a-1", "a", "laser-a"),
    appointment("a-2", "a"),
    appointment("b-1", "b", "laser-b"),
    appointment("d-1", "d"),
  ]);
  assert.deepEqual(
    groups.map((group) => group.branch.name),
    branches.map((branch) => branch.name),
  );
  assert.deepEqual(
    groups.map((group) => group.appointments.map((item) => item.id)),
    [["a-1", "a-2"], ["b-1"], [], ["d-1"]],
  );
  assert.deepEqual(
    groups.map((group) => group.resources.map((item) => item.id)),
    [["laser-a"], ["laser-b"], [], []],
  );
  assert.deepEqual(
    groups.map((group) => group.employees.map((item) => item.id)),
    [["employee-a"], ["employee-b"], [], []],
  );
});

test("branch grouping never displays records or apparatus outside accessible branches", () => {
  const groups = groupCalendarByBranch(
    branches.slice(0, 1),
    resources,
    employees,
    [
      appointment("allowed", "a"),
      appointment("other-accessible", "b"),
      appointment("foreign", "foreign"),
    ],
  );
  assert.deepEqual(
    groups.map((group) => group.appointments.map((item) => item.id)),
    [["allowed"]],
  );
  assert.deepEqual(
    groups.map((group) => group.resources.map((item) => item.id)),
    [["laser-a"]],
  );
});

test("rendered all-branches journal labels each branch and keeps visits in its section", () => {
  const markup = renderToStaticMarkup(
    createElement(BranchCalendar, {
      date: "2026-09-25",
      view: "list",
      timeZone: "UTC",
      branches,
      resources,
      employees,
      appointments: [
        appointment("a-1", "a", "laser-a"),
        appointment("b-1", "b", "laser-b"),
        appointment("foreign", "foreign"),
      ],
      onAppointmentClick: () => {},
    }),
  );
  const sections = branches.map((branch, index) => {
    const start = markup.indexOf(
      `aria-label="Расписание филиала ${branch.name}"`,
    );
    assert.notEqual(start, -1);
    const next =
      index === branches.length - 1
        ? markup.length
        : markup.indexOf(
            `aria-label="Расписание филиала ${branches[index + 1].name}"`,
          );
    return markup.slice(start, next);
  });
  assert.match(sections[0], /Запись a-1/);
  assert.doesNotMatch(sections[0], /Запись b-1/);
  assert.match(sections[1], /Запись b-1/);
  assert.doesNotMatch(sections[1], /Запись a-1/);
  assert.doesNotMatch(markup, /Запись foreign|Чужой аппарат/);
  assert.match(markup, /Время: UTC/);
});

test("day journal uses employee columns, not apparatus columns, and scale changes slot precision", () => {
  const render = (scaleMinutes: 5 | 15) =>
    renderToStaticMarkup(
      createElement(CalendarBoard, {
        date: "2026-09-25",
        view: "day",
        timeZone: "Europe/Moscow",
        appointments: [
          { ...appointment("a-1", "a", "laser-a"), employeeId: "employee-a" },
        ],
        resources,
        employees: [{ id: "employee-a", name: "Мастер А" }],
        scaleMinutes,
        onSlotClick: () => {},
        onAppointmentClick: () => {},
      }),
    );
  const five = render(5);
  const fifteen = render(15);
  assert.match(five, /Мастер А/);
  assert.doesNotMatch(five, /Чужой аппарат|Лазер/);
  assert.match(five, /Создать запись: 25 сентября, 08:05, Мастер А/);
  assert.doesNotMatch(fifteen, /Создать запись: 25 сентября, 08:05/);
});

test("source-local starts retain their point while free starts allow creation without a guessed employee", () => {
  const markup = renderToStaticMarkup(
    createElement(CalendarBoard, {
      date: "2026-09-14",
      view: "day",
      timeZone: "Europe/Moscow",
      appointments: [],
      archiveVisits: [
        {
          id: "old-1",
          startsAtLocal: "2026-09-14T12:30:00",
          employeeName: "Анна",
          title: "Мария",
          service: "Массаж",
        },
      ],
      resources: [],
      employees: [],
      onSlotClick: () => {},
      onAppointmentClick: () => {},
      onArchiveClick: () => {},
    }),
  );
  assert.match(markup, /Анна/);
  assert.match(markup, /12:30, Мария/);
  assert.doesNotMatch(
    markup,
    /YCLIENTS|Запись источника|отдельно от посещений/i,
  );
  assert.doesNotMatch(markup, /архив|историч/i);
  assert.doesNotMatch(markup, /только время начала; окончание неизвестно/);
  assert.doesNotMatch(
    markup,
    /Сотрудников пока нет|Создать запись: 14 сентября, 12:30, Анна/,
  );
  assert.match(markup, /Создать запись: 14 сентября, 12:45, Анна/);
  assert.equal(archiveStartMinute("2026-09-14T12:30:00"), 750);
});

test("list journal shows the actual status without an import badge", () => {
  const markup = renderToStaticMarkup(
    createElement(CalendarBoard, {
      date: "2026-09-14",
      view: "list",
      timeZone: "Europe/Moscow",
      appointments: [],
      archiveVisits: [
        {
          id: "old-1",
          startsAtLocal: "2026-09-14T12:30:00",
          employeeName: "Анна",
          title: "Мария",
          service: "Массаж",
          status: "Клиент пришёл",
        },
      ],
      resources: [],
      employees: [],
      onAppointmentClick: () => {},
    }),
  );
  assert.match(markup, /Клиент пришёл/);
  assert.match(markup, /12:30 · начало/);
  assert.doesNotMatch(markup, /YCLIENTS|Запись источника|архив|историч/i);
});
