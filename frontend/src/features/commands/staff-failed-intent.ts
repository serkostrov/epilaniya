import {
  intentStorageKey,
  readIntent,
  type Intent,
  type IntentScope,
  type IntentStorage,
} from "./intent";
import type { Draft } from "./schema-model";

export type StaffRecoveryContext = IntentScope & {
  branchId: string;
  employeeId: string;
  mode: unknown;
  hasEmployee: boolean;
  hasBranches: boolean;
  actorId: string;
  actorNetworkId: string;
  contextKey?: string;
};
export type StaffRecoveryCurrent = {
  context: StaffRecoveryContext;
  intent: Intent | null;
};
type StatusEnvelope = {
  expectedActorId: string;
  operationKey: string;
  request: Draft;
};
type RecoveryResult = "recovered" | "held" | "cancelled";

/** Match domain math.stable + store.digest; do not change the legacy intent canonical. */
export function commandStatusJSON(value: unknown): string {
  function stable(item: unknown): unknown {
    if (Array.isArray(item)) return item.map(stable);
    if (item && typeof item === "object")
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, stable((item as Draft)[key])]),
      );
    return typeof item === "bigint" ? item.toString() : item;
  }
  return JSON.stringify(stable(value));
}
export async function staffRequestHash(request: Draft): Promise<string> {
  const bytes = new TextEncoder().encode(
    commandStatusJSON({ code: "WF-29", request }),
  );
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Remount for another employee or form shape without resetting on revision refresh. */
export function staffFormIdentity(code: string, initial: Draft) {
  return code === "WF-29"
    ? [
        initial.employeeId,
        initial.mode,
        Object.hasOwn(initial, "employee"),
        Object.hasOwn(initial, "branches"),
      ]
    : undefined;
}
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d*$/.test(value);
export function recoverableStaffIntent(
  intent: Intent | null,
  context: StaffRecoveryContext,
): intent is Intent {
  return Boolean(
    intent &&
    intent.state === "unknown" &&
    intent.code === "WF-29" &&
    context.code === intent.code &&
    intent.userId === context.userId &&
    intent.networkId === context.networkId &&
    intent.request.networkId === context.networkId &&
    context.actorId === context.userId &&
    context.actorNetworkId === context.networkId &&
    id(intent.request.employeeId) &&
    intent.request.employeeId === context.employeeId &&
    (!Object.hasOwn(intent.request, "branchId") ||
      intent.request.branchId === context.branchId) &&
    Number.isSafeInteger(intent.request.expectedRevision) &&
    Number(intent.request.expectedRevision) > 0 &&
    [undefined, "staff"].includes(intent.request.mode as undefined | string) &&
    [undefined, "staff"].includes(context.mode as undefined | string) &&
    Object.hasOwn(intent.request, "employee") === context.hasEmployee &&
    Object.hasOwn(intent.request, "branches") === context.hasBranches &&
    (intent as Intent & { contextKey?: string }).contextKey ===
      context.contextKey,
  );
}

export function staffStatusDecision(
  value: unknown,
  intent: Intent,
  requestHash: string,
): "recover" | "poll" | "hold" {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return "hold";
  const status = value as Record<string, unknown>;
  if (
    status.command !== "WF-29" ||
    status.actorId !== intent.userId ||
    status.networkId !== intent.networkId ||
    status.operationKey !== intent.key ||
    status.requestHash !== requestHash
  )
    return "hold";
  if (
    status.state === "failed" &&
    status.errorCode === "INTERNAL_ERROR" &&
    status.allowNewAttempt === true &&
    id(status.operationId)
  )
    return "recover";
  return status.state === "pending" && status.allowNewAttempt === false
    ? "poll"
    : "hold";
}

function waitForRetry(delay: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** Read status only. A confirmed rollback clears one exact slot, never sends a command. */
export function createStaffFailedIntentRecovery(options: {
  intent: Intent;
  context: StaffRecoveryContext;
  storage: IntentStorage;
  current: () => StaffRecoveryCurrent | null;
  readStatus: (
    envelope: StatusEnvelope,
    signal: AbortSignal,
  ) => Promise<unknown>;
  onRecovered: () => void;
  hash?: (request: Draft) => Promise<string>;
  wait?: (delay: number, signal: AbortSignal) => Promise<void>;
}) {
  const { storage } = options;
  if (!recoverableStaffIntent(options.intent, options.context)) return null;
  let raw: string | null;
  let operation: Intent;
  try {
    raw = storage.getItem(intentStorageKey(options.intent));
    const stored = readIntent(storage, options.intent);
    if (
      !raw ||
      !stored ||
      commandStatusJSON(stored) !== commandStatusJSON(options.intent)
    )
      return null;
    operation = JSON.parse(raw) as Intent;
  } catch {
    return null;
  }
  const context = commandStatusJSON(options.context);
  const snapshot = commandStatusJSON(operation);
  const controller = new AbortController();
  let running: Promise<RecoveryResult> | undefined;
  const current = () => {
    if (controller.signal.aborted) return false;
    const live = options.current();
    try {
      return Boolean(
        live &&
        commandStatusJSON(live.context) === context &&
        commandStatusJSON(live.intent) === snapshot &&
        recoverableStaffIntent(live.intent, live.context) &&
        storage.getItem(intentStorageKey(operation)) === raw,
      );
    } catch {
      return false;
    }
  };
  async function check(): Promise<RecoveryResult> {
    if (!current()) return "held";
    let hash: string;
    try {
      hash = await (options.hash ?? staffRequestHash)(operation.request);
    } catch {
      return "held";
    }
    if (!/^[a-f0-9]{64}$/.test(hash) || !current()) return "held";
    const delays = [2_000, 5_000, 10_000];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      if (!current()) return controller.signal.aborted ? "cancelled" : "held";
      const requestController = new AbortController();
      const abort = () => requestController.abort();
      controller.signal.addEventListener("abort", abort, { once: true });
      const timeout = setTimeout(abort, 8_000);
      let decision: "recover" | "poll" | "hold";
      try {
        const response = await options.readStatus(
          {
            expectedActorId: operation.userId,
            operationKey: operation.key,
            request: JSON.parse(JSON.stringify(operation.request)) as Draft,
          },
          requestController.signal,
        );
        decision = staffStatusDecision(response, operation, hash);
      } catch (error) {
        const status = (error as { status?: number } | null)?.status;
        decision =
          status === undefined || status === 0 || status >= 500
            ? "poll"
            : "hold";
      } finally {
        clearTimeout(timeout);
        controller.signal.removeEventListener("abort", abort);
      }
      if (!current()) return controller.signal.aborted ? "cancelled" : "held";
      if (decision === "recover") {
        // No await between the live-context/raw-slot comparison and removeItem.
        try {
          storage.removeItem(intentStorageKey(operation));
          if (storage.getItem(intentStorageKey(operation)) !== null)
            return "held";
        } catch {
          return "held";
        }
        options.onRecovered();
        return "recovered";
      }
      if (decision !== "poll" || attempt === delays.length) return "held";
      await (options.wait ?? waitForRetry)(delays[attempt], controller.signal);
    }
    return "held";
  }
  return {
    run() {
      return (running ??= check());
    },
    cancel() {
      controller.abort();
    },
  };
}
