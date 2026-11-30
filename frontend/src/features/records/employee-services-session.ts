import { ApiError } from "../../lib/api";
import type { ActionOutcome } from "../../lib/types";
import {
  canonical,
  prepareIntent,
  persistIntent,
  readIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentStorage,
} from "../commands/intent";
import {
  assignedEmployeeServiceIds,
  buildEmployeeServicesRequest,
  confirmedEmployeeServicesOutcome,
  employeeServicesIntentMatches,
  sameEmployeeServiceIds,
  validateEmployeeServicesSnapshot,
  type EmployeeServicesContext,
  type EmployeeServicesRequest,
  type EmployeeServicesSnapshot,
} from "./employee-services-model";

export const employeeServicesIntentScope = (
  context: EmployeeServicesContext,
) => ({
  userId: context.userId,
  networkId: context.networkId,
  code: "WF-29",
});

export const otherEmployeeServicesIntent =
  "Есть сохранённое действие в другом контексте. Подтвердите его результат в исходной карточке перед изменением услуг.";

/** Read WF-29 as a whole: another editor's rejected intent is also preserved. */
export function readEmployeeServicesIntent(
  storage: IntentStorage,
  context: EmployeeServicesContext,
) {
  const stored = readIntent(storage, employeeServicesIntentScope(context));
  if (stored && !employeeServicesIntentMatches(stored, context))
    throw new Error(otherEmployeeServicesIntent);
  return stored;
}

export type EmployeeServicesSaveResult =
  | { state: "stale" }
  | { state: "blocked"; error: string }
  | {
      state: "saved" | "changed";
      snapshot: EmployeeServicesSnapshot;
      operation: Intent;
    }
  | {
      state: "unknown" | "rejected";
      operation: Intent;
      error: string;
      versionConflict: boolean;
    };

/** The original intent survives until both the receipt and exact scoped readback are known. */
export async function saveEmployeeServices({
  context,
  snapshot,
  selectedIds,
  storage,
  isCurrent,
  execute,
  read,
  onOperation,
}: {
  context: EmployeeServicesContext;
  snapshot: EmployeeServicesSnapshot | null;
  selectedIds: ReadonlySet<string>;
  storage: IntentStorage;
  isCurrent: () => boolean;
  execute: (operation: Intent) => Promise<ActionOutcome>;
  read: (context: EmployeeServicesContext) => Promise<unknown>;
  onOperation?: (operation: Intent) => void;
}): Promise<EmployeeServicesSaveResult> {
  if (!isCurrent()) return { state: "stale" };
  let operation: Intent | null = null;
  let wasUnknown = false;
  let received = false;
  let persisted = false;
  try {
    const stored = readEmployeeServicesIntent(storage, context);
    if (stored?.state === "rejected")
      return {
        state: "blocked",
        error:
          "Отклоните завершённый запрос и обновите список перед новым сохранением.",
      };
    wasUnknown = stored?.state === "unknown";
    const request = wasUnknown
      ? stored!.request
      : snapshot
        ? buildEmployeeServicesRequest(context, snapshot, selectedIds)
        : (() => {
            throw new Error("Обновите список услуг перед сохранением.");
          })();
    operation = prepareIntent(
      employeeServicesIntentScope(context),
      request,
      stored,
    );
    persistIntent(storage, operation);
    persisted = true;
    if (!isCurrent()) return { state: "stale" };
    onOperation?.(operation);
    const outcome = await execute(operation);
    if (!isCurrent()) return { state: "stale" };
    if (
      !confirmedEmployeeServicesOutcome(
        outcome,
        operation.request as EmployeeServicesRequest,
      )
    )
      throw new ApiError(
        502,
        "INVALID_RESPONSE",
        "Результат сохранения не подтверждён. Повторите исходный запрос.",
      );
    received = true;
    const fresh = validateEmployeeServicesSnapshot(
      await read(context),
      context,
    );
    if (!isCurrent()) return { state: "stale" };
    if (!settleIntent(storage, operation, "clear", true))
      return { state: "blocked", error: otherEmployeeServicesIntent };
    return {
      state:
        sameEmployeeServiceIds(
          assignedEmployeeServiceIds(fresh),
          (operation.request as EmployeeServicesRequest).serviceIds,
        ) && fresh.version === outcome.result?.version
          ? "saved"
          : "changed",
      snapshot: fresh,
      operation,
    };
  } catch (failure) {
    if (!isCurrent()) return { state: "stale" };
    const error =
      failure instanceof Error
        ? failure.message
        : "Не удалось сохранить назначения услуг.";
    if (!operation || !persisted) return { state: "blocked", error };
    try {
      const stored = readIntent(storage, operation);
      if (
        !stored ||
        stored.key !== operation.key ||
        canonical(stored.request) !== canonical(operation.request)
      )
        return { state: "blocked", error: otherEmployeeServicesIntent };
    } catch (storageFailure) {
      return {
        state: "blocked",
        error: storageFailure instanceof Error ? storageFailure.message : error,
      };
    }
    const receipt = (failure as { operationId?: unknown })?.operationId;
    const unresolved =
      retainsUnresolvedIntent(failure, wasUnknown, received) ||
      typeof receipt !== "string" ||
      !/^[1-9]\d*$/.test(receipt);
    if (!unresolved) {
      try {
        if (!settleIntent(storage, operation, "rejected", true))
          return { state: "blocked", error: otherEmployeeServicesIntent };
        operation = { ...operation, state: "rejected" };
      } catch (storageFailure) {
        return {
          state: "unknown",
          operation,
          error:
            storageFailure instanceof Error ? storageFailure.message : error,
          versionConflict: false,
        };
      }
    }
    return {
      state: unresolved ? "unknown" : "rejected",
      operation,
      error: received
        ? "Сервер принял сохранение. Не удалось подтвердить текущие назначения; повторите исходный запрос."
        : error,
      versionConflict:
        !unresolved &&
        failure instanceof ApiError &&
        failure.code === "EMPLOYEE_SERVICES_CHANGED",
    };
  }
}

/** Only a known rejection belonging to this editor may be dismissed. */
export function dismissEmployeeServicesRejection(
  storage: IntentStorage,
  context: EmployeeServicesContext,
  operation: Intent,
  isCurrent: boolean,
) {
  return (
    operation.state === "rejected" &&
    employeeServicesIntentMatches(operation, context) &&
    settleIntent(storage, operation, "clear", isCurrent)
  );
}
