import { Temporal } from "@js-temporal/polyfill";
import { api, ApiError, executeAction, recordPath } from "@/lib/api";
import type {
  ActionOutcome,
  CursorRecordPage,
  JsonSchema,
  RecordData,
} from "@/lib/types";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";
import { restoreCommandIntent } from "@/features/commands/booking-intent";
import { validStoredRequest } from "@/features/commands/schema-model";
import {
  clearIntent,
  persistIntent,
  prepareIntent,
  readIntent,
  unknownOutcome,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentStorage,
} from "@/features/commands/intent";
import type { CalendarSlot } from "./calendar-board";

export type RescheduleContext = {
  userId: string;
  networkId: string;
  branchId: string;
  timeZone: string;
  allowedBranchIds: string[];
  actions: string[];
  schema: JsonSchema;
  record: RecordData;
};
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d*$/.test(value);
const truth = (value: unknown) =>
  value === true || value === "true" || value === 1 || value === "1";
export function confirmedRescheduleDuration(record: RecordData): number | null {
  const duration = Number(record.duration_minutes);
  const start =
    typeof record.starts_at === "string" ? Date.parse(record.starts_at) : NaN;
  const end =
    typeof record.ends_at === "string" ? Date.parse(record.ends_at) : NaN;
  return Number.isSafeInteger(duration) &&
    duration > 0 &&
    duration <= 1440 &&
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    (end - start) / 60000 === duration
    ? duration
    : null;
}
export function validateRescheduleRecord(
  record: RecordData,
  context: Omit<RescheduleContext, "record">,
  visitId?: string,
) {
  if (
    record.module !== "visits" ||
    record.network_id !== context.networkId ||
    record.branch_id !== context.branchId ||
    !id(record.recordID) ||
    (visitId && record.recordID !== visitId) ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 1 ||
    !context.allowedBranchIds.includes(context.branchId) ||
    !context.actions.includes("WF-05") ||
    !confirmedRescheduleDuration(record)
  )
    throw new Error(
      "Для переноса нужны актуальная запись, доступный филиал и подтверждённое время окончания",
    );
  return record;
}
export function rescheduleDestination(
  slot: CalendarSlot,
  timeZone: string,
  duration: number,
) {
  if (
    !id(slot.employeeId) ||
    !Number.isSafeInteger(duration) ||
    duration < 1 ||
    duration > 1440
  )
    throw new Error("Выберите сотрудника и точное время");
  const startsAt = Temporal.PlainDateTime.from(`${slot.date}T${slot.time}`)
    .toZonedDateTime(timeZone, { disambiguation: "reject" })
    .toInstant()
    .toString();
  const endsAt = Temporal.Instant.from(startsAt)
    .add({ minutes: duration })
    .toString();
  return { ...slot, employeeId: slot.employeeId, startsAt, endsAt };
}
export type RescheduleDestination = ReturnType<typeof rescheduleDestination>;
export function rescheduleRequest(
  context: RescheduleContext,
  destination: RescheduleDestination,
) {
  validateRescheduleRecord(context.record, context);
  if (
    !id(destination.employeeId) ||
    !Number.isFinite(Date.parse(destination.startsAt))
  )
    throw new Error("Выберите время переноса");
  return {
    networkId: context.networkId,
    mode: "move",
    visitId: context.record.recordID,
    expectedRevision: context.record.revision,
    branchId: context.branchId,
    employeeId: destination.employeeId,
    startsAt: destination.startsAt,
  };
}
export function rescheduleIntentScope(context: RescheduleContext) {
  return {
    userId: context.userId,
    networkId: context.networkId,
    code: "WF-05",
  };
}
export function validRescheduleRequest(
  request: Record<string, unknown>,
  context: RescheduleContext,
) {
  const allowed = new Set([
    "networkId",
    "mode",
    "visitId",
    "expectedRevision",
    "branchId",
    "employeeId",
    "startsAt",
  ]);
  return (
    Object.keys(request).every((key) => allowed.has(key)) &&
    request.networkId === context.networkId &&
    request.visitId === context.record.recordID &&
    request.mode === "move" &&
    request.branchId === context.branchId &&
    context.allowedBranchIds.includes(context.branchId) &&
    id(request.employeeId) &&
    typeof request.startsAt === "string" &&
    Number.isFinite(Date.parse(request.startsAt)) &&
    Number.isSafeInteger(request.expectedRevision) &&
    Number(request.expectedRevision) >= 1 &&
    validStoredRequest(context.schema, request)
  );
}
export function matchesRescheduleReceipt(
  outcome: ActionOutcome,
  request: Record<string, unknown>,
  duration: number | null,
) {
  const record = outcome.result?.visit as RecordData | undefined;
  return outcome.ok === true &&
    outcome.workflow === "WF-05" &&
    record?.module === "visits" &&
    record.network_id === request.networkId &&
    record.recordID === request.visitId &&
    record.branch_id === request.branchId &&
    record.employee_id === request.employeeId &&
    record.revision === Number(request.expectedRevision) + 1 &&
    Date.parse(String(record.starts_at)) ===
      Date.parse(String(request.startsAt)) &&
    confirmedRescheduleDuration(record) !== null &&
    (duration === null || confirmedRescheduleDuration(record) === duration)
    ? record
    : undefined;
}
export async function loadRescheduleItems(
  networkId: string,
  visitId: string,
  read: (path: string) => Promise<CursorRecordPage> = api<CursorRecordPage>,
) {
  const rows: RecordData[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = validateCursorRecordPage(
      await read(
        recordPath("visit_items", networkId, {
          "filter.visit_id": visitId,
          pagination: "cursor",
          limit: 100,
          cursor,
        }),
      ),
      100,
    );
    for (const row of page.records) {
      if (
        row.module !== "visit_items" ||
        row.network_id !== networkId ||
        row.visit_id !== visitId ||
        !id(row.recordID) ||
        seen.has(row.recordID)
      )
        throw new Error("Не удалось подтвердить услуги выбранной записи");
      seen.add(row.recordID);
      rows.push(row);
    }
    if (rows.length > 1000) throw new Error("Состав записи требует сверки");
    if (!page.hasMore) return rows;
    if (!page.nextCursor || cursors.has(page.nextCursor))
      throw new Error("Не удалось полностью прочитать услуги записи");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}
export function reschedulePreviewConflict({
  record,
  destination,
  networkId,
  branchId,
  visits,
  states,
  work,
  assignments,
  resourceIds = [],
  timeZone,
}: {
  record: RecordData;
  destination: RescheduleDestination;
  networkId: string;
  branchId: string;
  visits: RecordData[];
  states: RecordData[];
  work: RecordData[];
  assignments: RecordData[];
  resourceIds?: string[];
  timeZone: string;
}): string | null {
  const from = Date.parse(destination.startsAt),
    to = Date.parse(destination.endsAt);
  const date = Temporal.Instant.from(destination.startsAt)
    .toZonedDateTimeISO(timeZone)
    .toPlainDate()
    .toString();
  const sourceState = states.find(
    (s) => s.recordID === record.state_id && s.network_id === networkId,
  );
  if (!sourceState || truth(sourceState.is_terminal))
    return "Не удалось подтвердить возможность переноса записи";
  if (
    !assignments.some(
      (a) =>
        a.network_id === networkId &&
        a.branch_id === branchId &&
        a.employee_id === destination.employeeId &&
        truth(a.active) &&
        truth(a.can_receive_visits) &&
        String(a.valid_from) <= date &&
        (!a.valid_to || String(a.valid_to) >= date),
    )
  )
    return "Сотрудник не принимает в филиале в этот день";
  const overlaps = (a: unknown, b: unknown) =>
    Date.parse(String(a)) < to && Date.parse(String(b)) > from;
  for (const [field, value] of [
    ["employee_id", destination.employeeId],
    ...resourceIds.map((resource) => ["resource_id", resource]),
  ] as [string, string][]) {
    const rows = work.filter(
      (w) =>
        w.network_id === networkId &&
        w.branch_id === branchId &&
        w[field] === value,
    );
    if (
      !rows.some(
        (w) =>
          w.kind === "work" &&
          Date.parse(String(w.starts_at)) <= from &&
          Date.parse(String(w.ends_at)) >= to,
      )
    )
      return "Весь интервал должен входить в рабочее время";
    if (rows.some((w) => w.kind !== "work" && overlaps(w.starts_at, w.ends_at)))
      return "Интервал пересекается с перерывом или отсутствием";
  }
  for (const visit of visits) {
    if (visit.recordID === record.recordID) continue;
    const state = states.find(
      (s) => s.recordID === visit.state_id && s.network_id === networkId,
    );
    if (!state) return "Не удалось проверить статус существующей записи";
    if (!truth(state.occupies_slot)) continue;
    if (
      visit.employee_id !== destination.employeeId &&
      !resourceIds.includes(String(visit.resource_id)) &&
      !(visit.branch_id === branchId && !visit.employee_id)
    )
      continue;
    if (!visit.ends_at) {
      const day = Temporal.Instant.from(String(visit.starts_at))
        .toZonedDateTimeISO(timeZone)
        .toPlainDate()
        .toString();
      const lastDay = Temporal.Instant.from(destination.endsAt)
        .subtract({ nanoseconds: 1 })
        .toZonedDateTimeISO(timeZone)
        .toPlainDate()
        .toString();
      if (day >= date && day <= lastDay)
        return "В этот день есть запись с неуточнённым окончанием";
    } else if (overlaps(visit.starts_at, visit.ends_at))
      return "Интервал занят другой записью";
  }
  return null;
}

type SubmitResult =
  | { kind: "saved"; record: RecordData }
  | { kind: "error"; message: string; needsRefresh: boolean }
  | { kind: "ignored" };
/** Reuses the shared WF05 durable intention; never creates a second retry protocol. */
export class CalendarRescheduleSession {
  intent: Intent | null;
  pending = false;
  needsRefresh = false;
  storageBroken = false;
  private active = true;
  constructor(
    public context: RescheduleContext,
    private storage: IntentStorage,
    private execute: (
      code: string,
      request: Record<string, unknown>,
      key: string,
      actor?: string,
    ) => Promise<ActionOutcome> = executeAction,
    private read: (path: string) => Promise<RecordData> = api<RecordData>,
  ) {
    validateRescheduleRecord(context.record, context);
    this.intent = restoreCommandIntent(
      context.schema,
      readIntent(storage, rescheduleIntentScope(context)),
      {
        ...rescheduleIntentScope(context),
        branchId: context.branchId,
        allowedBranchIds: context.allowedBranchIds,
        actions: context.actions,
        initial: { visitId: context.record.recordID, mode: "move" },
      },
    );
    if (this.intent && !validRescheduleRequest(this.intent.request, context))
      throw new Error(
        "Сохранённый запрос относится к другому филиалу или действию. Сначала проверьте его результат",
      );
  }
  stop() {
    this.active = false;
  }
  get locked() {
    return (
      this.pending || this.storageBroken || this.intent?.state === "unknown"
    );
  }
  async refresh(): Promise<RecordData | undefined> {
    if (!this.active || this.locked) return;
    this.pending = true;
    try {
      const record = await this.read(
        `/v1/records/visits/${this.context.record.recordID}?networkId=${this.context.networkId}`,
      );
      if (!this.active) return;
      validateRescheduleRecord(
        record,
        this.context,
        this.context.record.recordID,
      );
      this.context = { ...this.context, record };
      this.needsRefresh = false;
      return record;
    } finally {
      this.pending = false;
    }
  }
  async submit(destination: RescheduleDestination): Promise<SubmitResult> {
    if (!this.active || this.pending || this.storageBroken || this.needsRefresh)
      return { kind: "ignored" };
    let operation: Intent | null = null;
    let wasUnknown = false;
    this.pending = true;
    try {
      const prior = restoreCommandIntent(
        this.context.schema,
        readIntent(this.storage, rescheduleIntentScope(this.context)),
        {
          ...rescheduleIntentScope(this.context),
          branchId: this.context.branchId,
          allowedBranchIds: this.context.allowedBranchIds,
          actions: this.context.actions,
          initial: { visitId: this.context.record.recordID, mode: "move" },
        },
      );
      if (prior && !validRescheduleRequest(prior.request, this.context))
        throw new Error("Сначала проверьте сохранённую операцию");
      wasUnknown = prior?.state === "unknown";
      this.intent = prior;
      const request =
        prior?.state === "unknown"
          ? prior.request
          : rescheduleRequest(this.context, destination);
      operation = prepareIntent(
        rescheduleIntentScope(this.context),
        request,
        prior,
      );
      try {
        persistIntent(this.storage, operation);
      } catch (error) {
        this.storageBroken = true;
        throw error;
      }
      this.intent = operation;
      const result = await this.execute(
        "WF-05",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (!this.active) return { kind: "ignored" };
      const saved = matchesRescheduleReceipt(
        result,
        operation.request,
        this.context.record.revision === operation.request.expectedRevision
          ? confirmedRescheduleDuration(this.context.record)
          : null,
      );
      if (!saved)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Не удалось подтвердить перенос. Повторите сохранённый запрос",
        );
      if (!settleIntent(this.storage, operation, "clear", this.active))
        return { kind: "ignored" };
      this.intent = null;
      return { kind: "saved", record: saved };
    } catch (error) {
      if (!this.active) return { kind: "ignored" };
      const unknown = retainsUnresolvedIntent(error, wasUnknown);
      if (operation && !unknown) {
        const rejected: Intent = { ...operation, state: "rejected" };
        try {
          if (!settleIntent(this.storage, operation, "rejected", this.active))
            return { kind: "ignored" };
          this.intent = rejected;
        } catch {
          this.storageBroken = true;
        }
      } else if (!operation) this.storageBroken = true;
      this.needsRefresh =
        !unknown && error instanceof ApiError && error.status === 409;
      return {
        kind: "error",
        message:
          error instanceof Error
            ? error.message
            : "Не удалось перенести запись",
        needsRefresh: this.needsRefresh,
      };
    } finally {
      this.pending = false;
    }
  }
}
