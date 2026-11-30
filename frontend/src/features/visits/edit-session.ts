import { api, ApiError, executeAction } from "@/lib/api";
import type { ActionOutcome, JsonSchema, RecordData } from "@/lib/types";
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
import {
  confirmedVisitEdit,
  matchesVisitEdit,
  validVisitEditRequest,
  visitEditScope,
  type VisitEditContext,
} from "./edit-model";
import {
  loadEditVisitItems,
  matchesEditItemReadback,
} from "./edit-items-model";

type Result =
  | { record: RecordData }
  | { error: string; conflict: boolean }
  | { ignored: true };
export class VisitEditSession {
  intent: Intent | null;
  pending = false;
  private active = true;
  constructor(
    private context: VisitEditContext,
    private schema: JsonSchema,
    private storage: IntentStorage,
    private execute: (
      code: string,
      request: Record<string, unknown>,
      key: string,
      expectedActorId?: string,
    ) => Promise<ActionOutcome> = executeAction,
    private read: (path: string) => Promise<RecordData> = api,
    private readItems: (
      networkId: string,
      visitId: string,
    ) => Promise<RecordData[]> = loadEditVisitItems,
  ) {
    this.intent = readIntent(storage, visitEditScope(context), (request) =>
      validVisitEditRequest(request, context, schema),
    );
  }
  stop() {
    this.active = false;
  }
  async submit(request: Record<string, unknown>): Promise<Result> {
    if (!this.active || this.pending) return { ignored: true };
    if (!validVisitEditRequest(request, this.context, this.schema))
      return {
        error: "Параметры не соответствуют открытой записи",
        conflict: false,
      };
    this.pending = true;
    const retryingUnknown = this.intent?.state === "unknown";
    let received = false;
    try {
      this.intent = prepareIntent(
        visitEditScope(this.context),
        request,
        this.intent,
      );
      persistIntent(this.storage, this.intent);
      const operation = this.intent;
      const outcome = await this.execute(
        "WF-05",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (!this.active) return { ignored: true };
      const saved = confirmedVisitEdit(
        outcome,
        operation.request,
        this.context.branchId,
      );
      if (!saved)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил сохранение. Повторите сохранённый запрос.",
        );
      received = true;
      const receiptItems = outcome.result?.items as RecordData[] | undefined;
      const fresh = await this.read(
        `/v1/records/visits/${saved.recordID}?networkId=${this.context.networkId}`,
      );
      if (!this.active) return { ignored: true };
      if (
        !matchesVisitEdit(
          fresh,
          operation.request,
          this.context.branchId,
          false,
        )
      )
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Не удалось подтвердить актуальную запись. Повторите сохранённый запрос.",
        );
      if (Object.hasOwn(operation.request, "items")) {
        const items = await this.readItems(
          this.context.networkId,
          saved.recordID,
        );
        if (!this.active) return { ignored: true };
        if (
          !receiptItems ||
          !matchesEditItemReadback(items, receiptItems, operation.request)
        )
          throw new ApiError(
            502,
            "INVALID_RESPONSE",
            "Не удалось подтвердить сохранённый состав услуг. Повторите сохранённый запрос.",
          );
        const afterItems = await this.read(
          `/v1/records/visits/${saved.recordID}?networkId=${this.context.networkId}`,
        );
        if (!this.active) return { ignored: true };
        if (
          afterItems.revision !== fresh.revision ||
          !matchesVisitEdit(
            afterItems,
            operation.request,
            this.context.branchId,
            false,
          )
        )
          throw new ApiError(
            502,
            "INVALID_RESPONSE",
            "Запись изменилась во время проверки. Повторите сохранённый запрос.",
          );
      }
      if (!settleIntent(this.storage, operation, "clear", this.active))
        return { ignored: true };
      this.intent = null;
      return { record: fresh };
    } catch (failure) {
      if (!this.active) return { ignored: true };
      const unknown = retainsUnresolvedIntent(
        failure,
        retryingUnknown,
        received,
      );
      if (this.intent && !unknown) {
        try {
          if (!settleIntent(this.storage, this.intent, "rejected", this.active))
            return { ignored: true };
          this.intent = { ...this.intent, state: "rejected" };
        } catch (error) {
          return {
            error:
              error instanceof Error
                ? error.message
                : "Не удалось сохранить операцию",
            conflict: false,
          };
        }
      }
      return {
        error:
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить запись",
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
