import { ApiError, executeAction } from "@/lib/api";
import type { ActionOutcome } from "@/lib/types";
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
  categoryScope,
  confirmedCategoryResult,
  loadCategorySnapshot,
  validCategoryRequest,
  type CategoryContext,
  type CategorySnapshot,
} from "./client-categories-model";

type Result =
  | { snapshot: CategorySnapshot }
  | { error: string; conflict: boolean }
  | { ignored: true };
export class CategorySession {
  intent: Intent | null;
  pending = false;
  private active = true;
  constructor(
    private context: CategoryContext,
    private storage: IntentStorage,
    private execute: (
      code: string,
      body: Record<string, unknown>,
      key: string,
      expectedActorId?: string,
    ) => Promise<ActionOutcome> = executeAction,
    private read: (
      context: CategoryContext,
    ) => Promise<CategorySnapshot> = loadCategorySnapshot,
  ) {
    this.intent = readIntent(storage, categoryScope(context), (request) =>
      validCategoryRequest(request, context),
    );
  }
  stop() {
    this.active = false;
  }
  resetRejected() {
    if (!this.active || this.pending || this.intent?.state !== "rejected")
      return;
    clearIntent(this.storage, categoryScope(this.context));
    this.intent = null;
  }
  async submit(request: Record<string, unknown>): Promise<Result> {
    if (!this.active || this.pending) return { ignored: true };
    if (!validCategoryRequest(request, this.context))
      return {
        error: "Запрос не соответствует открытой карточке клиента",
        conflict: false,
      };
    const retryingUnknown = this.intent?.state === "unknown";
    // Preparing a different body must never turn an unresolved operation into a rejection.
    try {
      this.intent = prepareIntent(
        categoryScope(this.context),
        request,
        this.intent,
      );
      persistIntent(this.storage, this.intent);
    } catch (failure) {
      return {
        error:
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить операцию",
        conflict: false,
      };
    }
    this.pending = true;
    let received = false;
    try {
      const operation = this.intent;
      const outcome = await this.execute(
        "WF-01",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (!this.active) return { ignored: true };
      const saved = confirmedCategoryResult(outcome, operation.request);
      if (!saved)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил изменение категории. Повторите сохранённый запрос.",
        );
      received = true;
      const snapshot = await this.read(this.context);
      if (!this.active) return { ignored: true };
      const link = snapshot.links.find(
        (row) => row.recordID === saved.link.recordID,
      );
      if (
        snapshot.client.recordID !== this.context.clientId ||
        snapshot.client.network_id !== this.context.networkId ||
        snapshot.client.revision < saved.client.revision ||
        !link ||
        link.revision < saved.link.revision ||
        link.network_id !== this.context.networkId ||
        link.client_id !== this.context.clientId ||
        link.origin !== saved.link.origin ||
        Boolean(link.rule_id) ||
        link.category_id !== saved.link.category_id ||
        Boolean(link.revoked_at) !== Boolean(saved.link.revoked_at)
      )
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Не удалось подтвердить актуальные категории. Повторите сохранённый запрос.",
        );
      if (!settleIntent(this.storage, operation, "clear", this.active))
        return { ignored: true };
      this.intent = null;
      return { snapshot };
    } catch (failure) {
      if (!this.active) return { ignored: true };
      if (
        this.intent &&
        !retainsUnresolvedIntent(failure, retryingUnknown, received)
      ) {
        try {
          if (!settleIntent(this.storage, this.intent, "rejected", this.active))
            return { ignored: true };
          this.intent = { ...this.intent, state: "rejected" };
        } catch {
          return {
            error:
              "Не удалось сохранить результат операции. Обновите карточку.",
            conflict: true,
          };
        }
      }
      return {
        error:
          failure instanceof Error
            ? failure.message
            : "Не удалось изменить категорию",
        conflict: this.intent?.state === "rejected",
      };
    } finally {
      this.pending = false;
    }
  }
}
