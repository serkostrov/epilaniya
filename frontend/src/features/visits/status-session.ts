import { api, ApiError, executeAction } from "@/lib/api";
import type { ActionOutcome, JsonSchema, RecordData } from "@/lib/types";
import { validStoredRequest } from "@/features/commands/schema-model";
import {
  readIntent,
  prepareIntent,
  persistIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentStorage,
} from "@/features/commands/intent";
import { visitEditScope, type VisitEditContext } from "./edit-model";

export type VisitStatusChoice = {
  stateId: string;
  actionCode: string;
  label: string;
  requiresReason: boolean;
  workflow: "WF-05" | "WF-06";
  mode?: "attendance";
};
export function statusRequest(
  context: VisitEditContext,
  choice: VisitStatusChoice,
  reason = "",
): Record<string, unknown> {
  const base = {
    networkId: context.networkId,
    visitId: context.record.recordID,
    expectedRevision: context.record.revision,
  };
  return choice.workflow === "WF-05"
    ? {
        ...base,
        mode: "edit",
        patch: { stateId: choice.stateId },
        reason: "Изменение статуса исходной записи",
      }
    : choice.mode === "attendance"
      ? { ...base, mode: "attendance", stateId: choice.stateId }
      : {
          ...base,
          stateId: choice.stateId,
          actionCode: choice.actionCode,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        };
}
export function statusScope(
  context: VisitEditContext,
  code: "WF-05" | "WF-06",
) {
  return code === "WF-05"
    ? visitEditScope(context)
    : { userId: context.userId, networkId: context.networkId, code };
}
function targetState(request: Record<string, unknown>, code: string) {
  return code === "WF-05"
    ? (request.patch as Record<string, unknown>)?.stateId
    : request.stateId;
}
export function validStatusRequest(
  request: Record<string, unknown>,
  context: VisitEditContext,
  code: "WF-05" | "WF-06",
  schema: JsonSchema,
) {
  if (
    !validStoredRequest(schema, request) ||
    request.networkId !== context.networkId ||
    request.visitId !== context.record.recordID ||
    !Number.isSafeInteger(request.expectedRevision) ||
    Number(request.expectedRevision) < 1 ||
    context.record.module !== "visits" ||
    context.record.network_id !== context.networkId ||
    context.record.branch_id !== context.branchId ||
    !/^[1-9]\d*$/.test(String(targetState(request, code)))
  )
    return false;
  const attendance = code === "WF-06" && request.mode === "attendance";
  const fields =
    code === "WF-05"
      ? ["networkId", "visitId", "expectedRevision", "mode", "reason", "patch"]
      : attendance
        ? ["networkId", "visitId", "expectedRevision", "mode", "stateId"]
        : [
            "networkId",
            "visitId",
            "expectedRevision",
            "stateId",
            "actionCode",
            "reason",
          ];
  if (Object.keys(request).some((key) => !fields.includes(key))) return false;
  if (code === "WF-05")
    return (
      Boolean(context.record.source_legacy_visit_id) &&
      request.mode === "edit" &&
      typeof request.reason === "string" &&
      Boolean(request.reason.trim()) &&
      Object.keys(request.patch as object).length === 1
    );
  return (
    attendance ||
    (typeof request.actionCode === "string" &&
      Boolean(request.actionCode.trim()))
  );
}
export class VisitStatusSession {
  intent: Intent | null;
  pending = false;
  private active = true;
  readonly code: "WF-05" | "WF-06";
  constructor(
    private context: VisitEditContext,
    code: "WF-05" | "WF-06",
    private schema: JsonSchema,
    private storage: IntentStorage,
    private execute = executeAction,
    private read: (path: string) => Promise<RecordData> = api,
    recoverySchemas: Partial<Record<"WF-05" | "WF-06", JsonSchema>> = {},
  ) {
    this.code = code;
    // Only an exact status correction with its original branch may move into this UI.
    const sharedEdit = readIntent(storage, {
      userId: context.userId,
      networkId: context.networkId,
      code: "WF-05",
    });
    const editSchema = code === "WF-05" ? schema : recoverySchemas["WF-05"];
    if (
      sharedEdit?.state === "unknown" &&
      (!editSchema ||
        (sharedEdit as Intent & { branchId?: string }).branchId !==
          context.branchId ||
        !validStatusRequest(sharedEdit.request, context, "WF-05", editSchema))
    )
      throw new Error(
        "Повторите незавершённое изменение в исходной форме записи.",
      );
    let stored = readIntent(storage, statusScope(context, code));
    const legacyEdit =
      code === "WF-06"
        ? readIntent(storage, statusScope(context, "WF-05"))
        : null;
    if (sharedEdit?.state === "unknown") {
      if (stored?.state === "unknown" || legacyEdit?.state === "unknown")
        throw new Error(
          "Повторите незавершённую операцию в исходной записи и форме.",
        );
      this.code = "WF-05";
      this.schema = editSchema!;
      stored = sharedEdit;
    }
    if (legacyEdit?.state === "unknown") {
      if (
        stored?.state === "unknown" ||
        !recoverySchemas["WF-05"] ||
        !validStatusRequest(
          legacyEdit.request,
          context,
          "WF-05",
          recoverySchemas["WF-05"],
        )
      )
        throw new Error(
          "Повторите незавершённую операцию в исходной записи и форме.",
        );
      this.code = "WF-05";
      this.schema = recoverySchemas["WF-05"];
      stored = legacyEdit;
    }
    if (
      stored?.state === "unknown" &&
      (!validStatusRequest(stored.request, context, this.code, this.schema) ||
        (this.code === "WF-06" &&
          (stored as Intent & { branchId?: string }).branchId !==
            context.branchId))
    )
      throw new Error(
        "Повторите незавершённую операцию в исходной записи и форме.",
      );
    this.intent =
      stored &&
      validStatusRequest(stored.request, context, this.code, this.schema)
        ? stored
        : null;
  }
  stop() {
    this.active = false;
  }
  async submit(
    request: Record<string, unknown>,
  ): Promise<
    | { record: RecordData }
    | { error: string; conflict: boolean }
    | { ignored: true }
  > {
    if (!this.active || this.pending) return { ignored: true };
    if (!validStatusRequest(request, this.context, this.code, this.schema))
      return {
        error: "Параметры статуса не соответствуют открытой записи",
        conflict: false,
      };
    this.pending = true;
    const wasUnknown = this.intent?.state === "unknown";
    let received = false;
    try {
      this.intent = {
        ...prepareIntent(
          statusScope(this.context, this.code),
          request,
          this.intent,
        ),
        branchId: this.context.branchId,
      } as Intent & { branchId: string };
      persistIntent(this.storage, this.intent);
      const operation = this.intent;
      const outcome: ActionOutcome = await this.execute(
        this.code,
        operation.request,
        operation.key,
        operation.userId,
      );
      if (!this.active) return { ignored: true };
      const matches = (value: unknown, exact: boolean): value is RecordData => {
        const row = value as RecordData | undefined;
        return Boolean(
          row &&
          row.module === "visits" &&
          row.recordID === this.context.record.recordID &&
          row.network_id === this.context.networkId &&
          row.branch_id === this.context.branchId &&
          row.state_id === targetState(operation.request, this.code) &&
          Number.isSafeInteger(row.revision) &&
          (exact
            ? row.revision === Number(operation.request.expectedRevision) + 1
            : row.revision >= Number(operation.request.expectedRevision) + 1),
        );
      };
      if (
        !outcome.ok ||
        outcome.error ||
        outcome.workflow !== this.code ||
        !matches(outcome.result?.visit, true)
      )
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил статус. Повторите исходный запрос.",
        );
      received = true;
      const fresh = await this.read(
        `/v1/records/visits/${this.context.record.recordID}?networkId=${this.context.networkId}`,
      );
      if (!this.active) return { ignored: true };
      if (!matches(fresh, false))
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Не удалось подтвердить актуальный статус. Повторите исходный запрос.",
        );
      if (!settleIntent(this.storage, operation, "clear", this.active))
        return { ignored: true };
      this.intent = null;
      return { record: fresh };
    } catch (failure) {
      if (!this.active) return { ignored: true };
      const unknown = retainsUnresolvedIntent(failure, wasUnknown, received);
      if (this.intent && !unknown) {
        try {
          if (!settleIntent(this.storage, this.intent, "rejected", this.active))
            return { ignored: true };
          this.intent = { ...this.intent, state: "rejected" };
        } catch (storageFailure) {
          return {
            error:
              storageFailure instanceof Error
                ? storageFailure.message
                : "Не удалось сохранить операцию",
            conflict: false,
          };
        }
      }
      return {
        error:
          failure instanceof Error
            ? failure.message
            : "Не удалось изменить статус",
        conflict:
          !unknown &&
          failure instanceof ApiError &&
          ["REVISION_CONFLICT", "REVISION_REQUIRED"].includes(failure.code),
      };
    } finally {
      this.pending = false;
    }
  }
}
