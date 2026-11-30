import {
  chromium,
  assert,
  directory,
  rec,
  schema,
  rows,
} from "./payroll-assignment-fixture.mjs";
const browser = await chromium.launch({
  headless: true,
  executablePath:
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
});
rows.employees.push(
  rec("employees", "108", { full_name: "Другой тестовый сотрудник" }),
);
for (const mode of ["change", "retry", "unknown_retry"]) {
  const context = await browser.newContext({
      viewport: { width: 1200, height: 800 },
    }),
    page = await context.newPage();
  const original = {
    workspace: {
      networkId: "100",
      branchId: "102",
      timeZone: "Europe/Moscow",
      schema,
      branches: rows.branches,
      identity: { userId: "901", networks: ["100"] },
    },
    employeeId: "103",
  };
  await page.addInitScript((value) => {
    window.syntheticWorkspace = value;
  }, original);
  let failEnabled = mode !== "unknown_retry",
    failed = false;
  await page.route("**/api/domain/**", async (route) => {
    const url = new URL(route.request().url()),
      path = url.pathname.replace("/api/domain", "");
    let data;
    if (path === "/v1/actions/WF-41") {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "WORKFLOW_EXECUTION_FAILED", message: "Нет ответа" },
        }),
      });
      return;
    }
    if (
      path === "/v1/records/employee_motivation" &&
      url.searchParams.get("filter.employee_id") === "103" &&
      url.searchParams.get("limit") === "200" &&
      failEnabled &&
      !failed
    ) {
      failed = true;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "TEST_READ_FAILURE", message: "Ошибка чтения" },
        }),
      });
      return;
    }
    if (path.startsWith("/v1/records/")) {
      const [, , , module, id] = path.split("/"),
        list = rows[module] ?? [];
      data = id
        ? (list.find((x) => x.recordID === id) ?? {})
        : url.searchParams.get("pagination") === "cursor"
          ? {
              records: list,
              limit: Number(url.searchParams.get("limit") ?? 100),
              hasMore: false,
              nextCursor: null,
            }
          : { records: list, total: list.length, offset: 0, limit: 200 };
    } else data = {};
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(data),
    });
  });
  await page.goto(
    "http://127.0.0.1:18973/iframe.html?id=synthetic-payroll-assignment--controlled-context",
  );
  await page.getByRole("button", { name: "Назначить схему" }).click();
  if (mode === "unknown_retry") {
    await page.getByLabel("Схема", { exact: true }).selectOption("104");
    await page.getByLabel("С даты", { exact: true }).fill("2027-01-01");
    await page.getByRole("button", { name: "Назначить", exact: true }).click();
    await page
      .getByText("Результат неизвестен. Повтор отправит исходное назначение.")
      .waitFor();
    const before = await page.evaluate(() =>
      sessionStorage.getItem("epilaniya:intent:v1:901:100:WF-41"),
    );
    await page
      .locator("form")
      .getByRole("button", { name: "Закрыть", exact: true })
      .click();
    failEnabled = true;
    failed = false;
    await page.getByRole("button", { name: "Назначить схему" }).click();
    await page.getByText("Ошибка чтения").waitFor();
    await page.getByRole("button", { name: "Повторить загрузку" }).click();
    await page.getByText("Ошибка чтения").waitFor({ state: "hidden" });
    const after = await page.evaluate(() =>
      sessionStorage.getItem("epilaniya:intent:v1:901:100:WF-41"),
    );
    assert.equal(after, before);
    console.log("unknown_retry: read retry preserved exact intent");
  } else {
    await page.getByText("Ошибка чтения").waitFor();
    if (mode === "retry")
      await page.getByRole("button", { name: "Повторить загрузку" }).click();
    else {
      await page.getByRole("combobox", { name: "Сотрудник" }).click();
      await page
        .getByRole("option", { name: "Другой тестовый сотрудник" })
        .click();
    }
    await page.getByText("Ошибка чтения").waitFor({ state: "hidden" });
    await page.getByLabel("Схема", { exact: true }).selectOption("104");
    await page.getByLabel("С даты", { exact: true }).fill("2027-01-01");
    await page
      .getByRole("button", { name: "Назначить", exact: true })
      .waitFor({ state: "visible" });
    assert.equal(
      await page
        .getByRole("button", { name: "Назначить", exact: true })
        .isEnabled(),
      true,
    );
    console.log(`${mode}: data recovered and form enabled`);
  }
  await context.close();
}
await browser.close();
