import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
await page.route("https://yandex.ru/map-widget/**", (route) => route.fulfill({ contentType: "text/html", body: "<p>TEST map</p>" }));
await page.route("https://api-maps.yandex.ru/frame/v1/**", (route) => route.fulfill({ contentType: "text/html", body: "<p>TEST map</p>" }));
const nextAssetPaths = [];
const staticMapRequests = [];
page.on("request", (request) => {
  const url = new URL(request.url());
  const pathname = url.pathname;
  if (pathname.includes("/_next/")) nextAssetPaths.push(pathname);
  if (url.hostname === "static-maps.yandex.ru") staticMapRequests.push(request.url());
});
const config = {
  id: "epilaniya-demo",
  version: "fixture-1",
  title: "Онлайн-запись",
  legalReady: false,
  testMode: true,
  frameOrigin: "http://127.0.0.1:18086",
  consents: [{ id: "test-consent", text: "Тестовое согласие", required: true }],
};
const catalog = {
  config,
  branches: [{ id: "10", name: "TEST — филиал А", address: "Тестовый адрес", timezone: "Europe/Moscow", openingHours: { weekdays: [1, 2, 3, 4, 5, 6, 7], from: "09:00", to: "20:00" }, mapUrl: null }],
  employees: [],
  services: [{ id: "20", branchId: "10", name: "Тестовая услуга", category: "Услуги", priceMinor: "150000", durationMinutes: 30 }],
};
let catalogFails = false;
let catalogMalformed = false;
let bootstrapMalformed = false;
let bootstrapCount = 0;
let releaseFirstBootstrap;
let firstBootstrapStarted;
const firstBootstrapRequested = new Promise((resolve) => { firstBootstrapStarted = resolve; });
const firstBootstrapPending = new Promise((resolve) => { releaseFirstBootstrap = resolve; });
let releaseOldSlots;
let oldSlotsStarted;
const oldSlotsRequested = new Promise((resolve) => { oldSlotsStarted = resolve; });
const oldSlotsPending = new Promise((resolve) => { releaseOldSlots = resolve; });
let releaseFirstBook;
let firstBookStarted;
const firstBookRequested = new Promise((resolve) => { firstBookStarted = resolve; });
const firstBookPending = new Promise((resolve) => { releaseFirstBook = resolve; });
const books = [];
const headersFor = (request) => ({
  "access-control-allow-origin": request.headers().origin ?? "*",
  "access-control-allow-headers": "Content-Type, X-Widget-Session, Idempotency-Key",
});

await page.route("**/public/booking/epilaniya-demo/*", async (route) => {
  const request = route.request();
  const headers = headersFor(request);
  if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
  const action = new URL(request.url()).pathname.split("/").at(-1);
  if (action === "bootstrap") {
    const index = ++bootstrapCount;
    if (index === 1) {
      firstBootstrapStarted();
      await firstBootstrapPending;
      return route.fulfill({ headers, json: { config, session: "stale-token" } }).catch(() => {});
    }
    if (bootstrapMalformed)
      return route.fulfill({ status: 502, headers, contentType: "text/html", body: "<html>gateway</html>" });
    return route.fulfill({ headers, json: { config, session: `fixture-token-${index}` } });
  }
  if (action === "catalog") {
    return route.fulfill(catalogFails
      ? { status: 503, headers, json: { ok: false, error: { message: "Каталог недоступен" } } }
      : catalogMalformed
        ? { headers, json: {} }
      : { headers, json: catalog });
  }
  if (action === "slots") {
    const date = request.postDataJSON().date;
    if (date === "2099-01-02") {
      oldSlotsStarted();
      await oldSlotsPending;
    }
    if (date === "2099-01-04") {
      return route.fulfill({ status: 502, headers, contentType: "text/html", body: "<html>gateway</html>" });
    }
    const old = date === "2099-01-02";
    const latest = date === "2099-01-03";
    return route.fulfill({ headers, json: {
      slots: [{ startsAt: `${date}T07:00:00.000Z`, label: old ? "12:00" : latest ? "13:00" : "10:00" }],
      totalMinor: old ? "300000" : latest ? "400000" : "150000",
      durationMinutes: old ? 35 : latest ? 40 : 30,
      slotStepMinutes: 15,
      openingHours: { weekdays: [1, 2, 3, 4, 5, 6, 7], from: "09:00", to: "20:00" },
    } });
  }
  if (action === "book") {
    books.push({ body: request.postData(), key: request.headers()["idempotency-key"], token: request.headers()["x-widget-session"] });
    if (books.length === 1) {
      firstBookStarted();
      await firstBookPending;
      return route.fulfill({ status: 502, headers, contentType: "text/html", body: "<html>gateway</html>" });
    }
    if (books.length === 2)
      return route.fulfill({ status: 401, headers, json: { ok: false, error: { code: "EMBED_SESSION_EXPIRED", message: "Откройте форму записи заново" } } });
    return route.fulfill({ headers, json: { ok: true, booking: {
      reference: "FIXTURE-BOOKING", startsAt: request.postDataJSON().startsAt,
      endsAt: new Date(Date.parse(request.postDataJSON().startsAt) + 30 * 60000).toISOString(), totalMinor: "150000",
    } } });
  }
  throw Error(`Unexpected action ${action}`);
});

