import { ApiError, api, executeAction } from "@/lib/api";
import type { ActionOutcome, RecordData, RecordPage } from "@/lib/types";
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
  clientProfileIntentScope,
  confirmedClientProfileResult,
  validClientProfileRecord,
  validClientProfileRequest,
  type ClientProfileContext,
} from "./client-profile-model";

type Result =
  | { client: RecordData }
  | { error: string; conflict: boolean; field?: "phone" }
  | { ignored: true };
type Executor = (
  code: string,
  request: Record<string, unknown>,
  key: string,
  actorId?: string,
) => Promise<ActionOutcome>;
type Reader = (context: ClientProfileContext) => Promise<RecordData>;
type ContactReader = (context: ClientProfileContext) => Promise<RecordData[]>;

async function readProfilePhones(context: ClientProfileContext) {
  const query = new URLSearchParams({ networkId: context.networkId, "filter.client_id": context.clientId, "filter.kind": "phone", "filter.active": "true", limit: "2" });
  return (await api<RecordPage>(`/v1/records/client_contacts?${query}`)).records;
}

export async function readClientProfile(context: ClientProfileContext) {
  const client = await api<RecordData>(
    `/v1/records/clients/${encodeURIComponent(context.clientId)}?${new URLSearchParams({ networkId: context.networkId })}`,
  );
  if (!validClientProfileRecord(client, context))
    throw new ApiError(
      502,
      "INVALID_RESPONSE",
      "Ответ не соответствует открытой карточке клиента. Повторите загрузку.",
    );
  return client;
}

/** An editing session owns a fixed actor, branch, client, and operation body. */
export class ClientProfileSession {
  intent: Intent | null;
  pending = false;
  private active = true;
  constructor(
    private context: ClientProfileContext,
    private storage: IntentStorage,
    private execute: Executor = executeAction,
    private read: Reader = readClientProfile,
    private readPhones: ContactReader = readProfilePhones,
  ) {
    this.intent = readIntent(
      storage,
      clientProfileIntentScope(context),
      (request) => validClientProfileRequest(request, context),
    );
  }
  stop() {
    this.active = false;
  }

  async reload(): Promise<RecordData | null> {
    if (!this.active || this.pending || this.intent?.state === "unknown")
      return null;
    const fresh = await this.read(this.context);
    if (!this.active) return null;
    if (!validClientProfileRecord(fresh, this.context))
      throw new ApiError(
        502,
        "INVALID_RESPONSE",
        "Не удалось подтвердить карточку клиента. Повторите загрузку.",
      );
    if (
      this.intent &&
      !settleIntent(this.storage, this.intent, "clear", this.active)
    )
      return null;
    this.intent = null;
    return fresh;
  }

  async submit(request: Record<string, unknown>): Promise<Result> {
    if (!this.active || this.pending) return { ignored: true };
    if (!validClientProfileRequest(request, this.context))
      return {
        error: "Запрос не соответствует открытой карточке клиента.",
        conflict: false,
      };
    const retryingUnknown = this.intent?.state === "unknown";
    try {
      const operation = prepareIntent(
        clientProfileIntentScope(this.context),
        request,
        this.intent,
      );
      persistIntent(this.storage, operation);
      this.intent = operation;
    } catch (failure) {
      return {
        error:
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить операцию.",
        conflict: this.intent?.state === "rejected",
      };
    }
    const operation = this.intent;
    this.pending = true;
    let received = false;
    try {
      const outcome = await this.execute(
        "WF-01",
        operation.request,
        operation.key,
        operation.userId,
      );
      if (!this.active) return { ignored: true };
      const saved = confirmedClientProfileResult(
        outcome,
        operation.request,
        this.context,
      );
      if (!saved)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил данные клиента. Повторите сохранённый запрос.",
        );
      received = true;
      const fresh = await this.read(this.context);
      if (!this.active) return { ignored: true };
      if (
        !validClientProfileRecord(fresh, this.context) ||
        fresh.revision < saved.revision
      )
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Не удалось подтвердить актуальные данные клиента. Повторите сохранённый запрос.",
        );
      if (
        fresh.revision === saved.revision &&
        !confirmedClientProfileResult(
          { ok: true, result: { client: fresh } },
          operation.request,
          this.context,
        )
      )
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Данные клиента не подтвердились после сохранения. Повторите сохранённый запрос.",
        );
      if (operation.request.phoneChange !== undefined) {
        const phones = await this.readPhones(this.context);
        if (!this.active) return { ignored: true };
        const expected = (operation.request.phoneChange as { value: string }).value;
        if (phones.length !== 1 || phones[0].module !== "client_contacts" || phones[0].network_id !== this.context.networkId || phones[0].client_id !== this.context.clientId || phones[0].kind !== "phone" || !(phones[0].active === true || phones[0].active === "true") || (fresh.revision === saved.revision && phones[0].raw_value !== expected))
          throw new ApiError(502, "INVALID_RESPONSE", "Не удалось подтвердить сохранённый телефон. Повторите сохранённый запрос.");
      }
      if (!settleIntent(this.storage, operation, "clear", this.active))
        return { ignored: true };
      this.intent = null;
      return { client: fresh };
    } catch (failure) {
      if (!this.active) return { ignored: true };
      if (!retainsUnresolvedIntent(failure, retryingUnknown, received)) {
        try {
          if (!settleIntent(this.storage, operation, "rejected", this.active))
            return { ignored: true };
          this.intent = { ...operation, state: "rejected" };
        } catch {
          return {
            error:
              "Не удалось сохранить результат операции. Проверьте карточку перед повтором.",
            conflict: true,
          };
        }
      }
      const phoneValidation = operation.request.phoneChange !== undefined && failure instanceof ApiError && ["INVALID_PHONE", "DUPLICATE_CONTACT"].includes(failure.code);
      return {
        error:
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить клиента.",
        conflict: this.intent?.state === "rejected" && !phoneValidation,
        ...(phoneValidation ? { field: "phone" as const } : {}),
      };
    } finally {
      this.pending = false;
    }
  }
}
