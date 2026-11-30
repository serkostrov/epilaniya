import { api, ApiError, executeAction } from "@/lib/api";
import type { ActionOutcome, JsonSchema, RecordData } from "@/lib/types";
import { validStoredRequest } from "@/features/commands/schema-model";
import {
  persistIntent,
  prepareIntent,
  readIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentStorage,
} from "@/features/commands/intent";
import {
  loadVisitPaymentContext,
  validServiceCompletion,
  type ServiceCompletionLine,
  type VisitPaymentContext,
} from "@/features/finance/visit-payment-context";
import { procedureQuantityUnits } from "@/features/finance/package-procedure-balance";
import { readPaymentPlan } from "@/features/finance/visit-payment-plan";
import { visitEditScope, type VisitEditContext } from "./edit-model";

type Frozen = Intent & {
  branchId: string;
  clientId: string;
  employeeId: string;
  stateId: unknown;
  lines: ServiceCompletionLine[];
};
const sameQuantity = (a: unknown, b: unknown) => {
  try {
    return (
      typeof a === "string" &&
      typeof b === "string" &&
      procedureQuantityUnits(a) === procedureQuantityUnits(b)
    );
  } catch {
    return false;
  }
};
const id = (v: unknown) => typeof v === "string" && /^[1-9]\d{0,18}$/.test(v);
const scope = (c: VisitEditContext) => ({
  userId: c.userId,
  networkId: c.networkId,
  code: "WF-06",
});
export class ServiceCompletionSession {
  intent: Frozen | null = null;
  pending = false;
  private active = true;
  constructor(
    private context: VisitEditContext,
    private schema: JsonSchema,
    private storage: IntentStorage,
    private execute: typeof executeAction = executeAction,
    private read: (path: string) => Promise<RecordData> = api,
    private readContext: (
      record: RecordData,
      network: string,
      user: string,
    ) => Promise<VisitPaymentContext> = loadVisitPaymentContext,
  ) {
    const { record, networkId, branchId, userId } = context;
    const other = [
      readIntent(storage, { userId, networkId, code: "WF-05" }),
      readIntent(storage, visitEditScope(context)),
    ];
    const payment = readPaymentPlan(storage, {
      userId,
      networkId,
      branchId,
      visitId: record.recordID,
      clientId: String(record.client_id ?? ""),
      employeeId: String(record.employee_id ?? ""),
    });
    if (
      other.some((v) => v?.state === "unknown") ||
      payment?.state === "unknown"
    )
      throw new Error(
        "Сначала завершите незавершённую операцию записи или оплаты.",
      );
    const stored = readIntent(storage, scope(context)) as Frozen | null;
    if (stored?.state === "unknown") {
      const req = stored.request;
      if (
        req.mode !== "complete_services" ||
        req.visitId !== record.recordID ||
        req.networkId !== networkId ||
        !Number.isSafeInteger(req.expectedRevision) ||
        Number(req.expectedRevision) < 1 ||
        !validStoredRequest(schema, req) ||
        Object.keys(req).some(
          (k) =>
            ![
              "networkId",
              "visitId",
              "mode",
              "expectedRevision",
              "reason",
            ].includes(k),
        ) ||
        stored.branchId !== branchId ||
        stored.clientId !== record.client_id ||
        stored.employeeId !== record.employee_id ||
        stored.stateId !== record.state_id ||
        !Array.isArray(stored.lines) ||
        !stored.lines.length ||
        !validServiceCompletion({
          canComplete: true,
          blockedReason: null,
          completed: false,
          lines: stored.lines,
        })
      )
        throw new Error(
          "Повторите незавершённую операцию в исходной записи и форме.",
        );
      this.intent = stored;
    }
  }
  stop() {
    this.active = false;
  }
  async submit(lines?: ServiceCompletionLine[]) {
    if (!this.active || this.pending) return { ignored: true } as const;
    this.pending = true;
    const wasUnknown = this.intent?.state === "unknown";
    let received = false;
    try {
      const c = this.context,
        record = c.record;
      if (!this.intent) {
        if (!lines?.length || !id(record.client_id) || !id(record.employee_id))
          throw new Error("Не удалось подтвердить состав услуг");
        const request = {
          networkId: c.networkId,
          visitId: record.recordID,
          mode: "complete_services",
          expectedRevision: record.revision,
        };
        if (!validStoredRequest(this.schema, request))
          throw new Error(
            "Команда оказания недоступна в текущей версии системы",
          );
        this.intent = {
          ...prepareIntent(scope(c), request, null),
          branchId: c.branchId,
          clientId: String(record.client_id),
          employeeId: String(record.employee_id),
          stateId: record.state_id,
          lines: structuredClone(lines),
        };
      }
      const operation = this.intent;
      if (!operation) throw new Error("Не удалось подготовить операцию");
      persistIntent(this.storage, operation);
      const outcome: ActionOutcome = await this.execute(
        "WF-06",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (!this.active) return { ignored: true } as const;
      const matchVisit = (v: RecordData | undefined, exact: boolean) =>
        Boolean(
          v &&
          v.module === "visits" &&
          v.recordID === record.recordID &&
          v.network_id === c.networkId &&
          v.branch_id === operation.branchId &&
          v.client_id === operation.clientId &&
          v.employee_id === operation.employeeId &&
          v.state_id === operation.stateId &&
          Number.isSafeInteger(v.revision) &&
          (exact
            ? v.revision === Number(operation.request.expectedRevision) + 1
            : v.revision >= Number(operation.request.expectedRevision) + 1),
        );
      const deliveries = outcome.result?.deliveries as RecordData[] | undefined;
      const returned = outcome.result?.visit as RecordData | undefined;
      if (
        !outcome.ok ||
        outcome.error ||
        outcome.workflow !== "WF-06" ||
        !id(outcome.operationId) ||
        !matchVisit(returned, true) ||
        !Array.isArray(deliveries) ||
        deliveries.length !== operation.lines.length ||
        new Set(deliveries.map((d) => d.recordID)).size !== deliveries.length ||
        operation.lines.some(
          (line) =>
            deliveries.filter(
              (d) =>
                d.module === "service_deliveries" &&
                d.network_id === c.networkId &&
                !d.reverses_id &&
                id(d.recordID) &&
                d.operation_id === outcome.operationId &&
                d.visit_id === record.recordID &&
                d.visit_item_id === line.visitItemId &&
                d.service_id === line.serviceId &&
                d.client_id === operation.clientId &&
                d.branch_id === operation.branchId &&
                d.employee_id === operation.employeeId &&
                sameQuantity(d.quantity, line.requiredQuantity) &&
                (line.kind === "procedure"
                  ? !d.sale_item_id
                  : id(d.sale_item_id)),
            ).length !== 1,
        )
      )
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил оказание. Повторите исходный запрос.",
        );
      received = true;
      const fresh = await this.read(
        `/v1/records/visits/${record.recordID}?networkId=${c.networkId}`,
      );
      if (!this.active) return { ignored: true } as const;
      if (!matchVisit(fresh, false))
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Не удалось подтвердить актуальную запись",
        );
      const data = await this.readContext(fresh, c.networkId, c.userId);
      if (!this.active) return { ignored: true } as const;
      const completion = data.serviceCompletion;
      if (
        !completion ||
        !validServiceCompletion(completion) ||
        !completion.completed ||
        completion.lines.length !== operation.lines.length ||
        operation.lines.some(
          (line) =>
            !completion.lines.some(
              (row) =>
                row.visitItemId === line.visitItemId &&
                row.serviceId === line.serviceId &&
                row.kind === line.kind &&
                row.requiredQuantity === line.requiredQuantity &&
                row.deliveredQuantity === line.requiredQuantity &&
                row.state === "delivered",
            ),
        )
      )
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Не удалось подтвердить оказание всех услуг. Повторите исходный запрос.",
        );
      if (!settleIntent(this.storage, operation, "clear", this.active))
        return { ignored: true } as const;
      this.intent = null;
      return { record: fresh } as const;
    } catch (failure) {
      if (!this.active) return { ignored: true } as const;
      if (
        this.intent &&
        !retainsUnresolvedIntent(failure, wasUnknown, received)
      ) {
        if (!settleIntent(this.storage, this.intent, "rejected", this.active))
          return { ignored: true } as const;
        this.intent = null;
      }
      return {
        error:
          failure instanceof Error
            ? failure.message
            : "Не удалось оказать услуги",
      } as const;
    } finally {
      this.pending = false;
    }
  }
}
