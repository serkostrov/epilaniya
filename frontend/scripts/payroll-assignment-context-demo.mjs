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
const kinds = ["user", "network", "branch", "employee", "permissions"];
for (const phase of ["GET", "POST"])
  for (const kind of kinds) {
    rows.employee_motivation = [];
    const context = await browser.newContext({
        viewport: { width: 1200, height: 800 },
      }),
      page = await context.newPage();
    const original = {
      workspace: {
        networkId: "100",
        branchId: "102",
        timeZone: "Europe/Moscow",
        schema: structuredClone(schema),
        branches: structuredClone(rows.branches),
        identity: { userId: "901", networks: ["100"] },
      },
      employeeId: "103",
    };
    const changed = structuredClone(original);
    if (kind === "user") changed.workspace.identity.userId = "902";
    if (kind === "network") {
      changed.workspace.networkId = "110";
      changed.workspace.identity.networks = ["110"];
    }
    if (kind === "branch") {
      changed.workspace.branchId = "109";
      changed.workspace.branches = [
        rec("branches", "109", {
          name: "Другой филиал",
          timezone: "Europe/Moscow",
        }),
      ];
    }
    if (kind === "employee") changed.employeeId = "108";
    if (kind === "permissions") {
      changed.workspace.schema.actor.roles = ["test-new-role"];
      changed.workspace.schema.permissions.actions.push("WF-99");
    }
    await page.addInitScript((value) => {
      window.syntheticWorkspace = value;
    }, original);
    let release, done, readbackDone;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const completed = new Promise((resolve) => {
      done = resolve;
    });
    const readback = new Promise((resolve) => {
      readbackDone = resolve;
    });
    let held = false,
      attempts = [];
    await page.route("**/api/domain/**", async (route) => {
      const url = new URL(route.request().url()),
        path = url.pathname.replace("/api/domain", "");
      let data;
      let thisHeld = false;
      if (
        phase === "GET" &&
        !held &&
        path === "/v1/records/payroll_scheme_rules"
      ) {
        held = true;
        thisHeld = true;
        await gate;
      }
      if (path === "/v1/actions/WF-41") {
        const body = route.request().postDataJSON();
        attempts.push(body);
        if (phase === "POST" && !held) {
          held = true;
          thisHeld = true;
          await gate;
        }
        const v = body.request.values;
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
        data = id
          ? (list.find((row) => row.recordID === id) ?? {})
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
      if (thisHeld) done();
      if (path === "/v1/records/employee_motivation/107") readbackDone();
    });
    await page.goto(
      "http://127.0.0.1:18973/iframe.html?id=synthetic-payroll-assignment--controlled-context",
    );
    await page.getByRole("button", { name: "Назначить схему" }).click();
    if (phase === "POST") {
      await page.getByLabel("Схема", { exact: true }).selectOption("104");
      await page.getByLabel("С даты", { exact: true }).fill("2027-01-01");
      await page
        .getByRole("button", { name: "Назначить", exact: true })
        .click();
    }
    await page.waitForFunction(() => true);
    while (!held) await new Promise((resolve) => setTimeout(resolve, 10));
    await page.evaluate(
      (value) =>
        window.dispatchEvent(
          new CustomEvent("synthetic-workspace", { detail: value }),
        ),
      changed,
    );
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "Назначить схему" }).click();
    await page.getByRole("dialog").waitFor({ state: "visible" });
    release();
    await completed;
    if (phase === "POST") await readback;
    assert.equal(
      await page.locator('[role="dialog"][data-state="open"]').count(),
      1,
    );
    if (phase === "POST") {
      const raw = await page.evaluate(() =>
        sessionStorage.getItem("epilaniya:intent:v1:901:100:WF-41"),
      );
      assert.equal(JSON.parse(raw).state, "unknown");
      await page.evaluate(
        (value) =>
          window.dispatchEvent(
            new CustomEvent("synthetic-workspace", { detail: value }),
          ),
        original,
      );
      await page.getByRole("button", { name: "Назначить схему" }).click();
      await page
        .locator('[role="dialog"][data-state="open"]')
        .getByRole("button", { name: "Повторить исходный запрос" })
        .click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      assert.deepEqual(attempts[1], attempts[0]);
    }
    console.log(
      `${phase} ${kind}: context isolated${phase === "POST" ? ", original intent replayed" : ""}`,
    );
    await context.close();
  }
await browser.close();
