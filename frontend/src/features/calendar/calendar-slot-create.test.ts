import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AppointmentCard,
  CalendarBoard,
  CalendarSlotButton,
  type CalendarBoardProps,
  type CalendarSlot,
} from "./calendar-board";

const date = "2026-09-28";
const props: CalendarBoardProps = {
  date,
  view: "day",
  timeZone: "Europe/Moscow",
  appointments: [],
  resources: [],
  employees: [{ id: "41", name: "Анна" }],
  onSlotClick: () => {},
  onAppointmentClick: () => {},
};
const render = (overrides: Partial<CalendarBoardProps> = {}) =>
  renderToStaticMarkup(
    createElement(CalendarBoard, { ...props, ...overrides }),
  );
const createLabels = (markup: string) =>
  [...markup.matchAll(/aria-label="(Создать запись: [^"]+)"/g)].map(
    (match) => match[1],
  );

test("a free slot uses a native focusable button and preserves date/time/real employee", () => {
  const selected: CalendarSlot[] = [];
  const slot = { date, time: "11:15", employeeId: "41" };
  const element = CalendarSlotButton({
    slot,
    columnName: "Анна",
    height: 30,
    onSlotClick: (value) => selected.push(value),
  });
  assert.equal(element.type, "button");
  assert.equal(element.props.type, "button");
  assert.equal(element.props.disabled, undefined);
  assert.equal(element.props.tabIndex, undefined);
  assert.equal(element.props.onKeyDown, undefined);
  assert.equal(
    element.props["aria-label"],
    "Создать запись: 28 сентября, 11:15, Анна",
  );
  assert.match(element.props.className, /focus-visible:outline-2/);
  assert.match(renderToStaticMarkup(element), /pointer-coarse:opacity-100/);
  element.props.onClick();
  assert.deepEqual(selected, [slot]);
});

test("a named column without an employee link creates with just date and time", () => {
  const selected: CalendarSlot[] = [];
  CalendarSlotButton({
    slot: { date, time: "11:15" },
    columnName: "Анна",
    height: 30,
    onSlotClick: (value) => selected.push(value),
  }).props.onClick();
  assert.deepEqual(selected, [{ date, time: "11:15" }]);
  assert.equal(Object.hasOwn(selected[0], "employeeId"), false);
});

test("source-name-only columns expose free starts without inventing an end for a point", () => {
  const markup = render({
    employees: [],
    pointVisits: [
      {
        id: "51",
        startsAtLocal: `${date}T12:30:00`,
        employeeName: "Анна",
        title: "Клиент",
        service: "Услуга",
      },
    ],
  });
  const labels = createLabels(markup);
  assert.ok(labels.includes("Создать запись: 28 сентября, 12:15, Анна"));
  assert.ok(labels.includes("Создать запись: 28 сентября, 12:45, Анна"));
  assert.equal(
    labels.some((label) => label.includes("12:30")),
    false,
  );
  assert.match(
    markup,
    /class="calendar-column-heading"[^>]*><div[^>]*><strong[^>]*>Анна<\/strong>/,
  );
  assert.match(
    markup,
    /aria-label="Запись, 12:30, Клиент, Услуга\. Время окончания неизвестно"/,
  );
  assert.doesNotMatch(markup, /Сотрудников пока нет/);
});

test("an entirely empty employee list still permits an explicit unassigned creation", () => {
  const markup = render({ employees: [] });
  assert.match(markup, /Сотрудников пока нет/);
  assert.ok(
    createLabels(markup).includes(
      "Создать запись: 28 сентября, 11:15, Сотрудников пока нет",
    ),
  );
});

test("known occupied starts have no hidden create tab stop and the appointment keeps its own action", () => {
  const occupied = {
    id: "71",
    title: "Запись клиента",
    startsAt: `${date}T06:00:00Z`,
    endsAt: `${date}T07:00:00Z`,
    employeeId: "41",
  };
  const markup = render({ appointments: [occupied] });
  const labels = createLabels(markup);
  for (const time of ["09:00", "09:15", "09:30", "09:45"])
    assert.equal(
      labels.some((label) => label.includes(time)),
      false,
    );
  assert.ok(labels.includes("Создать запись: 28 сентября, 10:00, Анна"));
  assert.match(markup, /aria-label="09:00–10:00, Запись клиента"/);
  let selected = "";
  const card = AppointmentCard({
    appointment: {
      ...occupied,
      onClick: () => {
        selected = "existing";
      },
    },
    timeZone: props.timeZone,
    onClick: () => {
      selected = "fallback";
    },
  });
  card.props.onClick();
  assert.equal(selected, "existing");
});

test("an occupied employee does not remove free starts from another employee column", () => {
  const labels = createLabels(
    render({
      employees: [...props.employees, { id: "42", name: "Мария" }],
      appointments: [
        {
          id: "71",
          title: "Запись клиента",
          employeeId: "41",
          startsAt: `${date}T06:00:00Z`,
          endsAt: `${date}T07:00:00Z`,
        },
      ],
    }),
  );
  assert.equal(
    labels.includes("Создать запись: 28 сентября, 09:15, Анна"),
    false,
  );
  assert.ok(labels.includes("Создать запись: 28 сентября, 09:15, Мария"));
});

test("no creation permission leaves every kind of column without a create control", () => {
  for (const employees of [props.employees, []]) {
    const markup = render({
      employees,
      onSlotClick: undefined,
      pointVisits: [
        {
          id: "51",
          startsAtLocal: `${date}T12:30:00`,
          employeeName: "Мария",
          title: "Клиент",
          service: "Услуга",
        },
      ],
    });
    assert.deepEqual(createLabels(markup), []);
    assert.match(markup, /aria-label="Запись, 12:30/);
  }
});

for (const scaleMinutes of [5, 10, 15] as const) {
  test(`free starts respect the ${scaleMinutes}-minute grid and valid day boundaries`, () => {
    const labels = createLabels(render({ scaleMinutes }));
    assert.equal(labels.length, (13 * 60) / scaleMinutes);
    const minutes = labels.map((label) => {
      const [, h, m] = /, (\d{2}):(\d{2}),/.exec(label)!;
      return Number(h) * 60 + Number(m);
    });
    assert.equal(minutes[0], 8 * 60);
    assert.equal(minutes.at(-1), 21 * 60 - scaleMinutes);
    assert.ok(
      minutes.every(
        (minute) => minute >= 0 && minute < 1440 && minute % scaleMinutes === 0,
      ),
    );
  });
}

test("late-night records extend the grid to the final valid start, never 24:00", () => {
  const labels = createLabels(
    render({
      scaleMinutes: 5,
      pointVisits: [
        {
          id: "51",
          startsAtLocal: `${date}T23:45:00`,
          employeeId: "41",
          employeeName: "Анна",
          title: "Клиент",
          service: "Услуга",
        },
      ],
    }),
  );
  assert.ok(labels.includes("Создать запись: 28 сентября, 23:55, Анна"));
  assert.equal(
    labels.some((label) => label.includes("24:")),
    false,
  );
});
