import { ApiError, executeAction } from "@/lib/api";
import type { ActionOutcome, RecordData } from "@/lib/types";
import {
  clearIntent,
  persistIntent,
  prepareIntent,
  readIntent,
  unknownOutcome,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentScope,
  type IntentStorage,
} from "@/features/commands/intent";
import { confirmedInterval } from "./model";

type Result =
  | { record: RecordData }
  | { error: string; conflict: boolean }
  | { ignored: true };

/** One mounted user/network/branch/entity session. Disposed work retains its receipt key. */
export class IntervalSession {
  intent: Intent | null;
  pending = false;
  private active = true;
  constructor(
    private scope: IntentScope,
    private storage: IntentStorage,
    private validate: (request: Record<string, unknown>) => boolean,
    private execute: (
      code: string,
      request: Record<string, unknown>,
      key: string,
      expectedActorId?: string,
    ) => Promise<ActionOutcome> = executeAction,
  ) {
    this.intent = readIntent(storage, scope, validate);
  }
  stop() {
    this.active = false;
  }
  async submit(request: Record<string, unknown>): Promise<Result> {
    if (!this.active || this.pending) return { ignored: true };
    if (!this.validate(request))
      return {
        error: "Параметры запроса не соответствуют открытому интервалу",
        conflict: false,
      };
    this.pending = true;
    const retryingUnknown = this.intent?.state === "unknown";
    try {
      this.intent = prepareIntent(this.scope, request, this.intent);
      persistIntent(this.storage, this.intent);
      const operation = this.intent;
      const result = await this.execute(
        "WF-04",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (!this.active) return { ignored: true };
      const record = confirmedInterval(result, operation.request);
      if (!record)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил результат. Повторите сохранённый запрос.",
        );
      if (!settleIntent(this.storage, operation, "clear", this.active))
        return { ignored: true };
      this.intent = null;
      return { record };
    } catch (failure) {
      if (!this.active) return { ignored: true };
      const unknown = retainsUnresolvedIntent(failure, retryingUnknown);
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
            : "Не удалось сохранить интервал",
        conflict:
          failure instanceof ApiError &&
          ["REVISION_CONFLICT", "REVISION_REQUIRED"].includes(failure.code),
      };
    } finally {
      this.pending = false;
    }
  }
}
