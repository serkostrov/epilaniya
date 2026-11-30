import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdir } from "node:fs/promises";
import {
  scheduleFixture,
  scheduleUrl,
  openScheduleDay,
  fillScheduleTime,
} from "./schedule-ui-fixture";

const evidence = "../.runtime/current-schedule-evidence";
test.beforeAll(async () => {
  await mkdir(evidence, { recursive: true });
});

test("основной график: создание, изменение и удаление перерыва из дня", async ({
  page,
  context,
}) => {
  const state = await scheduleFixture(page, context);
  await page.goto(scheduleUrl);
  await expect(
    page.getByRole("button", {
      name: "Анна Соколова, 2026-11-10: рабочий день и перерывы",
      exact: true,
    }),
  ).toBeVisible();
  await page.screenshot({
    path: `${evidence}/schedule-desktop.png`,
    fullPage: true,
  });
  await openScheduleDay(page);
  await expect(
    page.getByRole("group", { name: "Перерыв 13:00–13:30", exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: `${evidence}/schedule-day-breaks.png`,
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "Добавить перерыв", exact: true })
    .click();
  await fillScheduleTime(page, "Начало", "15:00");
  await fillScheduleTime(page, "Окончание", "15:15");
  await page.screenshot({
    path: `${evidence}/schedule-break-editor.png`,
    fullPage: true,
  });
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(
    page.getByRole("group", { name: "Перерыв 15:00–15:15", exact: true }),
  ).toBeVisible();
  expect(state.requests.at(-1)?.request).toMatchObject({
    mode: "work_interval",
    kind: "break",
    employeeId: "103",
    branchId: "102",
  });
  await page.screenshot({ path: `${evidence}/schedule-day-breaks.png`, fullPage: true });
  const row = page.getByRole("group", {
    name: "Перерыв 15:00–15:15",
    exact: true,
  });
  await row.getByRole("button", { name: "Изменить", exact: true }).click();
  await fillScheduleTime(page, "Окончание", "15:30");
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(
    page.getByRole("group", { name: "Перерыв 15:00–15:30", exact: true }),
  ).toBeVisible();
  expect(state.requests.at(-1)?.request).toMatchObject({ expectedRevision: 1 });
  const updated = page.getByRole("group", {
    name: "Перерыв 15:00–15:30",
    exact: true,
  });
  await updated
    .getByRole("button", { name: "Удалить перерыв", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Удалить перерыв", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Рабочий день и перерывы" }),
  ).toBeVisible();
  await expect(
    page.getByRole("group", { name: "Перерыв 15:00–15:30", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("group", { name: "Рабочее время 09:00–18:00", exact: true }),
  ).toBeVisible();
  expect(state.requests.at(-1)?.request).toMatchObject({
    mode: "work_interval_delete",
    intervals: [{ expectedRevision: 2 }],
  });
});

test("неизвестный результат повторяется с исходным запросом и ключом", async ({
  page,
  context,
}) => {
  const state = await scheduleFixture(page, context);
  await openScheduleDay(page);
  await page
    .getByRole("button", { name: "Удалить перерыв", exact: true })
    .click();
  state.failNext = "WORKFLOW_EXECUTION_FAILED";
  await page
    .getByRole("button", { name: "Удалить перерыв", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Повторить тот же запрос", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Рабочий день и перерывы" }),
  ).toBeVisible();
  expect(state.requests).toHaveLength(2);
  expect(state.requests[0]).toEqual(state.requests[1]);
});

test("конфликт версии требует перечитать график перед удалением", async ({
  page,
  context,
}) => {
  const state = await scheduleFixture(page, context);
  await openScheduleDay(page);
  await page
    .getByRole("button", { name: "Удалить перерыв", exact: true })
    .click();
  state.failNext = "REVISION_CONFLICT";
  await page
    .getByRole("button", { name: "Удалить перерыв", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Перечитать расписание" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Удалить перерыв", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Перечитать расписание" }).click();
  await expect(
    page.getByRole("heading", { name: "Рабочий день и перерывы" }),
  ).toBeVisible();
  expect(state.requests).toHaveLength(1);
});

test("график доступен для чтения без права изменения", async ({
  page,
  context,
}) => {
  const state = await scheduleFixture(page, context, false);
  await page.goto(scheduleUrl);
  await expect(
    page.getByRole("button", {
      name: "Анна Соколова, 2026-11-10: рабочий день и перерывы",
      exact: true,
    }),
  ).toBeDisabled();
  expect(state.requests).toHaveLength(0);
});

test("ссылка на старый интервал сохраняет просмотр неактивного сотрудника", async ({
  page,
  context,
}) => {
  const state = await scheduleFixture(page, context);
  state.rows.employees[0].status = "inactive";
  state.rows.employee_branches[0].active = false;
  await page.goto(`${scheduleUrl}&employee=103`);
  await page
    .getByRole("button", {
      name: "Анна Соколова, 2026-11-10: рабочий день и перерывы",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("group", { name: "Перерыв 13:00–13:30", exact: true }),
  ).toBeVisible();
});

test("незавершённое удаление не переносится на другого сотрудника", async ({
  page,
  context,
}) => {
  const state = await scheduleFixture(page, context);
  await openScheduleDay(page);
  await page
    .getByRole("button", { name: "Удалить перерыв", exact: true })
    .click();
  state.failNext = "WORKFLOW_EXECUTION_FAILED";
  await page
    .getByRole("button", { name: "Удалить перерыв", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Повторить тот же запрос" }),
  ).toBeVisible();
  await page.goto(`${scheduleUrl}&employee=104`);
  await page
    .getByRole("button", {
      name: "Мария Волкова, 2026-11-10: рабочий день и перерывы",
      exact: true,
    })
    .click();
  await page
    .getByRole("button", { name: "Удалить перерыв", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Удалить перерыв", exact: true }),
  ).toBeDisabled();
  expect(state.requests).toHaveLength(1);
  const retained = await page.evaluate(() =>
    JSON.parse(sessionStorage.getItem("epilaniya:intent:v1:901:100:WF-04")!),
  );
  expect(retained.request.employeeId).toBe("103");
  expect(retained.state).toBe("unknown");
});

test("мобильный редактор дня доступен с клавиатуры и не выходит за экран", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await scheduleFixture(page, context);
  await openScheduleDay(page);
  await page.screenshot({
    path: `${evidence}/schedule-mobile.png`,
    fullPage: true,
  });
  const dialog = page.getByRole("dialog");
  const box = await dialog.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  const result = await new AxeBuilder({ page })
    .include('[role="dialog"]')
    .analyze();
  expect(result.violations).toEqual([]);
});

test("настройки оставляют отсутствия сотрудника и интервалы аппаратов", async ({
  page,
  context,
}) => {
  await scheduleFixture(page, context);
  await page.goto("/settings/work_intervals");
  await page
    .getByRole("button", { name: "Добавить интервал", exact: true })
    .click();
  await expect(
    page.getByRole("radio", { name: "Отсутствие", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("radio", { name: "Перерыв", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("radio", { name: "Аппарат", exact: true }).click();
  await expect(
    page.getByRole("radio", { name: "Перерыв", exact: true }),
  ).toBeVisible();
});

test("журнал открывает общий редактор перерыва и сохраняет контекст перехода", async ({
  page,
  context,
}) => {
  const state = await scheduleFixture(page, context);
  await page.goto("/calendar?date=2026-11-10&view=day");
  const menu = page.getByRole("button", {
    name: "График сотрудника Анна Соколова, 2026-11-10",
    exact: true,
  });
  await menu.click();
  await page
    .getByRole("menuitem", { name: "Добавить перерыв", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Добавить перерыв", exact: true }),
  ).toBeVisible();
  await fillScheduleTime(page, "Начало", "16:00");
  await fillScheduleTime(page, "Окончание", "16:15");
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(state.requests.at(-1)?.request).toMatchObject({
    kind: "break",
    employeeId: "103",
    branchId: "102",
    startsAt: "2026-11-10T13:00:00Z",
  });
  await menu.click();
  await page
    .getByRole("menuitem", { name: "Настроить график", exact: true })
    .click();
  await expect(page).toHaveURL(
    /\/employees\?tab=schedule&branch=102&employee=103&date=2026-11-10/,
  );
  await expect(
    page.getByRole("combobox", { name: "Сотрудник", exact: true }),
  ).toHaveValue("103");
});
