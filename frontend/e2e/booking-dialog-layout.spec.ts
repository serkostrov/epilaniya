import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const origin = process.env.STORYBOOK_URL ?? "http://127.0.0.1:18095";
const evidence = resolve(
  import.meta.dirname,
  "../../docs/frontend-evidence/booking-layout-20261110",
);
type Trace = {
  requests: {
    code: string;
    operationKey: string;
    request: Record<string, unknown>;
  }[];
  clientsCreated: number;
  visitsCreated: number;
  rejectedResponse: boolean;
};
const trace = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { bookingStory: Trace }).bookingStory,
  );
async function open(page: Page, story: string) {
  await page.goto(
    `${origin}/iframe.html?id=booking-dialog-layout--${story}&viewMode=story`,
  );
  await expect(
    page.getByRole("heading", { name: "Новая запись", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Выбранные услуги" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: "Добавить услугу: Голени с коленями",
      exact: true,
    }),
  ).toBeVisible();
}
async function fillNewClient(page: Page) {
  await page
    .getByRole("combobox", { name: "Фамилия", exact: true })
    .fill("Демонстрационная");
  await page.getByRole("combobox", { name: "Имя", exact: true }).fill("Мария");
  await page
    .getByRole("combobox", { name: "Телефон", exact: true })
    .fill("+15555550102");
  await page
    .getByRole("combobox", { name: "Email", exact: true })
    .fill("maria@example.invalid");
}
test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) =>
    ["127.0.0.1", "localhost"].includes(new URL(route.request().url()).hostname)
      ? route.continue()
      : route.abort(),
  );
  page.on("close", () => expect(errors).toEqual([]));
  mkdirSync(evidence, { recursive: true });
});

