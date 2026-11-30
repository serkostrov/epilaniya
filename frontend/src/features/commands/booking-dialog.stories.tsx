import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { SWRConfig } from "swr";
import { WORKFLOW_INPUT_SCHEMAS } from "../../../../modules/domain/contracts.mjs";
import { Button } from "@/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import {
  WorkspaceContext,
  type Workspace,
} from "@/features/workspace/workspace-provider";
import type { ActionOutcome, JsonSchema, RecordData } from "@/lib/types";
import type { Draft } from "./schema-model";
import { CommandDialog } from "./command-dialog";

const networkId = "9000";
const row = (module: string, recordID: string, values: Draft): RecordData => ({
  module,
  recordID,
  revision: 1,
  network_id: networkId,
  ...values,
});
const branches = [
  row("branches", "10", {
    name: "Демонстрационный филиал",
    timezone: "Europe/Moscow",
    active: true,
  }),
  row("branches", "11", {
    name: "Второй демонстрационный филиал",
    timezone: "Europe/Moscow",
    active: true,
  }),
];
const employees = [
  row("employees", "20", {
    full_name: "Демонстрационный специалист",
    status: "active",
  }),
  row("employees", "21", { full_name: "Второй специалист", status: "active" }),
];
const serviceNames = [
  "Молочный пилинг + восстанавливающая маска",
  "Ноги полностью",
  "Голени с коленями",
  "RF тела + вакуумный массаж. Зона на выбор",
  "Уход за лицом",
  "Консультация косметолога",
];
const services = serviceNames.map((name, index) =>
  row("services", String(30 + index), {
    name,
    category: index === 1 || index === 2 ? "Эпиляция" : "Косметология",
    base_price_minor: [
      "169000",
      "420000",
      "240000",
      "100000",
      "250000",
      "50000",
    ][index],
    duration_minutes: [45, 75, 45, 30, 60, 20][index],
    active: true,
    requires_resource: index === 3,
  }),
);
const source = row("channels", "50", {
  name: "Источник не указан",
  is_unknown: true,
  active: true,
});
const initialClient = row("clients", "60", {
  full_name: "Иванова Анна Сергеевна",
  last_name: "Иванова",
  first_name: "Анна",
  middle_name: "Сергеевна",
  active: true,
  personal_discount_bps: "0",
});
const modules = [
  "branches",
  "employees",
  "employee_branches",
  "services",
  "service_offers",
  "employee_services",
  "service_deliveries",
  "clients",
  "client_contacts",
  "client_metrics",
  "channels",
  "resources",
  "leads",
  "lifecycle_states",
  "client_product_units",
  "client_products",
  "retail_items",
];
const workspace: Workspace = {
  networkId,
  branchId: "10",
  timeZone: "Europe/Moscow",
  branches,
  identity: {
    userId: "9001",
    name: "Демонстрационный оператор",
    networks: [networkId],
  },
  schema: {
    modules: modules.map((handle) => ({
      handle,
      label: handle,
      writeMode: "config",
      fields: [],
    })),
    workflows: ["WF-01", "WF-04"].map((code) => ({
      code,
      title: code === "WF-04" ? "Новая запись" : "Новый клиент",
      inputSchema: (
        WORKFLOW_INPUT_SCHEMAS as unknown as Record<string, JsonSchema>
      )[code],
    })),
    actor: {
      id: "9001",
      networkId,
      branches: ["10", "11"],
      roles: [],
      superuser: false,
    },
    permissions: {
      actions: ["WF-01", "WF-04", "WF-06"],
      editableModules: [],
      readableModules: modules,
      operations: ["manual_duration"],
    },
  },
};

