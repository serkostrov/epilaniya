import type { Draft } from "./schema-model";

export type IntentScope = { userId: string; networkId: string; code: string };
export type Intent = IntentScope & {
  version: 1;
  key: string;
  request: Draft;
  state: "unknown" | "rejected";
  createdAt: string;
  presentation?: "schedule-break-removal";
};
export type IntentStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export const intentStorageKey = (scope: IntentScope) =>
  `epilaniya:intent:v1:${scope.userId}:${scope.networkId}:${scope.code}`;
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, v]) => `${JSON.stringify(key)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
export function readIntent(
  storage: IntentStorage,
  scope: IntentScope,
  validateRequest?: (request: Draft) => boolean,
): Intent | null {
  const raw = storage.getItem(intentStorageKey(scope));
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Intent;
    if (
      value.version !== 1 ||
      value.userId !== scope.userId ||
      value.networkId !== scope.networkId ||
      value.code !== scope.code ||
      typeof value.key !== "string" ||
      value.key.length < 8 ||
      !["unknown", "rejected"].includes(value.state) ||
      !value.request ||
      typeof value.request !== "object" ||
      Array.isArray(value.request) ||
      value.request.networkId !== scope.networkId ||
      (validateRequest && !validateRequest(value.request)) ||
      !Number.isFinite(Date.parse(value.createdAt))
    )
      throw new Error();
    return value;
  } catch {
    throw new Error(
      "Не удалось прочитать сохранённую операцию. Проверьте результат в журнале перед созданием нового действия.",
    );
  }
}
export function prepareIntent(
  scope: IntentScope,
  request: Draft,
  previous: Intent | null,
  key = crypto.randomUUID(),
): Intent {
  if (previous?.state === "unknown") {
    if (canonical(previous.request) !== canonical(request))
      throw new Error(
        "Итог предыдущего запроса неизвестен. Сначала повторите его без изменений.",
      );
    return previous;
  }
  return {
    ...scope,
    version: 1,
    key,
    request: JSON.parse(canonical(request)),
    state: "unknown",
    createdAt: new Date().toISOString(),
  };
}
export function persistIntent(storage: IntentStorage, intent: Intent) {
  const stored = readIntent(storage, intent);
  if (
    stored?.state === "unknown" &&
    (stored.key !== intent.key ||
      canonical(stored.request) !== canonical(intent.request))
  )
    throw new Error(
      "Сохранена другая незавершённая операция. Откройте исходный контекст для повтора.",
    );
  try {
    storage.setItem(intentStorageKey(intent), JSON.stringify(intent));
  } catch {
    throw new Error(
      "Браузер не смог сохранить операцию для безопасного повтора. Освободите локальное хранилище и повторите.",
    );
  }
}
export function clearIntent(storage: IntentStorage, scope: IntentScope) {
  storage.removeItem(intentStorageKey(scope));
}
export function unknownOutcome(error: unknown) {
  const value = error as { status?: number; code?: string };
  return (
    value.status === undefined ||
    value.status === 0 ||
    value.status >= 500 ||
    value.status === 408 ||
    [
      "WORKFLOW_EXECUTION_FAILED",
      "WORKFLOW_RESULT_MISSING",
      "WORKFLOW_RESULT_INVALID",
      "INVALID_RESPONSE",
    ].includes(value.code ?? "")
  );
}

/** Authentication/envelope failures can precede an existing command receipt. */
export function retainsUnresolvedIntent(
  error: unknown,
  wasUnknown: boolean,
  received = false,
): boolean {
  if (received || unknownOutcome(error)) return true;
  const value = error as { code?: string; operationId?: string };
  if (
    ["CONCURRENT_UPDATE", "ACTOR_CHANGED", "IDEMPOTENCY_CONFLICT"].includes(
      value.code ?? "",
    )
  )
    return true;
  return (
    wasUnknown &&
    !(
      typeof value.operationId === "string" &&
      /^[1-9][0-9]*$/.test(value.operationId)
    )
  );
}

/** A late result may settle only the exact operation still stored in its original scope. */
export function settleIntent(
  storage: IntentStorage,
  operation: Intent,
  state: "clear" | "rejected",
  isCurrent: boolean,
): boolean {
  if (!isCurrent) return false;
  const stored = readIntent(storage, operation);
  if (
    !stored ||
    stored.key !== operation.key ||
    canonical(stored.request) !== canonical(operation.request)
  )
    return false;
  if (state === "clear") clearIntent(storage, operation);
  else persistIntent(storage, { ...operation, state: "rejected" });
  return true;
}
