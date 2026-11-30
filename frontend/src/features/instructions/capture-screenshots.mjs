import { parseArgs } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { instructionCapturePlan } from "./capture-plan.mjs";
import { captureApiResponse } from "./capture-api.mjs";

const { values } = parseArgs({
  options: {
    origin: { type: "string", default: "http://127.0.0.1:18085" },
    output: { type: "string", default: "/tmp/epilaniya-instruction-captures" },
    executable: { type: "string" },
    keys: { type: "string" },
  },
});
const origin = new URL(values.origin);
if (
  origin.protocol !== "http:" ||
  !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) ||
  origin.username ||
  origin.password
) {
  throw new Error(
    "Capture requires a local Storybook origin without credentials",
  );
}
const output = resolve(values.output);
const keys = values.keys?.split(",");
if (
  keys?.some(
    (key) => !instructionCapturePlan.some((capture) => capture.key === key),
  )
) {
  throw new Error("Unknown capture key");
}
const plan = keys
  ? instructionCapturePlan.filter((capture) => keys.includes(capture.key))
  : instructionCapturePlan;
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  ...(values.executable ? { executablePath: values.executable } : {}),
});
const context = await browser.newContext({
  viewport: { width: 1280, height: 1280 },
  deviceScaleFactor: 1,
  locale: "ru-RU",
  timezoneId: "Europe/Moscow",
  reducedMotion: "reduce",
});
const manifest = {};
try {
  // One browser, one page, sequential captures. No cookies, login or live data.
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/domain")) {
      if (route.request().method() !== "GET") {
        errors.push("A write was attempted during capture");
        return route.abort();
      }
      const body = captureApiResponse(url.href);
      if (!body) errors.push(`Fixture missing for ${url.pathname}`);
      return route.fulfill({
        status: body ? 200 : 404,
        contentType: "application/json",
        body: JSON.stringify(
          body ?? { error: { message: "Capture fixture missing" } },
        ),
      });
    }
    return url.origin === origin.origin ? route.continue() : route.abort();
  });
  for (const capture of plan) {
    errors.length = 0;
    const url = new URL("/iframe.html", origin);
    url.searchParams.set("id", capture.story);
    url.searchParams.set("viewMode", "story");
    await page.goto(url.href, { waitUntil: "networkidle" });
    if (
      capture.action === "cash" ||
      capture.action === "card" ||
      capture.action === "package"
    ) {
      await page
        .getByRole("button", {
          name:
            capture.action === "cash"
              ? "Наличные"
              : capture.action === "card"
                ? "Карта"
                : "Абонемент",
          exact: true,
        })
        .click();
      await page
        .getByRole("combobox", { name: "Услуга 1", exact: true })
        .waitFor();
      await page.waitForLoadState("networkidle");
      if (capture.action === "cash" || capture.action === "card") {
        const sellers = await page
          .getByRole("combobox", { name: "Продавец", exact: true })
          .count();
        if (sellers !== 1)
          throw new Error(
            `${capture.story}: expected one seller control, got ${sellers}`,
          );
      }
      if (capture.action === "package") {
        await page
          .getByRole("combobox", { name: "Остаток абонемента или сертификата" })
          .click();
        await page
          .getByRole("option", { name: /Голени · 6 посещений/ })
          .click();
      }
    }
    if (capture.action === "edit") {
      await page
        .getByRole("button", { name: "Изменить данные записи", exact: true })
        .click();
      await page
        .getByLabel("Причина изменения", { exact: true })
        .fill("Клиент попросил перенести запись на вечер");
    }
    if (capture.action === "schedule") {
      await page.locator('input[name="startTime"]').fill("09:00");
      await page.locator('input[name="endTime"]').fill("20:00");
    }
    const target = page.locator(
      capture.selector ?? "[data-instruction-capture]",
    );
    await target.waitFor({ state: "visible" });
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement)
        document.activeElement.blur();
    });
    if (errors.length)
      throw new Error(`${capture.story}: ${errors.join("; ")}`);
    const box = await target.boundingBox();
    if (!box) throw new Error(`${capture.story}: capture region missing`);
    if (capture.cropBefore) {
      const boundary = await target
        .getByText(capture.cropBefore, { exact: true })
        .boundingBox();
      if (!boundary) throw new Error(`${capture.story}: crop boundary missing`);
      box.height = Math.floor(boundary.y - box.y - 16);
    }
    const text = await target.evaluate((element, height) => {
      const top = element.getBoundingClientRect().top;
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const visible = [];
      while (walker.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(walker.currentNode);
        const bounds = range.getBoundingClientRect();
        if (bounds.height && bounds.top < top + height)
          visible.push(walker.currentNode.textContent);
      }
      return visible.join(" ");
    }, box.height);
    if (
      /\bTEST\b|Тестов|Тестовая|Corteza|\d{16,}|TEST_|[a-z]+_[a-z_]+|Fixture missing|Запись недоступна|Данные недоступны/i.test(
        text,
      )
    ) {
      throw new Error(
        `${capture.story}: technical labels or identifiers in visible capture`,
      );
    }
    if (
      /[А-Яа-я].*Загрузка…/.test(text) ||
      text.includes("Компонент записи отсутствует")
    )
      throw new Error(`${capture.story}: incomplete component state`);
    const png = await page.screenshot({
      path: resolve(output, capture.file),
      animations: "disabled",
      clip: box,
    });
    manifest[capture.key] = {
      src: `/instructions/${capture.file}`,
      alt: capture.alt,
      width: png.readUInt32BE(16),
      height: png.readUInt32BE(20),
    };
  }
  await writeFile(
    resolve(output, "candidate-screenshots.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  console.log(
    `Captured ${Object.keys(manifest).length} component regions to ${output}. Inspect each PNG before publishing.`,
  );
} finally {
  await context.close();
  await browser.close();
}
