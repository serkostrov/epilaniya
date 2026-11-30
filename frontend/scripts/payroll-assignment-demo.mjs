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
for (const [label, viewport] of [
  ["desktop", { width: 1440, height: 900 }],
  ["mobile", { width: 390, height: 844 }],
  ["unknown", { width: 1440, height: 900 }],
  ["conflict", { width: 1440, height: 900 }],
  ["actor_change", { width: 1440, height: 900 }],
  ["network_change", { width: 1440, height: 900 }],
  ["branch_change", { width: 1440, height: 900 }],
]) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  let sent;
  const attempts = [];
  let currentActor = "901";
  let currentNetwork = "100";
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/domain/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace("/api/domain", "");
    let data;
    if (path === "/v1/me")
      data = { userId: currentActor, name: "Тест", networks: [currentNetwork] };
    else if (path === "/v1/schema") data = schema;
    else if (path === "/v1/actions/WF-41") {
      sent = route.request().postDataJSON();
      attempts.push(sent);
      if (label === "unknown" && attempts.length === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "WORKFLOW_EXECUTION_FAILED", message: "Нет ответа" },
          }),
        });
        return;
      }
      if (label === "conflict") {
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "MOTIVATION_ASSIGNMENT_OVERLAP",
              message: "Назначения сотрудника в филиале пересекаются",
            },
          }),
        });
        return;
      }
      if (
        (label === "actor_change" ||
          label === "branch_change" ||
          label === "network_change") &&
        attempts.length === 1
      )
        await blocked;
      const v = sent.request.values;
      rows.employee_motivation = [
        rec("employee_motivation", "107", {
          employee_id: v.employeeId,
          branch_id: v.branchId,
          scheme_id: v.schemeId,
          valid_from: v.validFrom,
          valid_to: v.validTo ?? null,
        }),
      ];
      data = {
        ok: true,
        result: {
          action: "assignment_save",
          record: rows.employee_motivation[0],
          createdVersion: false,
          published: false,
          payrollReady: false,
        },
      };
    } else if (path.startsWith("/v1/records/")) {
      const [, , , module, id] = path.split("/");
      const list = rows[module] ?? [];
      if (id) data = list.find((x) => x.recordID === id) ?? {};
      else if (url.searchParams.get("pagination") === "cursor")
        data = {
          records: list,
          limit: Number(url.searchParams.get("limit") ?? 100),
          hasMore: false,
          nextCursor: null,
        };
      else data = { records: list, total: list.length, offset: 0, limit: 200 };
    } else data = {};
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(data),
    });
  });
  if (label === "desktop") {
    await page.goto(
      "http://127.0.0.1:18973/iframe.html?id=synthetic-payroll-assignment--before",
    );
    await page.getByText("Назначения сотрудникам").waitFor();
    await page.screenshot({ path: directory + "before.png", fullPage: true });
  }
  await page.goto(
    "http://127.0.0.1:18973/iframe.html?id=synthetic-payroll-assignment--after",
  );
  await page.getByRole("button", { name: "Назначить схему" }).click();
  await page.getByLabel("Схема", { exact: true }).selectOption("104");
  await page.getByText("Базовые ставки: Услуги 15% · товары 5%").waitFor();
  await page.getByText("Исключения (2)").click();
  await page.getByText("Тестовая услуга А: 22%").waitFor();
  if (label === "desktop" || label === "mobile")
    await page.screenshot({ path: directory + label + ".png", fullPage: true });
  await page.getByLabel("С даты", { exact: true }).fill("2027-01-01");
  await page.getByRole("button", { name: "Назначить", exact: true }).click();
  if (
    label === "actor_change" ||
    label === "branch_change" ||
    label === "network_change"
  ) {
    await page.waitForFunction(() =>
      Object.keys(sessionStorage).some((key) =>
        key.includes("epilaniya:intent:v1:901:100:WF-41"),
      ),
    );
    if (label === "actor_change") currentActor = "902";
    else
      rows.branches = [
        rec("branches", "109", {
          name: "Другой тестовый филиал",
          timezone: "Europe/Moscow",
        }),
      ];
    await page.reload();
    await page.getByRole("button", { name: "Назначить схему" }).waitFor();
    release();
    assert.equal(await page.getByRole("dialog").count(), 0);
    const original = await page.evaluate(() =>
      sessionStorage.getItem("epilaniya:intent:v1:901:100:WF-41"),
    );
    assert.equal(JSON.parse(original).state, "unknown");
    console.log(
      `${label}: old intent retained and late response did not open the new context`,
    );
    rows.branches = [
      rec("branches", "102", {
        name: "Тестовый филиал",
        timezone: "Europe/Moscow",
      }),
    ];
    rows.employee_motivation = [];
    await context.close();
    continue;
  }
  if (label === "unknown") {
    await page
      .getByText("Результат неизвестен. Повтор отправит исходное назначение.")
      .waitFor();
    assert.equal(
      await page.getByLabel("С даты", { exact: true }).isDisabled(),
      true,
    );
    await page
      .getByRole("button", { name: "Повторить исходный запрос" })
      .click();
    assert.deepEqual(attempts[1], attempts[0]);
  }
  if (label === "conflict") {
    await page
      .getByText("Назначения сотрудника в филиале пересекаются")
      .waitFor();
    assert.equal(attempts.length, 1);
    assert.equal(
      await page.getByLabel("С даты", { exact: true }).isDisabled(),
      false,
    );
    console.log(
      "conflict: server rejection shown without rewriting an assignment",
    );
    await context.close();
    continue;
  }
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(sent.request.values, {
    branchId: "102",
    employeeId: "103",
    schemeId: "104",
    validFrom: "2027-01-01",
  });
  assert.equal(rows.employee_motivation[0].valid_from, "2027-01-01");
  console.log(`${label}: synthetic WF-41 body and readback verified`);
  rows.employee_motivation = [];
  await context.close();
}
await browser.close();