/** Story-local transport: the real form never contacts a backend in this story. */
function installSyntheticTransport(loseResponse: "none" | "client" | "visit") {
  const originalFetch = window.fetch;
  const records: Record<string, RecordData[]> = {
    branches,
    employees,
    services,
    channels: [source],
    retail_items: [row("retail_items", "95", {name: "Демонстрационный крем", active: true, price_minor: "90000"})],
    clients: [initialClient],
    client_metrics: [row("client_metrics", "97", { client_id: "60", visits_count: 3, data_as_of: "2026-11-01T08:00:00Z" })],
    client_contacts: [
      row("client_contacts", "61", {
        client_id: "60",
        kind: "phone",
        raw_value: "+1 (555) 555-0101",
        normalized_value: "+15555550101",
        is_primary: true,
        active: true,
      }),
      row("client_contacts", "62", {
        client_id: "60",
        kind: "email",
        raw_value: "anna@example.invalid",
        normalized_value: "anna@example.invalid",
        active: true,
      }),
    ],
    resources: [
      row("resources", "40", {
        name: "Демонстрационный аппарат",
        branch_id: "10",
        active: true,
      }),
    ],
    service_offers: branches.flatMap((branch, bi) =>
      services.map((service, index) =>
        row("service_offers", String(100 + bi * 10 + index), {
          service_id: service.recordID,
          branch_id: branch.recordID,
          active: true,
        }),
      ),
    ),
    employee_services: branches.flatMap((branch, bi) =>
      employees.flatMap((employee, ei) =>
        services.map((service, index) =>
          row("employee_services", String(200 + bi * 100 + ei * 10 + index), {
            service_id: service.recordID,
            employee_id: employee.recordID,
            branch_id: branch.recordID,
            active: true,
          }),
        ),
      ),
    ),
    employee_branches: employees.map((employee, index) =>
      row("employee_branches", String(500 + index), {
        branch_id: "10",
        employee_id: employee.recordID,
        active: true,
        can_receive_visits: true,
        valid_from: "2020-01-01",
      }),
    ),
    service_deliveries: ["32", "33", "31"].map((service_id, index) =>
      row("service_deliveries", String(600 + index), {
        service_id,
        employee_id: "20",
        branch_id: "10",
        visit_id: String(700 + index),
        occurred_at: new Date(Date.now() - 86400000).toISOString(),
      }),
    ),
    lifecycle_states: [
      row("lifecycle_states", "80", {
        name: "Ожидание",
        code: "booked",
        entity_kind: "visit",
        active: true,
        is_initial: true,
      }),
      ...["arrived", "no_show", "confirmed"].map((code, index) =>
        row("lifecycle_states", String(81 + index), {code, name: code, entity_kind: "visit", active: true}),
      ),
    ],
  };
  const receipts = new Map<string, ActionOutcome>();
  const trace = {
    requests: [] as { code: string; operationKey: string; request: Draft }[],
    clientsCreated: 0,
    visitsCreated: 0,
    rejectedResponse: false,
  };
  (window as unknown as { bookingStory: typeof trace }).bookingStory = trace;
  const response = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  const mock: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      location.href,
    );
    if (!url.pathname.startsWith("/api/domain/"))
      return originalFetch(input, init);
    const action = url.pathname.match(/\/actions\/(WF-\d+)/)?.[1];
    if (action) {
      const body = JSON.parse(String(init?.body)) as {
        request: Draft;
        operationKey: string;
      };
      trace.requests.push({ code: action, ...body });
      let receipt = receipts.get(body.operationKey);
      if (!receipt) {
        if (action === "WF-01" && body.request.clientId) {
          const position = records.clients.findIndex((client) => client.recordID === body.request.clientId);
          const current = records.clients[position];
          if (!current || body.request.expectedRevision !== current.revision)
            return response({ error: { code: "REVISION_CONFLICT", message: "Карточка уже изменена" } }, 409);
          const client = {
            ...current,
            revision: current.revision + 1,
            ...(typeof body.request.note === "string" ? { note: body.request.note } : {}),
            ...(typeof body.request.birthDate === "string" ? { birth_date: body.request.birthDate } : {}),
          };
          records.clients[position] = client;
          receipt = { ok: true, workflow: action, result: { client } };
        } else if (action === "WF-01") {
          const request = body.request;
          const client = row("clients", "63", {
            active: true,
            full_name:
              [request.lastName, request.firstName, request.middleName]
                .filter(Boolean)
                .join(" ") || request.fullName,
            last_name: request.lastName,
            first_name: request.firstName,
            middle_name: request.middleName,
            personal_discount_bps: "0",
          });
          records.clients.push(client);
          for (const [index, contact] of (
            (request.contacts ?? []) as Draft[]
          ).entries())
            records.client_contacts.push(
              row("client_contacts", String(640 + index), {
                client_id: client.recordID,
                kind: contact.kind,
                raw_value: contact.value,
                normalized_value: contact.value,
                is_primary: Boolean(contact.primary),
                active: true,
              }),
            );
          trace.clientsCreated++;
          receipt = { ok: true, workflow: action, result: { client } };
        } else {
          trace.visitsCreated++;
          receipt = {
            ok: true,
            workflow: action,
            result: {
              visit: row("visits", "90", {
                ...body.request,
                client_id: body.request.clientId,
                branch_id: body.request.branchId,
              }),
            },
          };
        }
        receipts.set(body.operationKey, receipt);
      }
      if (
        !trace.rejectedResponse &&
        ((loseResponse === "client" && action === "WF-01") ||
          (loseResponse === "visit" && action === "WF-04"))
      ) {
        trace.rejectedResponse = true;
        throw new TypeError("Synthetic lost response");
      }
      return response(receipt);
    }
    const match = url.pathname.match(/\/records\/([^/]+)(?:\/([^/]+))?/);
    if (!match)
      return response(
        { error: { message: "Запрос не предусмотрен синтетической историей" } },
        404,
      );
    const [, module, id] = match;
    let rows = [...(records[module] ?? [])];
    if (id)
      return rows.find((record) => record.recordID === id)
        ? response(rows.find((record) => record.recordID === id))
        : response({ error: { message: "Запись недоступна" } }, 404);
    for (const [key, expected] of url.searchParams) {
      if (key.startsWith("filter."))
        rows = rows.filter(
          (record) => String(record[key.slice(7)]) === expected,
        );
    }
    const ids = url.searchParams.get("ids");
    if (ids)
      rows = rows.filter((record) => ids.split(",").includes(record.recordID));
    const query = url.searchParams.get("q")?.toLocaleLowerCase("ru");
    if (query)
      rows = rows.filter(
        (record) =>
          Object.values(record).some((value) =>
            String(value).toLocaleLowerCase("ru").includes(query),
          ) ||
          (module === "clients" &&
            records.client_contacts.some(
              (contact) =>
                contact.client_id === record.recordID &&
                String(contact.raw_value).includes(query),
            )),
      );
    const limit = Number(url.searchParams.get("limit") || 40),
      offset = Number(url.searchParams.get("offset") || 0);
    return response({
      records: rows.slice(offset, offset + limit),
      total: rows.length,
      limit,
      offset,
      hasMore: false,
      nextCursor: null,
    });
  };
  window.fetch = mock;
  return () => {
    if (window.fetch === mock) window.fetch = originalFetch;
  };
}

