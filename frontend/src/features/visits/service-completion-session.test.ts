import test from "node:test";
import assert from "node:assert/strict";
import { WORKFLOW_INPUT_SCHEMAS } from "../../../../modules/domain/contracts.mjs";
import { ApiError } from "@/lib/api";
import type { JsonSchema, RecordData } from "@/lib/types";
import type {
  ServiceCompletionLine,
  VisitPaymentContext,
} from "@/features/finance/visit-payment-context";
import { ServiceCompletionSession } from "./service-completion-session";

const schema = WORKFLOW_INPUT_SCHEMAS["WF-06"] as JsonSchema;
const record = {
  module: "visits",
  recordID: "10",
  revision: 3,
  network_id: "1",
  branch_id: "2",
  client_id: "3",
  employee_id: "4",
  state_id: "5",
} as RecordData;
const context = { userId: "7", networkId: "1", branchId: "2", record };
const line = (
  visitItemId: string,
  kind: "sale" | "procedure",
): ServiceCompletionLine => ({
  visitItemId,
  serviceId: visitItemId === "11" ? "21" : "22",
  requiredQuantity: "1.0000",
  deliveredQuantity: "0.0000",
  kind,
  state: "pending",
});
const ordinary = [line("11", "sale")],
  mixed = [...ordinary, line("12", "procedure")];
function storage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
  };
}
function outcome(lines: ServiceCompletionLine[]) {
  return {
    ok: true,
    workflow: "WF-06",
    operationId: "90",
    result: {
      visit: { ...record, revision: 4 },
      deliveries: lines.map((l, i) => ({
        module: "service_deliveries",
        network_id: "1",
        recordID: String(100 + i),
        operation_id: "90",
        visit_id: "10",
        visit_item_id: l.visitItemId,
        service_id: l.serviceId,
        client_id: "3",
        branch_id: "2",
        employee_id: "4",
        quantity: "1",
        sale_item_id: l.kind === "sale" ? "30" : null,
      })),
    },
  };
}
function readback(lines: ServiceCompletionLine[]) {
  return {
    serviceCompletion: {
      canComplete: false,
      blockedReason: null,
      completed: true,
      lines: lines.map((l) => ({
        ...l,
        state: "delivered",
        deliveredQuantity: l.requiredQuantity,
      })),
    },
  } as VisitPaymentContext;
}
const fresh = async () => ({ ...record, revision: 4 });
for (const [label, lines] of [
  ["обычной", ordinary],
  ["смешанной", mixed],
] as const)
  test(`подтверждает оказание ${label} записи после актуального чтения`, async () => {
    const store = storage();
    const session = new ServiceCompletionSession(
      context,
      schema,
      store,
      async () => outcome(lines),
      fresh,
      async () => readback(lines),
    );
    assert.ok("record" in (await session.submit(lines)));
    assert.equal(store.getItem("epilaniya:intent:v1:7:1:WF-06"), null);
  });
