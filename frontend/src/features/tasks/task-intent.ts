import type { Draft } from "../commands/schema-model";
import {
  readIntent,
  type IntentScope,
  type IntentStorage,
} from "../commands/intent";

const taskRequestKeys = new Set([
  "networkId",
  "mode",
  "taskId",
  "expectedRevision",
  "leadId",
  "clientId",
  "branchId",
  "title",
  "dueAt",
  "assignedTo",
  "done",
]);

const id = (value: unknown) =>
  typeof value === "string" && /^\d+$/.test(value) && value !== "0";

const optionalId = (value: unknown) => value === undefined || id(value);

const optionalNullableId = (value: unknown) =>
  value === undefined || value === null || id(value);

const optionalDate = (value: unknown) =>
  value === null ||
  (typeof value === "string" && !Number.isNaN(Date.parse(value)));

export type TaskIntentContext = {
  networkId: string;
  taskId?: string;
  taskHasLead?: boolean;
  leadId?: string;
  clientId?: string;
};

/**
 * Validate a persisted WF-13 wire body without changing it. The relation and
 * task ID are part of the current Sheet scope, so an old intent cannot be
 * replayed from another task or lead context.
 */
export function validTaskIntent(
  request: Draft,
  context: TaskIntentContext,
): boolean {
  if (
    request.networkId !== context.networkId ||
    request.mode !== "task_save" ||
    Object.keys(request).some((key) => !taskRequestKeys.has(key)) ||
    typeof request.title !== "string" ||
    !request.title.trim() ||
    request.dueAt === undefined ||
    !optionalDate(request.dueAt) ||
    request.assignedTo === undefined ||
    !optionalNullableId(request.assignedTo) ||
    !optionalId(request.leadId) ||
    !optionalId(request.clientId) ||
    !optionalId(request.branchId)
  )
    return false;

  if (context.taskId) {
    return (
      request.taskId === context.taskId &&
      Number.isSafeInteger(request.expectedRevision) &&
      Number(request.expectedRevision) > 0 &&
      request.done !== undefined &&
      typeof request.done === "boolean" &&
      request.leadId === undefined &&
      request.clientId === undefined &&
      (!context.taskHasLead || request.branchId === undefined)
    );
  }

  if (
    request.taskId !== undefined ||
    request.expectedRevision !== undefined ||
    request.done !== undefined
  )
    return false;
  if (context.leadId)
    return (
      request.leadId === context.leadId &&
      request.clientId === undefined &&
      request.branchId === undefined
    );
  if (context.clientId)
    return (
      request.clientId === context.clientId && request.leadId === undefined
    );
  if (request.leadId)
    return request.clientId === undefined && request.branchId === undefined;
  return Boolean(request.clientId);
}

/** Edits follow the record across filters. New drafts stay on the originating page. */
export function taskIntentCode(
  taskKey: string,
  editing: boolean,
  pageBranchId?: string,
) {
  return `WF-13:task:${taskKey}:branch:${editing ? "all" : pageBranchId || "all"}`;
}

export function readTaskIntent(
  storage: IntentStorage,
  scope: IntentScope,
  context: TaskIntentContext,
  legacyScope?: IntentScope,
) {
  const validate = (request: Draft) => validTaskIntent(request, context);
  return (
    readIntent(storage, scope, validate) ??
    (legacyScope ? readIntent(storage, legacyScope, validate) : null)
  );
}
