// Fictional records for illustrating real components. This transport never
// executes commands and must not be used as evidence of business acceptance.
const row = (module, recordID, values) => ({
  module,
  recordID,
  revision: 1,
  network_id: "100",
  ...values,
});
export const captureVisit = row("visits", "401", {
  client_id: "101",
  branch_id: "102",
  employee_id: "103",
  state_id: "601",
  starts_at: "2026-09-30T15:00:00Z",
  ends_at: "2026-09-30T15:30:00Z",
  duration_minutes: "30",
  payment_state: "unpaid",
  source_id: "106",
  note: "Запись на вечер",
});
export const captureTables = {
  branches: [
    row("branches", "102", {
      name: "Центральный",
      timezone: "Europe/Moscow",
      active: true,
    }),
  ],
  clients: [
    row("clients", "101", {
      full_name: "Анна Соколова",
      birth_date: "1995-04-17",
      active: true,
      note: "Предпочитает запись после 18:00",
      first_source_id: "106",
    }),
  ],
  employees: [
    row("employees", "103", { full_name: "Ольга Миронова", active: true }),
  ],
  services: [
    row("services", "105", {
      name: "Лазерная эпиляция · голени",
      base_price_minor: "250000",
      duration_minutes: "30",
      active: true,
    }),
  ],
  service_offers: [
    row("service_offers", "501", {
      service_id: "105",
      branch_id: "102",
      price_minor: "250000",
      duration_minutes: "30",
      active: true,
    }),
  ],
  visit_items: [
    row("visit_items", "502", {
      visit_id: "401",
      service_id: "105",
      line_number: "1",
      name_snapshot: "Лазерная эпиляция · голени",
      base_unit_price_minor: "250000",
      final_amount_minor: "250000",
      quantity: "1",
      discount_bps: "0",
      duration_minutes: "30",
    }),
  ],
  visits: [captureVisit],
  lifecycle_states: [
    row("lifecycle_states", "601", {
      name: "Подтверждён",
      code: "confirmed",
      entity_kind: "visit",
      active: true,
      is_terminal: false,
      counts_as_attended: false,
      occupies_slot: true,
    }),
    row("lifecycle_states", "602", {
      name: "Пришёл",
      code: "arrived",
      entity_kind: "visit",
      active: true,
      is_terminal: false,
      counts_as_attended: false,
      occupies_slot: true,
    }),
    row("lifecycle_states", "603", {
      name: "Завершён",
      code: "completed",
      entity_kind: "visit",
      active: true,
      is_terminal: true,
      counts_as_attended: true,
      occupies_slot: false,
    }),
  ],
  lifecycle_transitions: [
    row("lifecycle_transitions", "604", {
      entity_kind: "visit",
      from_state_id: "601",
      to_state_id: "602",
      action_code: "arrive",
      active: true,
      allowed_role_ids_json: [],
    }),
    row("lifecycle_transitions", "605", {
      entity_kind: "visit",
      from_state_id: "601",
      to_state_id: "603",
      action_code: "complete",
      active: true,
      allowed_role_ids_json: [],
      conditions_json: [],
    }),
  ],
  cash_accounts: [
    row("cash_accounts", "701", {
      name: "Касса салона",
      branch_id: "102",
      kind: "cash",
      active: true,
    }),
    row("cash_accounts", "702", {
      name: "Терминал салона",
      branch_id: "102",
      kind: "acquiring",
      active: true,
    }),
  ],
  finance_categories: [
    row("finance_categories", "703", {
      name: "Оплата услуг",
      kind: "income",
      active: true,
    }),
  ],
  client_metrics: [
    row("client_metrics", "704", {
      client_id: "101",
      sold_minor: "1500000",
      paid_minor: "1500000",
      outstanding_minor: "0",
      overdue_minor: "0",
      unallocated_credit_minor: "0",
    }),
  ],
  client_products: [
    row("client_products", "801", {
      client_id: "101",
      name_snapshot: "Голени · 6 посещений",
      kind: "package",
      state: "active",
      issued_at: "2026-09-01T00:00:00Z",
      expires_at: "2030-09-01T00:00:00Z",
      allowed_branch_ids: ["102"],
    }),
  ],
  client_product_units: [
    row("client_product_units", "802", {
      client_product_id: "801",
      unit_kind: "procedure",
      service_id: "105",
      remaining_quantity: "4",
    }),
  ],
  client_contacts: [
    row("client_contacts", "803", {
      client_id: "101",
      kind: "email",
      value: "anna.sokolova@example.invalid",
      raw_value: "anna.sokolova@example.invalid",
      is_primary: true,
      active: true,
    }),
  ],
  channels: [row("channels", "106", { name: "Сайт", active: true })],
  resources: [
    row("resources", "104", {
      name: "Кабинет 1",
      branch_id: "102",
      active: true,
    }),
  ],
  employee_branches: [
    row("employee_branches", "804", {
      employee_id: "103",
      branch_id: "102",
      can_receive_visits: true,
      active: true,
    }),
  ],
  networks: [row("networks", "100", { name: "Эпилания", active: true })],
  receivables: [],
  sales_policies: [
    row("sales_policies", "805", {
      name: "Правило продаж салона",
      publication_state: "published",
      effective_from: "2026-01-01T00:00:00Z",
      branch_ids: ["102"],
      repayment_branch_mode: "origin_branch",
    }),
  ],
  sales: [],
  money_movements: [],
  legacy_visits: [],
  work_intervals: [],
  visit_categories: [],
  client_categories: [],
  leads: [],
  communication_threads: [],
  messages: [],
};
const labels = {
  full_name: "Имя",
  name: "Название",
  starts_at: "Начало",
  ends_at: "Окончание",
  branch_id: "Филиал",
  employee_id: "Сотрудник",
  state_id: "Статус",
  client_id: "Клиент",
  birth_date: "Дата рождения",
  note: "Заметка",
  payment_state: "Оплата",
  duration_minutes: "Длительность",
  name_snapshot: "Абонемент",
  remaining_quantity: "Осталось посещений",
  expires_at: "Действует до",
};
export const captureModules = Object.entries(captureTables).map(
  ([handle, records]) => ({
    handle,
    label:
      { visits: "Запись", clients: "Клиенты", employees: "Сотрудники" }[
        handle
      ] ?? "Данные",
    writeMode: "command",
    fields: [...new Set(records.flatMap((record) => Object.keys(record)))]
      .filter((name) => Object.hasOwn(labels, name))
      .map((name) => ({
        name,
        label: labels[name] ?? name,
        logical_type:
          name === "client_id"
            ? "R:clients"
            : name === "employee_id"
              ? "R:employees"
              : name === "state_id"
                ? "R:lifecycle_states"
                : name === "branch_id"
                  ? "R:branches"
                  : name.endsWith("_minor")
                    ? "M"
                    : name.endsWith("_at")
                      ? "DT"
                      : "S",
      })),
  }),
);