test("повтор после неизвестного ответа сохраняет тело и ключ и не теряет запрос при расхождении readback", async () => {
  const store = storage(),
    calls: unknown[][] = [];
  const execute = async (
    ...args: Parameters<typeof import("@/lib/api").executeAction>
  ) => {
    calls.push(args);
    if (calls.length === 1) throw new Error("network");
    return outcome(mixed);
  };
  const first = new ServiceCompletionSession(
    context,
    schema,
    store,
    execute,
    fresh,
    async () => readback(mixed),
  );
  assert.ok("error" in (await first.submit(mixed)));
  const second = new ServiceCompletionSession(
    context,
    schema,
    store,
    execute,
    fresh,
    async () => readback(ordinary),
  );
  assert.ok("error" in (await second.submit()));
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(second.intent?.state, "unknown");
  const third = new ServiceCompletionSession(
    context,
    schema,
    store,
    execute,
    fresh,
    async () => readback(mixed),
  );
  assert.ok("record" in (await third.submit()));
  assert.deepEqual(calls[0], calls[2]);
});
test("не принимает неверную ревизию или идентичность результата", async () => {
  for (const visit of [
    { ...record, revision: 5 },
    { ...record, revision: 4, branch_id: "8" },
  ]) {
    const store = storage(),
      result = outcome(ordinary);
    result.result.visit = visit;
    const session = new ServiceCompletionSession(
      context,
      schema,
      store,
      async () => result,
      fresh,
      async () => readback(ordinary),
    );
    assert.ok("error" in (await session.submit(ordinary)));
    assert.equal(session.intent?.state, "unknown");
  }
});
test("поздний ответ не изменяет сохранённый запрос", async () => {
  const store = storage();
  let resolve!: (value: ReturnType<typeof outcome>) => void;
  const session = new ServiceCompletionSession(
    context,
    schema,
    store,
    () =>
      new Promise((r) => {
        resolve = r;
      }),
    fresh,
    async () => readback(ordinary),
  );
  const promise = session.submit(ordinary);
  session.stop();
  resolve(outcome(ordinary));
  assert.ok("ignored" in (await promise));
  assert.ok(store.getItem("epilaniya:intent:v1:7:1:WF-06"));
});
test("чужой филиал, клиент и запись не восстанавливают запрос; отзыв права не очищает его", async () => {
  const store = storage();
  const first = new ServiceCompletionSession(
    context,
    schema,
    store,
    async () => {
      throw new Error("network");
    },
    fresh,
    async () => readback(ordinary),
  );
  await first.submit(ordinary);
  for (const altered of [
    { ...record, branch_id: "8" },
    { ...record, client_id: "8" },
    { ...record, recordID: "8" },
  ])
    assert.throws(
      () =>
        new ServiceCompletionSession(
          {
            ...context,
            branchId: String((altered as RecordData).branch_id),
            record: altered,
          },
          schema,
          store,
        ),
    );
  const retry = new ServiceCompletionSession(
    context,
    schema,
    store,
    async () => {
      throw new ApiError(403, "ROLE_FORBIDDEN", "Нет права");
    },
    fresh,
    async () => readback(ordinary),
  );
  assert.ok("error" in (await retry.submit()));
  assert.equal(retry.intent?.state, "unknown");
});

test("не подтверждает чужие, повторные или сторнированные оказания", async () => {
  for (const mutate of [
    (rows: Record<string, unknown>[]) => {
      rows[0].network_id = "8";
    },
    (rows: Record<string, unknown>[]) => {
      rows[0].reverses_id = "9";
    },
    (rows: Record<string, unknown>[]) => {
      rows[1].recordID = rows[0].recordID;
    },
    (rows: Record<string, unknown>[]) => {
      rows[1].sale_item_id = "30";
    },
  ]) {
    const store = storage(),
      result = outcome(mixed);
    mutate(result.result.deliveries);
    const session = new ServiceCompletionSession(
      context,
      schema,
      store,
      async () => result,
      fresh,
      async () => readback(mixed),
    );
    assert.ok("error" in (await session.submit(mixed)));
    assert.equal(session.intent?.state, "unknown");
  }
});

test("поздний ответ после смены пользователя или сети не меняет новую область", async () => {
  for (const changed of [
    { userId: "8", networkId: "1" },
    { userId: "7", networkId: "8" },
  ]) {
    const store = storage();
    let resolve!: (value: ReturnType<typeof outcome>) => void;
    const old = new ServiceCompletionSession(
      context,
      schema,
      store,
      () =>
        new Promise((done) => {
          resolve = done;
        }),
      fresh,
      async () => readback(ordinary),
    );
    const request = old.submit(ordinary);
    old.stop();
    const nextRecord = {
      ...record,
      network_id: changed.networkId,
    } as RecordData;
    const next = new ServiceCompletionSession(
      { ...context, ...changed, record: nextRecord },
      schema,
      store,
    );
    assert.equal(next.intent, null);
    resolve(outcome(ordinary));
    assert.ok("ignored" in (await request));
    assert.ok(store.getItem("epilaniya:intent:v1:7:1:WF-06"));
    assert.equal(
      store.getItem(
        `epilaniya:intent:v1:${changed.userId}:${changed.networkId}:WF-06`,
      ),
      null,
    );
  }
});
