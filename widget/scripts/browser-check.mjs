import { chromium, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const out = process.env.WIDGET_PROOF_DIR
  ? pathToFileURL(path.resolve(process.env.WIDGET_PROOF_DIR) + path.sep)
  : new URL("../../docs/widget-evidence/", import.meta.url);
const demoOrigin = process.env.WIDGET_DEMO_ORIGIN ?? "http://127.0.0.1:18087";
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
let calls = [],
  submitCount = 0,
  failFirst = true;
const expectedAttribution = {
  utmSource: "search",
  utmMedium: "cpc",
  utmCampaign: "осень",
  utmContent: "banner",
  utmTerm: "лазер",
};
const errors = [];
page.on("console", (m) => {
  if (m.type() === "error" && !m.text().includes("409 (Conflict)"))
    errors.push(m.text());
});
page.on("pageerror", (e) => errors.push(e.message));
const config = {
  id: "epilaniya-demo",
  version: "1",
  title: "Онлайн-запись",
  legalReady: false,
  testMode: true,
  frameOrigin: "http://127.0.0.1:18086",
  consents: [
    {
      id: "test-consent",
      text: "Тестовое согласие для проверки формы",
      required: true,
    },
  ],
};
const catalog = {
  config,
  branches: [
    {
      id: "10",
      name: "TEST — филиал А",
      address: "Тестовый адрес",
      timezone: "Europe/Moscow",
      openingHours: { weekdays: [1, 2, 3, 4, 5, 6, 7], from: "09:00", to: "20:00" },
      mapUrl: null,
    },
    {
      id: "11",
      name: "TEST — филиал Б",
      address: "Другой адрес",
      timezone: "Europe/Moscow",
      mapUrl: null,
    },
  ],
  employees: [
    {
      id: "40",
      name: "Тестовый специалист",
      branchIds: ["10", "11"],
      serviceIds: ["20", "21"],
    },
  ],
  services: [
    {
      id: "20",
      branchId: "10",
      name: "Лазерная эпиляция — голени",
      category: "Лазерная эпиляция",
      priceMinor: "150000",
      durationMinutes: 30,
    },
    {
      id: "21",
      branchId: "10",
      name: "Лазерная эпиляция — руки",
      category: "Лазерная эпиляция",
      priceMinor: "100000",
      durationMinutes: 20,
    },
  ],
};
await page.route("**/public/booking/epilaniya-demo/*", async (route) => {
  const req = route.request(),
    action = new URL(req.url()).pathname.split("/").at(-1);
  calls.push(action);
  const headers = {
    "access-control-allow-origin": req.headers().origin ?? "*",
    "access-control-allow-headers":
      "Content-Type, X-Widget-Session, Idempotency-Key",
  };
  if (req.method() === "OPTIONS")
    return route.fulfill({ status: 204, headers });
  let json;
  if (action === "bootstrap")
    json = { config, session: "BROWSER-FIXTURE-NO-REAL-TOKEN" };
  if (action === "catalog") json = catalog;
  if (action === "slots") {
    const d = req.postDataJSON().date;
    json = {
      slots: [
        { startsAt: d + "T07:00:00.000Z", label: "10:00" },
        { startsAt: d + "T08:00:00.000Z", label: "11:00" },
      ],
      totalMinor: "250000",
      durationMinutes: 50,
      slotStepMinutes: 15,
      openingHours: { weekdays: [1, 2, 3, 4, 5, 6, 7], from: "09:00", to: "20:00" },
    };
  }
  if (action === "book") {
    expect(req.postDataJSON().attribution).toEqual(expectedAttribution);
    expect(req.postData()).not.toContain("must-not-travel");
    expect(req.postData()).not.toContain("sourceId");
    submitCount++;
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (failFirst) {
      failFirst = false;
      return route.fulfill({
        status: 409,
        headers,
        json: {
          ok: false,
          error: { code: "SLOT_TAKEN", message: "Время уже занято" },
        },
      });
    }
    json = {
      ok: true,
      booking: {
        reference: "BROWSER-FIXTURE",
        startsAt: req.postDataJSON().startsAt,
        endsAt: new Date(Date.parse(req.postDataJSON().startsAt) + 50 * 60000).toISOString(),
        totalMinor: "250000",
      },
    };
  }
  await route.fulfill({ status: 200, headers, json });
});
try {
  await page.goto(
    new URL("/?utm_source=search&utm_medium=cpc&utm_campaign=%D0%BE%D1%81%D0%B5%D0%BD%D1%8C&utm_content=banner&utm_term=%D0%BB%D0%B0%D0%B7%D0%B5%D1%80&sourceId=forbidden&secret=must-not-travel", demoOrigin).href,
  );
  await expect(
    page.getByRole("button", { name: "Онлайн-запись", exact: true }),
  ).toBeVisible();
  await page.waitForTimeout(100);
  if (calls.length) throw Error("API called before open");
  await page
    .getByRole("button", { name: "Онлайн-запись", exact: true })
    .click();
  const f = page.frameLocator('iframe[title="Форма онлайн-записи"]');
  await f.getByRole("button", { name: /TEST — филиал А/ }).click();
  await f.getByRole("button", { name: "Продолжить" }).click();
  await f.getByRole("button", { name: "Любой специалист" }).click();
  await f.getByRole("button", { name: "Продолжить" }).click();
  await f.getByRole("checkbox", { name: "Лазерная эпиляция — голени" }).check();
  await f.getByRole("checkbox", { name: "Лазерная эпиляция — руки" }).check();
  await page.screenshot({ path: new URL("services.png", out).pathname });
  await f.getByRole("button", { name: "Продолжить" }).click();
  await f.getByRole("button", { name: "10:00", exact: true }).click();
  await f.getByRole("button", { name: "Продолжить" }).click();
  await expect(f.getByText("Итого · 50 мин")).toBeVisible();
  await f.getByRole("button", { name: "Продолжить" }).click();
  await f.getByLabel("Имя *", { exact: true }).fill("Тест");
  await f.getByLabel("Телефон *").fill("+79990000000");
  await f.getByLabel("Email", { exact: true }).fill("test@example.invalid");
  await f.getByLabel("Тестовое согласие для проверки формы").check();
  await f.getByRole("button", { name: "Записаться", exact: true }).click();
  await expect(
    f.getByText("Время уже занято. Выберите другое время."),
  ).toBeVisible();
  await f.getByRole("button", { name: "11:00", exact: true }).click();
  await f.getByRole("button", { name: "Продолжить" }).click();
  await f.getByRole("button", { name: "Продолжить" }).click();
  await expect(f.getByLabel("Имя *", { exact: true })).toHaveValue("Тест");
  await f.getByRole("button", { name: "Записаться", exact: true }).click();
  await expect(f.getByRole("heading", { name: "Вы записаны" })).toBeVisible();
  await page.screenshot({ path: new URL("success-fixture.png", out).pathname });
  await f.getByRole("button", { name: "Готово" }).click();
  await expect(
    page.getByRole("button", { name: "Онлайн-запись", exact: true }),
  ).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("button", { name: "Онлайн-запись", exact: true })
    .click();
  await expect(f.getByRole("heading", { name: "Вы записаны" })).toBeVisible();
  await page.waitForTimeout(200);
  await page.screenshot({ path: new URL("mobile-fixture.png", out).pathname });
  await f.getByRole("button", { name: "Готово" }).focus();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Онлайн-запись", exact: true }),
  ).toBeFocused();
  if (errors.length) throw Error(errors.join("\n"));
  if (submitCount !== 2) throw Error("Unexpected number of submits");
  const report = {
    ok: true,
    kind: "browser fixtures ONLY; no native workflow or CRM write",
    submitCount,
    attribution: expectedAttribution,
    calls,
    errors,
  };
  fs.writeFileSync(
    new URL("browser-fixture.json", out),
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(JSON.stringify(report));
} catch (e) {
  console.log(
    JSON.stringify({
      calls,
      errors,
      frames: page.frames().map((f) => f.url()),
    }),
  );
  console.log(await page.locator("body").innerText());
  await page.screenshot({ path: new URL("failure.png", out).pathname });
  throw e;
} finally {
  await browser.close();
}
