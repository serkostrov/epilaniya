import { expect, type BrowserContext, type Page } from "@playwright/test";
import { loadEnvFile } from "node:process";
import { seal } from "../src/server/crypto";
import { WORKFLOW_INPUT_SCHEMAS } from "../../modules/domain/contracts.mjs";
import type { RecordData } from "../src/lib/types";

export const scheduleUrl =
  "/employees?tab=schedule&branch=102&date=2026-11-10&view=week";
const rec = (
  module: string,
  recordID: string,
  fields: Record<string, unknown>,
): RecordData => ({
  module,
  recordID,
  revision: 1,
  network_id: "100",
  ...fields,
});

// Synthetic API responses exercise the real Next pages without production data.
export async function scheduleFixture(
  page: Page,
  context: BrowserContext,
  canEdit = true,
) {
  loadEnvFile("../.runtime/frontend.env");
  const cookie = await seal(
    { token: "synthetic-ui-only", accessExpiresAt: Date.now() + 3600000 },
    process.env.FRONTEND_SESSION_SECRET!,
    "epilaniya-session",
    3600,
  );
  await context.addCookies([
    {
      name: "epilaniya-session",
      value: cookie,
      url: "http://127.0.0.1:18084",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await page.clock.setFixedTime(new Date("2026-11-10T09:00:00Z"));
  const fields: Record<string, string[]> = {
    visits: [],
    clients: ["full_name"],
    sales_tasks: [],
    leads: [],
    branches: ["name", "timezone"],
    employees: ["full_name", "status"],
    employee_branches: [
      "employee_id",
      "branch_id",
      "active",
      "valid_from",
      "valid_to",
      "can_receive_visits",
    ],
    work_intervals: [
      "branch_id",
      "employee_id",
      "resource_id",
      "kind",
      "starts_at",
      "ends_at",
    ],
    resources: ["name"],
    networks: ["name"],
  };
  const rows: Record<string, RecordData[]> = {
    branches: [
      rec("branches", "102", {
        name: "Филиал на Садовой",
        timezone: "Europe/Moscow",
      }),
    ],
    networks: [rec("networks", "100", { name: "Эпилания · тестовые данные" })],
    employees: ["Анна Соколова", "Мария Волкова", "Ольга Крылова"].map(
      (full_name, i) =>
        rec("employees", String(103 + i), { full_name, status: "active" }),
    ),
    employee_branches: [],
    work_intervals: [],
    resources: [
      rec("resources", "301", { name: "Аппарат № 1", branch_id: "102" }),
    ],
  };
  rows.employee_branches = rows.employees.map((employee, i) =>
    rec("employee_branches", String(203 + i), {
      employee_id: employee.recordID,
      branch_id: "102",
      active: true,
      valid_from: "2026-01-01",
      valid_to: null,
      can_receive_visits: true,
    }),
  );
  let nextId = 400;
  for (const [index, employee] of rows.employees.entries()) {
    for (let day = 9; day <= 14; day++) {
      if ((day + index) % 4 === 0) continue;
      const date = `2026-11-${String(day).padStart(2, "0")}`;
      for (const [kind, start, end] of [
        ["work", "06:00", "15:00"],
        ["break", "10:00", "10:30"],
      ])
        rows.work_intervals.push(
          rec("work_intervals", String(nextId++), {
            employee_id: employee.recordID,
            branch_id: "102",
            kind,
            starts_at: `${date}T${start}:00Z`,
            ends_at: `${date}T${end}:00Z`,
          }),
        );
    }
  }
  const state = {
    rows,
    requests: [] as Record<string, unknown>[],
    failNext: "",
  };
  await page.route("**/api/error-events", (route) =>
    route.fulfill({ status: 202, json: { ok: true } }),
  );
  await page.route("**/api/domain/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace("/api/domain", "");
    let data: unknown;
    if (path === "/v1/me")
      data = { userId: "901", name: "Тестовый управляющий", networks: ["100"] };
    else if (path === "/v1/schema")
      data = {
        modules: Object.entries(fields).map(([handle, names]) => ({
          handle,
          label: handle,
          writeMode: "command",
          fields: names.map((name) => ({
            name,
            label: name,
            logical_type: "S",
          })),
        })),
        workflows: [
          {
            code: "WF-04",
            title: "Запись и расписание",
            inputSchema: WORKFLOW_INPUT_SCHEMAS["WF-04"],
          },
        ],
        actor: {
          id: "901",
          networkId: "100",
          roles: ["epilaniya-manager"],
          branches: ["102"],
          superuser: false,
        },
        permissions: {
          actions: canEdit ? ["WF-04"] : [],
          operations: canEdit ? ["work_interval"] : [],
          editableModules: [],
          readableModules: Object.keys(fields),
        },
      };
    else if (path === "/v1/actions/WF-04") {
      const body = route.request().postDataJSON();
      state.requests.push(body);
      if (state.failNext) {
        const code = state.failNext;
        state.failNext = "";
        await route.fulfill({
          status: code === "REVISION_CONFLICT" ? 409 : 503,
          json: {
            error: {
              code,
              message:
                code === "REVISION_CONFLICT"
                  ? "Расписание изменено другим сотрудником"
                  : "Результат операции неизвестен",
            },
          },
        });
        return;
      }
      const request = body.request;
      if (request.mode === "work_interval_delete") {
        const ids = request.intervals.map(
          (item: { intervalId: string }) => item.intervalId,
        );
        rows.work_intervals = rows.work_intervals.filter(
          (row) => !ids.includes(row.recordID),
        );
        data = {
          ok: true,
          workflow: "WF-04",
          result: { removedIntervalIds: ids },
        };
      } else {
        const previous = rows.work_intervals.find(
          (row) => row.recordID === request.intervalId,
        );
        const interval = rec(
          "work_intervals",
          request.intervalId ?? String(nextId++),
          {
            branch_id: request.branchId,
            employee_id: request.employeeId,
            kind: request.kind,
            starts_at: request.startsAt,
            ends_at: request.endsAt,
            note: request.note ?? "",
            revision: previous ? previous.revision + 1 : 1,
          },
        );
        rows.work_intervals = [
          ...rows.work_intervals.filter(
            (row) => row.recordID !== interval.recordID,
          ),
          interval,
        ];
        data = { ok: true, workflow: "WF-04", result: { interval } };
      }
    } else if (path.startsWith("/v1/records/")) {
      const [, , , module, id] = path.split("/");
      let records = rows[module] ?? [];
      for (const [key, value] of url.searchParams)
        if (key.startsWith("filter."))
          records = records.filter(
            (row) => String(row[key.slice(7)]) === value,
          );
      if (url.searchParams.get("from.ends_at"))
        records = records.filter(
          (row) => String(row.ends_at) > url.searchParams.get("from.ends_at")!,
        );
      if (url.searchParams.get("to.starts_at"))
        records = records.filter(
          (row) =>
            String(row.starts_at) < url.searchParams.get("to.starts_at")!,
        );
      if (id) data = records.find((row) => row.recordID === id) ?? {};
      else
        data = {
          records,
          total: records.length,
          offset: 0,
          limit: Number(url.searchParams.get("limit") ?? 100),
          hasMore: false,
          nextCursor: null,
        };
    } else data = {};
    await route.fulfill({ status: 200, json: data });
  });
  return state;
}

export async function fillScheduleTime(
  page: Page,
  label: string,
  value: string,
) {
  await page.getByLabel(label, { exact: true }).click();
  await page.getByRole("textbox", { name: "Время вручную" }).fill(value);
  await page.getByRole("button", { name: "Готово", exact: true }).click();
  await expect(page.locator('[data-slot="popover-content"]')).toHaveCount(0);
}

export async function openScheduleDay(page: Page) {
  await page.goto(scheduleUrl);
  await page
    .getByRole("button", {
      name: "Анна Соколова, 2026-11-10: рабочий день и перерывы",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("heading", { name: "Рабочий день и перерывы" }),
  ).toBeVisible();
}