test("services appear above catalog and update the duration and exact total", async ({
  page,
}) => {
  await open(page, "existing-client");
  await expect(page.getByText("5 890,00 ₽", { exact: true })).toBeVisible();
  const selected = await page
    .getByRole("heading", { name: "Выбранные услуги" })
    .boundingBox();
  const search = await page
    .getByRole("textbox", { name: "Поиск по услугам" })
    .boundingBox();
  expect(selected!.y).toBeLessThan(search!.y);
  const allServices = page.locator("details").filter({
    has: page.locator(":scope > summary", { hasText: "Все услуги" }),
  });
  await expect(allServices).not.toHaveAttribute("open");
  await page
    .getByRole("textbox", { name: "Поиск по услугам" })
    .fill("Уход за лицом");
  await page
    .getByRole("button", {
      name: "Добавить услугу: Уход за лицом",
      exact: true,
    })
    .click();
  await expect(page.getByText("8 390,00 ₽", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Окончание", { exact: true })).toContainText(
    "15:00",
  );
  await page
    .getByRole("button", { name: "Удалить выбранную услугу 3", exact: true })
    .click();
  await expect(page.getByText("5 890,00 ₽", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Окончание", { exact: true })).toContainText(
    "14:00",
  );
});

test("expanded service keeps compact fields in one row and recalculates the line", async ({
  page,
}) => {
  await open(page, "existing-client");
  const card = page
    .locator("li")
    .filter({
      has: page.locator("summary", {
        hasText: "Молочный пилинг + восстанавливающая маска",
      }),
    })
    .first();
  await card.locator("summary").click();
  const quantity = card.getByLabel("Количество", { exact: true });
  const price = card.getByLabel("Цена", { exact: true });
  const discount = card.getByLabel("Скидка, %", { exact: true });
  const total = card.getByLabel("Итого", { exact: true });
  await expect(price).toHaveValue("1 690,00 ₽");
  await expect(price).toHaveAttribute("readonly", "");
  const bounds = await Promise.all(
    [quantity, price, discount, total].map((control) => control.boundingBox()),
  );
  expect(
    Math.max(...bounds.map((box) => box!.y)) -
      Math.min(...bounds.map((box) => box!.y)),
  ).toBeLessThan(2);
  for (const box of bounds) expect(box!.width).toBeLessThanOrEqual(140);
  await quantity.fill("2");
  await discount.fill("10");
  await expect(total).toHaveValue("3 042,00 ₽");
  await expect(page.getByText("7 242,00 ₽", { exact: true })).toBeVisible();
  await page.screenshot({
    path: resolve(evidence, "compact-fields-desktop.png"),
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await quantity.scrollIntoViewIfNeeded();
  const dialog = await page.getByRole("dialog").boundingBox();
  for (const control of [quantity, price, discount, total]) {
    const box = await control.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(dialog!.x);
    expect(box!.x + box!.width).toBeLessThanOrEqual(dialog!.x + dialog!.width);
  }
  await page.screenshot({
    path: resolve(evidence, "compact-fields-mobile.png"),
  });
});

test("automatic apparatus selection hides the picker while older backend keeps it", async ({
  page,
}) => {
  await open(page, "automatic-resource");
  const card = page
    .locator("li")
    .filter({
      has: page.locator("summary", { hasText: "RF тела + вакуумный массаж" }),
    })
    .first();
  await card.locator("summary").click();
  await expect(page.getByText("Аппарат подбирается автоматически", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Абонемент или сертификат", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: /^Аппарат/ })).toHaveCount(0);
  await page
    .getByRole("button", { name: "Создать запись", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Новая запись", exact: true }),
  ).toHaveCount(0);
  const request = (await trace(page)).requests.find(
    (request) => request.code === "WF-04",
  )!.request;
  expect(request.resourceId).toBeUndefined();
  expect(
    (request.items as Record<string, unknown>[])[0].resourceId,
  ).toBeUndefined();
  expect((request.items as Record<string, unknown>[])[0].clientProductUnitId).toBeUndefined();
  await open(page, "legacy-resource");
  await expect(
    page.getByRole("combobox", { name: /^Аппарат/ }).first(),
  ).toBeVisible();
});

test("client fields stay inline and preserve their draft when the visit time changes", async ({
  page,
}) => {
  await open(page, "new-client");
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await fillNewClient(page);
  await page.getByLabel("Начало *", { exact: true }).click();
  await page.getByLabel("Время вручную", { exact: true }).fill("13:00");
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("combobox", { name: "Имя", exact: true }),
  ).toHaveValue("Мария");
  await expect(page.getByLabel("Окончание", { exact: true })).toContainText(
    "15:00",
  );
  await page
    .getByRole("button", { name: "Создать клиента", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Демонстрационная Мария", exact: true }),
  ).toBeVisible();
  await expect.poll(async () => (await trace(page)).clientsCreated).toBe(1);
  await expect(
    page.getByRole("button", { name: "Создать запись", exact: true }),
  ).toBeEnabled();
  await page
    .getByRole("button", { name: "Создать запись", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Новая запись", exact: true }),
  ).toHaveCount(0);
  const recorded = await trace(page);
  expect(recorded.visitsCreated).toBe(1);
  expect(
    recorded.requests.find((request) => request.code === "WF-04")?.request
      .clientId,
  ).toBe("63");
});

test("client suggestions support keyboard selection without creating a duplicate", async ({
  page,
}) => {
  await open(page, "new-client");
  const name = page.getByRole("combobox", { name: "Имя", exact: true });
  await name.fill("Анна");
  await expect(
    page.getByRole("option", {
      name: "Иванова Анна Сергеевна",
      exact: true,
    }),
  ).toBeVisible();
  await name.press("ArrowDown");
  await name.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Иванова Анна Сергеевна", exact: true }),
  ).toBeVisible();
  expect((await trace(page)).clientsCreated).toBe(0);
  await expect(
    page.getByRole("button", { name: "Создать запись", exact: true }),
  ).toBeEnabled();
});

test("a lost client response locks the booking and repeats the same request", async ({
  page,
}) => {
  await open(page, "lost-client-response");
  await fillNewClient(page);
  await page
    .getByRole("button", { name: "Создать клиента", exact: true })
    .click();
  await expect(
    page.getByRole("button", {
      name: "Повторить сохранённый запрос",
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByLabel("Начало *", { exact: true })).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Создать запись", exact: true }),
  ).toBeDisabled();
  await page
    .getByRole("button", { name: "Повторить сохранённый запрос", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Демонстрационная Мария", exact: true }),
  ).toBeVisible();
  const recorded = await trace(page);
  const requests = recorded.requests.filter(
    (request) => request.code === "WF-01",
  );
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
  expect(recorded.clientsCreated).toBe(1);
});

test("a lost booking response retains its exact body and operation key", async ({
  page,
}) => {
  await open(page, "lost-visit-response");
  await page
    .getByRole("button", { name: "Создать запись", exact: true })
    .click();
  await expect(
    page.getByRole("button", {
      name: "Повторить сохранённый запрос",
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByLabel("Начало *", { exact: true })).toBeDisabled();
  await page
    .getByRole("button", { name: "Повторить сохранённый запрос", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Новая запись", exact: true }),
  ).toHaveCount(0);
  const recorded = await trace(page);
  expect(recorded.requests).toHaveLength(2);
  expect(recorded.requests[1]).toEqual(recorded.requests[0]);
  expect(recorded.visitsCreated).toBe(1);
});

test("an unknown client request from the previous layout keeps its legacy context and body", async ({
  page,
}) => {
  await open(page, "lost-client-response");
  await fillNewClient(page);
  await page
    .getByRole("button", { name: "Создать клиента", exact: true })
    .click();
  await expect(
    page.getByRole("button", {
      name: "Повторить сохранённый запрос",
      exact: true,
    }),
  ).toBeVisible();
  const retained = await page.evaluate(() => {
    const key = "epilaniya:intent:v1:9001:9000:WF-01";
    const stored = JSON.parse(sessionStorage.getItem(key)!);
    const context = JSON.parse(stored.contextKey);
    stored.contextKey = JSON.stringify([
      context[0],
      context[1],
      context[2],
      "20",
      "2026-11-12T12:00:00",
      context[3],
      context[4],
    ]);
    sessionStorage.setItem(key, JSON.stringify(stored));
    return stored;
  });
  await open(page, "new-client");
  await expect(
    page.getByRole("button", {
      name: "Повторить сохранённый запрос",
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Повторить сохранённый запрос", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Демонстрационная Мария", exact: true }),
  ).toBeVisible();
  const request = (await trace(page)).requests.find(
    (request) => request.code === "WF-01",
  )!;
  expect(request.operationKey).toBe(retained.key);
  expect(request.request).toEqual(retained.request);
});

test("a client request from another branch is retained without locking this booking", async ({
  page,
}) => {
  await open(page, "lost-client-response");
  await fillNewClient(page);
  await page
    .getByRole("button", { name: "Создать клиента", exact: true })
    .click();
  await expect(
    page.getByRole("button", {
      name: "Повторить сохранённый запрос",
      exact: true,
    }),
  ).toBeVisible();
  const retained = await page.evaluate(() => {
    const key = "epilaniya:intent:v1:9001:9000:WF-01";
    const stored = JSON.parse(sessionStorage.getItem(key)!);
    const context = JSON.parse(stored.contextKey);
    context[2] = "11";
    stored.contextKey = JSON.stringify(context);
    const serialized = JSON.stringify(stored);
    sessionStorage.setItem(key, serialized);
    return serialized;
  });
  await open(page, "new-client");
  await expect(
    page.getByText("Создание клиента сохранено в другой форме", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByLabel("Начало *", { exact: true })).toBeEnabled();
  await expect(
    page.getByRole("button", {
      name: "Проверил результат — забыть сохранённый запрос",
      exact: true,
    }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Вернуться к выбору клиента", exact: true })
    .click();
  await expect(
    page.getByRole("combobox", { name: "Клиент", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() =>
      sessionStorage.getItem("epilaniya:intent:v1:9001:9000:WF-01"),
    ),
  ).toBe(retained);
  expect((await trace(page)).requests).toHaveLength(0);
});

test("responsive dialog keeps the save button visible and has no WCAG A/AA violations", async ({
  page,
}) => {
  await open(page, "new-client");
  for (const viewport of [
    { width: 1750, height: 1440 },
    { width: 1440, height: 1000 },
    { width: 1280, height: 520 },
    { width: 390, height: 844 },
    { width: 320, height: 760 },
  ]) {
    await page.setViewportSize(viewport);
    await expect
      .poll(() =>
        page
          .getByRole("dialog")
          .evaluate(
            (element) => element.scrollWidth <= element.clientWidth + 1,
          ),
      )
      .toBe(true);
    await expect(
      page.getByRole("button", { name: "Создать запись", exact: true }),
    ).toBeInViewport();
    await expect
      .poll(async () => {
        const box = await page.getByRole("dialog").boundingBox();
        return Boolean(
          box && box.x >= 0 && box.x + box.width <= viewport.width + 1,
        );
      })
      .toBe(true);
    await page.screenshot({
      path: resolve(evidence, `new-client-${viewport.width}.png`),
    });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  const audit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(
    audit.violations.map((item) => ({ id: item.id, nodes: item.nodes.length })),
  ).toEqual([]);
});


test("new booking keeps its selected status and goods when switching tabs", async ({ page }) => {
  await open(page, "existing-client");
  await page.getByRole("radio", { name: "Подтвердил", exact: true }).click();
  await expect(page.getByRole("radio", { name: "Подтвердил", exact: true })).toBeChecked();
  await page.getByRole("tab", { name: "Товары", exact: true }).click();
  await page.getByRole("combobox", { name: "Добавить товар", exact: true }).click();
  await page.getByRole("option", { name: /Демонстрационный крем/ }).click();
  await expect(page.getByRole("region", { name: "Выбранные товары" })).toBeVisible();
  await expect(page.getByText("6 790,00 ₽", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Услуги", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Выбранные услуги" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Данные клиента" })).toBeVisible();
  await page.getByRole("button", { name: "Создать запись", exact: true }).click();
  await expect.poll(async () => (await trace(page)).visitsCreated).toBe(1);
  const request = (await trace(page)).requests.find((item) => item.code === "WF-04")?.request;
  expect(request).toMatchObject({ initialStateId: "83", retailItems: [{ retailItemId: "95" }] });
});

test("selected client note and birth date save inline without closing the booking", async ({ page }) => {
  await open(page, "existing-client");
  const client = page.getByRole("region", { name: "Клиент записи" });
  await expect(client.getByText("Оказанные визиты", { exact: true })).toBeVisible();
  await expect(client.getByText("Данные на", { exact: true })).toHaveCount(0);

  await client.getByRole("button", { name: "Изменить заметку клиента" }).click();
  await client.getByRole("textbox", { name: "Заметка клиента" }).fill("Синтетическая заметка");
  await client.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(client.getByText("Синтетическая заметка", { exact: true })).toBeVisible();

  await client.getByRole("button", { name: "Изменить дату рождения" }).click();
  await client.getByLabel("Дата рождения", { exact: true }).fill("1990-05-14");
  await client.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(client.getByText("14 мая 1990 г.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Создать запись" })).toBeEnabled();

  const writes = (await trace(page)).requests.filter((request) => request.code === "WF-01");
  expect(writes.map(({ request }) => request)).toEqual([
    { networkId: "9000", clientId: "60", expectedRevision: 1, note: "Синтетическая заметка" },
    { networkId: "9000", clientId: "60", expectedRevision: 2, birthDate: "1990-05-14" },
  ]);
});