function BookingDialogStory({
  emptyClient = false,
  loseResponse = "none",
  resourceRequired = false,
  legacyBackend = false,
}: {
  emptyClient?: boolean;
  loseResponse?: "none" | "client" | "visit";
  resourceRequired?: boolean;
  legacyBackend?: boolean;
}) {
  const [ready, setReady] = useState(false),
    [open, setOpen] = useState(true);
  const [cache] = useState(() => new Map());
  useEffect(() => {
    const restore = installSyntheticTransport(loseResponse);
    setReady(true);
    return restore;
  }, [loseResponse]);
  const storyWorkspace = legacyBackend
    ? {
        ...workspace,
        schema: {
          ...workspace.schema,
          workflows: workspace.schema.workflows.map((workflow) => {
            const inputSchema = { ...workflow.inputSchema };
            delete inputSchema["x-resource-selection"];
            return { ...workflow, inputSchema };
          }),
        },
      }
    : workspace;
  return (
    <WorkspaceContext value={storyWorkspace}>
      <SWRConfig
        value={{
          provider: () => cache,
          revalidateOnFocus: false,
          errorRetryCount: 0,
        }}
      >
        <main className="min-h-dvh bg-muted p-6">
          <h1 className="text-xl font-medium">
            Синтетическая запись · Storybook
          </h1>
          <p className="my-4 text-sm text-muted-foreground">
            Изолированные демонстрационные данные. Запросы не отправляются на
            сервер.
          </p>
          <Button onClick={() => setOpen(true)}>Открыть запись</Button>
          {ready ? (
            <CommandDialog
              code="WF-04"
              open={open}
              onOpenChange={setOpen}
              initial={{
                branchId: "10",
                employeeId: "20",
                startsAt: "2026-11-12T12:00:00+03:00",
                ...(emptyClient ? {} : { clientId: "60" }),
                sourceId: "50",
                items: resourceRequired
                  ? [{ serviceId: "33", quantity: "1" }]
                  : [
                      { serviceId: "30", quantity: "1" },
                      { serviceId: "31", quantity: "1" },
                    ],
              }}
            />
          ) : null}
        </main>
        <Toaster />
      </SWRConfig>
    </WorkspaceContext>
  );
}

const meta = {
  id: "booking-dialog-layout",
  title: "Бизнес-формы/Запись",
  component: BookingDialogStory,
  parameters: {
    layout: "fullscreen",
    nextjs: { appDirectory: true, navigation: { pathname: "/calendar" } },
  },
} satisfies Meta<typeof BookingDialogStory>;
export default meta;
type Story = StoryObj<typeof meta>;
export const AutomaticResource: Story = { args: { resourceRequired: true } };
export const LegacyResource: Story = {
  args: { resourceRequired: true, legacyBackend: true },
};
export const ExistingClient: Story = { name: "Выбранный клиент" };
export const NewClient: Story = {
  name: "Новый клиент",
  args: { emptyClient: true },
};
export const LostVisitResponse: Story = {
  name: "Повтор создания записи",
  args: { loseResponse: "visit" },
};
export const LostClientResponse: Story = {
  name: "Повтор создания клиента",
  args: { emptyClient: true, loseResponse: "client" },
};
