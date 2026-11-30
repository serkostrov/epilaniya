import { readFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";

const sessionFile = process.env.TASK_TEST_SESSION_FILE;
test.skip(!sessionFile, "Start the isolated task-branch runtime fixture first");
const fixture = sessionFile
  ? (JSON.parse(readFileSync(sessionFile, "utf8")) as {
      session: string;
      restrictedSession: string;
      domainUrl: string;
      operatorToken: string;
      restrictedToken: string;
    })
  : undefined;

const first = { branch: "20", user: "7", name: "Анна Тестова" };
const second = { branch: "21", user: "8", name: "Мария Тестова" };
const clientId = "30";
const taskPath = "/v1/records/sales_tasks";
const actionPath = "/v1/actions/WF-13";

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([
    {
      name: "epilaniya-session-v2",
      value: fixture!.session,
      url: baseURL!,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
});

function branchField(scope: Page | Locator) {
  return scope.getByRole("combobox", { name: "Филиал", exact: true });
}

async function pick(
  page: Page,
  dialog: Locator,
  label: string,
  option: string,
) {
  await dialog.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

async function openClientTask(page: Page, title: string) {
  await page.goto(`/clients/${clientId}`);
  await page
    .getByRole("button", { name: "Создать задачу", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Новая задача" });
  await dialog
    .getByRole("textbox", { name: "Задача *", exact: true })
    .fill(title);
  return dialog;
}

function actionResponse(page: Page) {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/domain${actionPath}` &&
      response.request().method() === "POST",
  );
}

async function save(page: Page, dialog: Locator) {
  const response = actionResponse(page);
  await dialog
    .getByRole("button", { name: "Сохранить задачу", exact: true })
    .click();
  const result = await response;
  const body = await result.json();
  expect(result.ok(), JSON.stringify(body)).toBe(true);
  expect(body.ok).toBe(true);
  await expect(dialog).toBeHidden();
  return { task: body.result.task, wire: result.request().postDataJSON() };
}

async function readTask(page: Page, id: string) {
  const response = await page.request.get(
    `/api/domain${taskPath}/${id}?networkId=10`,
  );
  const body = await response.json();
  expect(response.ok(), JSON.stringify(body)).toBe(true);
  return body;
}

test("client task is saved with a branch and found by both filters on the list and board", async ({
  page,
}) => {
  const title = "Позвонить, записать";
  const dialog = await openClientTask(page, title);
  await expect(branchField(dialog)).toHaveValue("");
  await pick(page, dialog, "Ответственный", first.name);
  await expect(branchField(dialog)).toHaveValue(first.branch);
  const created = await save(page, dialog);
  expect(created.wire.request.assignedTo).toBe(first.user);
  const reread = await readTask(page, created.task.recordID);
  expect(reread).toMatchObject({
    branch_id: first.branch,
    assigned_to: first.user,
    client_id: clientId,
  });
  expect(reread.lead_id ?? null).toBeNull();

  await page.goto("/hints?limit=100");
  const assignee = () =>
    page.getByRole("combobox", { name: "Ответственный", exact: true });
  for (const view of ["Список", "Доска"]) {
    await page.getByRole("radio", { name: view, exact: true }).click();
    const search = page.getByRole("searchbox", { name: "Поиск" });
    const target = page.getByText(title, { exact: true });
    await search.fill(title);
    await expect(branchField(page)).toHaveValue("");
    await expect(assignee()).toHaveValue("");
    await expect(assignee().locator("option:checked")).toHaveText(
      "Все ответственные",
    );
    await expect(target).toBeVisible();

    await branchField(page).selectOption(first.branch);
    await expect(target).toBeVisible();
    await branchField(page).selectOption(second.branch);
    await expect(target).toBeHidden();
    await expect(
      page.getByText(view === "Доска" ? "Задач не найдено" : "Нет задач", {
        exact: true,
      }),
    ).toBeVisible();
    await branchField(page).selectOption("");
    await assignee().selectOption(first.user);
    await expect(target).toBeVisible();
    await assignee().selectOption(second.user);
    await expect(target).toBeHidden();
    await expect(
      page.getByText(view === "Доска" ? "Задач не найдено" : "Нет задач", {
        exact: true,
      }),
    ).toBeVisible();

    await branchField(page).selectOption(first.branch);
    await assignee().selectOption(first.user);
    await expect(target).toBeVisible();

    const limitedPage = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname.endsWith(taskPath) &&
        url.searchParams.get("filter.branch_id") === first.branch &&
        url.searchParams.get("filter.assigned_to") === first.user &&
        !url.searchParams.has("q") &&
        !url.searchParams.has("cursor")
      );
    });
    await search.fill("");
    expect((await (await limitedPage).json()).records).toHaveLength(100);
    await expect(target).toBeHidden();
    await page
      .getByRole("button", {
        name: view === "Список" ? "Показать ещё" : "Загрузить ещё",
        exact: true,
      })
      .click();
    await expect(target).toBeVisible();

    await branchField(page).selectOption("");
    await assignee().selectOption("");
  }
});

test("the page branch defaults on create and the all-branch form supports multiple branches and explicit network scope", async ({
  page,
}) => {
  await page.goto("/hints");
  await branchField(page).selectOption(first.branch);
  await page.getByRole("button", { name: "Новая задача", exact: true }).click();
  let dialog = page.getByRole("dialog", { name: "Новая задача" });
  await expect(branchField(dialog)).toHaveValue(first.branch);
  await dialog
    .getByRole("button", { name: "Закрыть", exact: true })
    .last()
    .click();

  dialog = await openClientTask(
    page,
    "Задача ответственного с двумя филиалами",
  );
  await pick(page, dialog, "Ответственный", second.name);
  await expect(branchField(dialog).locator("option[value='21']")).toHaveText(
    "Лесная",
  );
  await expect(branchField(dialog)).toHaveValue("");
  await dialog
    .getByRole("button", { name: "Сохранить задачу", exact: true })
    .click();
  await expect(dialog.getByText("Выберите филиал или всю сеть")).toBeVisible();
  await branchField(dialog).selectOption(second.branch);
  const multiple = await save(page, dialog);
  expect(await readTask(page, multiple.task.recordID)).toMatchObject({
    branch_id: second.branch,
    assigned_to: second.user,
  });

  dialog = await openClientTask(page, "Задача для всей сети");
  await pick(page, dialog, "Ответственный", first.name);
  await expect(branchField(dialog)).toHaveValue(first.branch);
  await branchField(dialog).selectOption({ label: "Вся сеть" });
  const network = await save(page, dialog);
  expect(
    (await readTask(page, network.task.recordID)).branch_id ?? null,
  ).toBeNull();
});

test("a legacy task can be repaired and the committed request retried unchanged after reload", async ({
  page,
}) => {
  const title = "Старая задача без филиала";
  await page.goto("/hints");
  await page.getByRole("searchbox", { name: "Поиск" }).fill(title);
  await page.getByRole("button", { name: title, exact: true }).click();
  let dialog = page.getByRole("dialog", { name: "Задача", exact: true });
  await expect(branchField(dialog)).toHaveValue("");
  await expect(
    dialog.getByRole("combobox", { name: "Ответственный" }),
  ).toHaveText(first.name);
  await branchField(dialog).selectOption(first.branch);

  const committed = Promise.withResolvers<void>();
  await page.route(
    `**/api/domain${actionPath}`,
    async (route) => {
      const upstream = await route.fetch();
      expect(upstream.ok()).toBe(true);
      await route.abort("connectionreset");
      committed.resolve();
    },
    { times: 1 },
  );
  const initial = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === `/api/domain${actionPath}` &&
      request.method() === "POST",
  );
  await dialog
    .getByRole("button", { name: "Сохранить задачу", exact: true })
    .click();
  const operation = (await initial).postDataJSON();
  await committed.promise;
  await expect(
    dialog.getByRole("button", { name: "Повторить запрос" }),
  ).toBeEnabled();
  expect(operation.request).toMatchObject({
    taskId: "60",
    expectedRevision: 1,
    branchId: first.branch,
  });
  const reread = await readTask(page, "60");
  expect(reread).toMatchObject({
    recordID: "60",
    revision: 2,
    branch_id: first.branch,
    assigned_to: first.user,
  });

  await page.reload();
  await branchField(page).selectOption(first.branch);
  await page.getByRole("button", { name: title, exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Задача", exact: true });
  const retry = actionResponse(page);
  await dialog.getByRole("button", { name: "Повторить запрос" }).click();
  const replayed = await retry;
  expect(replayed.request().postDataJSON()).toEqual(operation);
  expect(replayed.ok(), await replayed.text()).toBe(true);
  await expect(dialog).toBeHidden();
  expect(await readTask(page, "60")).toMatchObject({
    revision: 2,
    branch_id: first.branch,
  });
});

test("deal tasks inherit their branch and the API rejects forbidden or incompatible branches", async ({
  page,
  request,
}) => {
  await page.goto("/hints");
  await branchField(page).selectOption(first.branch);
  await page.getByRole("button", { name: "Новая задача", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Новая задача" });
  await dialog
    .getByRole("textbox", { name: "Задача *", exact: true })
    .fill("Задача по сделке");
  await pick(page, dialog, "Сделка", "32");
  await expect(branchField(dialog)).toHaveCount(0);
  await pick(page, dialog, "Ответственный", second.name);
  const created = await save(page, dialog);
  expect(created.wire.request).not.toHaveProperty("branchId");
  expect(await readTask(page, created.task.recordID)).toMatchObject({
    lead_id: "32",
    client_id: "31",
    branch_id: second.branch,
    assigned_to: second.user,
  });

  for (const attempt of [
    {
      actor: first.user,
      token: fixture!.restrictedToken,
      user: second.user,
      code: "BRANCH_FORBIDDEN",
      status: 403,
    },
    {
      actor: second.user,
      token: fixture!.operatorToken,
      user: first.user,
      code: "TASK_ASSIGNEE_INVALID",
      status: 422,
    },
  ]) {
    const response = await request.post(`${fixture!.domainUrl}${actionPath}`, {
      headers: { Authorization: `Bearer ${attempt.token}` },
      data: {
        expectedActorId: attempt.actor,
        operationKey: `synthetic-branch-${attempt.code}`,
        request: {
          mode: "task_save",
          networkId: "10",
          clientId,
          title: "Недоступный вариант",
          branchId: second.branch,
          assignedTo: attempt.user,
        },
      },
    });
    expect(response.status()).toBe(attempt.status);
    expect(await response.json()).toMatchObject({
      error: { code: attempt.code },
    });
  }
});

test("late results cannot restore the previous assignee in either view", async ({
  page,
}) => {
  const task = page.getByText("Задача второго филиала", { exact: true });
  const routePattern = "**/api/domain/v1/records/sales_tasks?**";
  const oldResponse = (url: string) =>
    new URL(url).searchParams.get("filter.assigned_to") === second.user;
  for (const view of ["list", "board"]) {
    await page.goto(`/hints?view=${view}`);
    const assignee = page.getByRole("combobox", {
      name: "Ответственный",
      exact: true,
    });
    const fetched = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(routePattern, async (route) => {
      if (!oldResponse(route.request().url())) return route.continue();
      const response = await route.fetch();
      expect((await response.json()).records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ title: "Задача второго филиала" }),
        ]),
      );
      fetched.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    try {
      await assignee.selectOption(second.user);
      await fetched.promise;
      await assignee.selectOption(first.user);
      const current = page.getByText(
        `Позвонить · дополнительная задача ${view === "board" ? "1" : "103"}`,
        { exact: true },
      );
      await expect(current).toBeVisible();
      const late = page.waitForResponse((response) =>
        oldResponse(response.url()),
      );
      release.resolve();
      await (await late).finished();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await expect(current).toBeVisible();
      await expect(task).toBeHidden();
    } finally {
      release.resolve();
      await page.unroute(routePattern);
    }
  }
});

test("an operator with one accessible branch can find and repair a network task", async ({
  page,
  context,
  baseURL,
}) => {
  await context.addCookies([
    {
      name: "epilaniya-session-v2",
      value: fixture!.restrictedSession,
      url: baseURL!,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await page.goto("/hints");
  const branch = branchField(page);
  await expect(branch).toHaveValue(first.branch);
  await expect(branch.locator("option")).toHaveText(["Все филиалы", "Садовая"]);
  await branch.selectOption("");
  const title = "Старая задача оператора одного филиала";
  await page.getByRole("searchbox", { name: "Поиск" }).fill(title);
  await page.getByRole("button", { name: title, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Задача", exact: true });
  await expect(branchField(dialog)).toHaveValue("");
  await expect(branchField(dialog).locator("option")).toHaveText([
    "Без филиала",
    "Садовая",
  ]);
  await branchField(dialog).selectOption(first.branch);
  const saved = await save(page, dialog);
  expect(saved.task.recordID).toBe("62");
  expect(await readTask(page, "62")).toMatchObject({
    branch_id: first.branch,
    assigned_to: first.user,
  });
});