export function captureApiResponse(urlString) {
  const url = new URL(urlString);
  const path = url.pathname.replace(/^\/api\/domain/, "");
  if (path === "/v1/me")
    return {
      userId: "901",
      name: "Алина Волкова",
      networks: ["100"],
      networkOptions: [{ recordID: "100", name: "Эпилания" }],
    };
  if (path === "/v1/schema")
    return {
      modules: captureModules,
      workflows: ["WF-01", "WF-04", "WF-05", "WF-06", "WF-08", "WF-09"].map(
        (code) => ({
          code,
          title: "Действие",
          inputSchema:
            code === "WF-05"
              ? {
                  properties: {
                    mode: { enum: ["edit", "edit_items", "move", "cancel"] },
                    patch: {
                      properties: {
                        clientId: { type: "string" },
                        employeeId: { type: "string" },
                        startsAt: { type: "string" },
                        endsAt: { type: "string" },
                        note: { type: "string" },
                      },
                    },
                    items: {
                      items: {
                        properties: { unitPriceMinor: { type: "string" } },
                      },
                    },
                  },
                }
              : { type: "object", properties: {} },
        }),
      ),
      actor: {
        id: "901",
        networkId: "100",
        roles: ["admin"],
        roleIds: [],
        branches: ["102"],
        employeeId: "103",
        superuser: true,
      },
      permissions: {
        actions: ["WF-01", "WF-04", "WF-05", "WF-06", "WF-08", "WF-09"],
        editableModules: [],
        readableModules: Object.keys(captureTables),
      },
    };
  const match = path.match(/^\/v1\/records\/([^/]+)(?:\/([^/]+))?$/);
  if (!match || !Object.hasOwn(captureTables, match[1])) return null;
  let records = captureTables[match[1]];
  if (match[2])
    return (
      records.find((row) => row.recordID === decodeURIComponent(match[2])) ??
      null
    );
  for (const [key, value] of url.searchParams) {
    if (key === "ids")
      records = records.filter((row) =>
        value.split(",").includes(row.recordID),
      );
    if (key.startsWith("filter."))
      records = records.filter((row) => String(row[key.slice(7)]) === value);
  }
  const limit = Number(url.searchParams.get("limit") ?? 100);
  return url.searchParams.get("pagination") === "cursor"
    ? {
        records: records.slice(0, limit),
        limit,
        hasMore: false,
        nextCursor: null,
      }
    : {
        records: records.slice(0, limit),
        total: records.length,
        limit,
        offset: 0,
      };
}