try {
  await page.goto("http://127.0.0.1:18088/");
  const launch = page.getByRole("button", { name: "Онлайн-запись", exact: true });
  await launch.click();
  await firstBootstrapRequested;
  await page.getByRole("button", { name: "Закрыть запись" }).click();
  await launch.click();
  releaseFirstBootstrap();
  const frame = page.frameLocator('iframe[title="Форма онлайн-записи"]');
  await expect(frame.getByRole("button", { name: /TEST — филиал А/ })).toHaveAttribute("aria-pressed", "true");
  await frame.getByRole("button", { name: /TEST — филиал А/ }).click();
  await expect.poll(async () => new URL(await page.locator('iframe[title="Форма онлайн-записи"]').getAttribute("src")).pathname).toBe("/book/");
  await frame.getByRole("button", { name: "Продолжить" }).click();
  await frame.getByRole("button", { name: "Продолжить" }).click();
  await frame.getByRole("checkbox", { name: "Тестовая услуга" }).check();
  await frame.getByRole("button", { name: "Продолжить" }).click();
  await frame.getByLabel("Дата").fill("2099-01-02");
  await oldSlotsRequested;
  await frame.getByLabel("Дата").fill("2099-01-03");
  await expect(frame.getByRole("button", { name: "13:00" })).toBeVisible();
  releaseOldSlots();
  await expect(frame.getByRole("button", { name: "12:00" })).toHaveCount(0);
  await expect(frame.getByText("40 мин", { exact: true })).toBeVisible();

  await frame.getByLabel("Дата").fill("2099-01-04");
  await expect(frame.getByText("Сервис записи вернул некорректный ответ. Попробуйте снова.")).toBeVisible();
  await expect(frame.getByText("40 мин", { exact: true })).toHaveCount(0);

  catalogFails = true;
  await frame.getByRole("button", { name: "Закрыть запись" }).click();
  await launch.click();
  await expect(frame.getByText("Каталог недоступен")).toBeVisible();
  await expect(frame.getByRole("checkbox", { name: "Тестовая услуга" })).toHaveCount(0);
  catalogFails = false;
  catalogMalformed = true;
  await frame.getByRole("button", { name: "Повторить загрузку" }).click();
  await expect(frame.getByText("Сервис записи вернул некорректный ответ. Попробуйте снова.")).toBeVisible();
  await expect(frame.getByRole("checkbox", { name: "Тестовая услуга" })).toHaveCount(0);
  catalogMalformed = false;
  await frame.getByRole("button", { name: "Повторить загрузку" }).click();
  await expect(frame.getByRole("checkbox", { name: "Тестовая услуга" })).toBeVisible();
  await expect(frame.getByRole("checkbox", { name: "Тестовая услуга" })).toBeChecked();
  await frame.getByRole("button", { name: "Продолжить" }).click();
  await frame.getByLabel("Дата").fill("2099-01-05");
  await frame.getByRole("button", { name: "10:00" }).click();
  await frame.getByRole("button", { name: "Продолжить" }).click();
  await frame.getByRole("button", { name: "Продолжить" }).click();
  await frame.getByLabel("Имя *").fill("Тест");
  await frame.getByLabel("Телефон *").fill("+79990000000");
  await frame.getByRole("checkbox", { name: "Тестовое согласие" }).check();
  await frame.getByRole("button", { name: "Записаться" }).click();
  await firstBookRequested;
  await expect(frame.getByRole("status")).toContainText("Отправляем заявку");
  await expect(frame.getByRole("button", { name: "Назад" })).toBeDisabled();
  await expect(frame.getByLabel("Имя *")).toBeDisabled();
  releaseFirstBook();
  await expect(frame.getByText("Сервис записи вернул некорректный ответ. Попробуйте снова.")).toBeVisible();
  await expect(frame.getByRole("button", { name: "Назад" })).toBeDisabled();
  await expect(frame.getByLabel("Имя *")).toBeDisabled();
  await frame.getByRole("button", { name: "Повторить отправку" }).click();
  await expect(frame.getByText("Подключение обновлено. Повторите отправку.")).toBeVisible();
  assert.equal(books.length, 2);
  await expect(frame.getByLabel("Имя *")).toBeDisabled();
  await frame.getByRole("button", { name: "Повторить отправку" }).click();
  await expect(frame.getByRole("heading", { name: "Вы записаны" })).toBeVisible();
  await expect(frame.getByText("TEST — филиал А")).toBeVisible();
  assert.equal(books.length, 3);
  assert.equal(books[0].body, books[1].body);
  assert.equal(books[0].key, books[1].key);
  assert.equal(books[0].body, books[2].body);
  assert.equal(books[0].key, books[2].key);
  assert.notEqual(books[1].token, books[2].token);
  assert.ok(books[0].key);

  catalogFails = true;
  await frame.getByRole("button", { name: "Готово" }).click();
  await launch.click();
  await expect(frame.getByRole("heading", { name: "Вы записаны" })).toBeVisible();
  await expect(frame.getByText("TEST — филиал А")).toBeVisible();
  await frame.getByRole("button", { name: "Готово" }).click();
  bootstrapMalformed = true;
  await launch.click();
  await expect(page.getByText("Сервис записи вернул некорректный ответ Закройте форму и попробуйте снова.")).toBeVisible();
  await expect(page.locator('iframe[title="Форма онлайн-записи"]')).toBeHidden();
  await page.getByRole("button", { name: "Закрыть запись" }).click();
  bootstrapMalformed = false;
  await launch.click();
  await expect(frame.getByRole("heading", { name: "Вы записаны" })).toBeVisible();

  catalogFails = false;
  await page.goto("http://127.0.0.1:18086/book?branch=10");
  const direct = page.getByRole("main");
  await expect(direct.getByRole("button", { name: /TEST — филиал А/ })).toHaveAttribute("aria-pressed", "true");
  await expect(direct.locator(".branch-preview")).toHaveCount(1);
  await direct.getByRole("tab", { name: "На карте" }).click();
  const map = direct.locator("iframe.map");
  await expect(map).toHaveAttribute("src", /yandex\.ru\/map-widget\/v1\/\?text=/);
  const mapUrl = new URL(await map.getAttribute("src"));
  assert.equal(mapUrl.searchParams.get("text"), "TEST — филиал А, Тестовый адрес");
  assert.equal(mapUrl.searchParams.has("ll"), false);
  await expect(map).toHaveAttribute("loading", "eager");
  catalog.branches[0].mapUrl = "https://api-maps.yandex.ru/frame/v1/-/TEST_POINT?lang=ru_RU";
  await page.reload();
  await page.getByRole("tab", { name: "На карте" }).click();
  await expect(page.locator("iframe.map")).toHaveAttribute("src", catalog.branches[0].mapUrl);
  assert.ok(await page.locator("iframe.map").evaluate((frame) =>
    Boolean(frame.compareDocumentPosition(document.querySelector(".map-branch-list")) & Node.DOCUMENT_POSITION_FOLLOWING)));
  catalog.branches[0].mapPoint = { lon: 37.62007, lat: 55.75363 };
  catalog.branches.push({ id: "11", name: "TEST — филиал Б", address: "Другой тестовый адрес", timezone: "Europe/Moscow", mapUrl: null, mapPoint: { lon: 37.65, lat: 55.76 } });
  await page.goto("http://127.0.0.1:18086/book");
  await expect(page.locator(".branch-preview")).toHaveCount(2);
  await expect(page.getByText("Схема · точная карта во вкладке").first()).toBeVisible();
  await page.getByRole("tab", { name: "На карте" }).click();
  const overview = new URL(await page.locator("iframe.map").getAttribute("src"));
  assert.equal(overview.searchParams.get("ll"), "37.635035,55.756815");
  assert.equal(overview.searchParams.get("pt")?.split("~").length, 2);
  await page.getByRole("button", { name: "TEST — филиал Б", exact: true }).click();
  await expect(page.locator("iframe.map")).toHaveAttribute("src", /ll=37\.65%2C55\.76/);
  await expect(page.getByText("Другой тестовый адрес")).toBeVisible();
  await page.getByRole("button", { name: "Записаться", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Выберите специалиста" })).toBeVisible();
  await page.goto("http://127.0.0.1:18086/book?branch=10");
  await page.getByRole("tab", { name: "На карте" }).click();
  await expect(page.locator("iframe.map")).toHaveAttribute("src", /ll=37\.62007%2C55\.75363/);
  assert.equal(staticMapRequests.length, 0);
  assert.ok(nextAssetPaths.length > 0);
  assert.ok(nextAssetPaths.every((pathname) => pathname.startsWith("/book/_next/")), nextAssetPaths.join("\n"));
  await page.goto("http://127.0.0.1:18086/book?branch=999");
  await expect(page.getByRole("button", { name: /TEST — филиал А/ })).toHaveAttribute("aria-pressed", "false");
  console.log("Widget regression fixtures passed: bootstrap reopen, slot race, quote reset, catalog refresh, retry key, receipt snapshot");
} finally {
  releaseFirstBootstrap?.();
  releaseOldSlots?.();
  releaseFirstBook?.();
  await browser.close();
}
