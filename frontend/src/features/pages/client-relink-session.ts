import { ApiError, executeAction } from "@/lib/api";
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
  confirmedRelink,
  relinkScope,
  validRelinkRequest,
  type RelinkContext,
} from "./client-relink-model";
export class ClientRelinkSession {
  intent: Intent | null;
  pending = false;
  private active = true;
  constructor(
    private context: RelinkContext,
    private storage: IntentStorage,
    private execute = executeAction,
  ) {
    this.intent = readIntent(storage, relinkScope(context), (request) =>
      validRelinkRequest(request, context),
    );
  }
  stop() {
    this.active = false;
  }
  async submit(request: Record<string, unknown>) {
    if (!this.active || this.pending) return { ignored: true } as const;
    if (!validRelinkRequest(request, this.context))
      return { error: "Запрос не соответствует открытой карточке." };
    const wasUnknown = this.intent?.state === "unknown";
    let operation: Intent;
    try {
      operation = prepareIntent(
        relinkScope(this.context),
        request,
        this.intent,
      );
      persistIntent(this.storage, operation);
      this.intent = operation;
    } catch (error) {
      return { error: (error as Error).message };
    }
    this.pending = true;
    try {
      const outcome = await this.execute(
        "WF-03",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (!this.active) return { ignored: true } as const;
      const linked = confirmedRelink(outcome, operation.request);
      if (!linked)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил связь. Повторите сохранённый запрос.",
        );
      if (!settleIntent(this.storage, operation, "clear", this.active))
        return { ignored: true } as const;
      this.intent = null;
      return { linked };
    } catch (error) {
      if (!this.active) return { ignored: true } as const;
      if (!retainsUnresolvedIntent(error, wasUnknown)) {
        try {
          if (!settleIntent(this.storage, operation, "rejected", this.active))
            return { ignored: true } as const;
          this.intent = { ...operation, state: "rejected" };
        } catch {
          return {
            error:
              "Не удалось подтвердить сохранённую операцию. Проверьте связь перед повтором.",
          };
        }
      }
      return {
        error:
          error instanceof Error
            ? error.message
            : "Не удалось связать клиента.",
      };
    } finally {
      this.pending = false;
    }
  }
}
