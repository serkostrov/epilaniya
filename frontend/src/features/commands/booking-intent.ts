import type { JsonSchema } from "@/lib/types";
import { canonical, type Intent, type IntentScope } from "./intent";
import { validStoredRequest, type Draft } from "./schema-model";

type RestoreContext = IntentScope & {
  branchId: string;
  allowedBranchIds: string[];
  actions: string[];
  initial: Draft;
};
const sourceRule = {
  if: { not: { required: ["leadId"] } },
  then: { required: ["sourceId"] },
};
const bookingFields = [
  "branchId",
  "clientId",
  "leadId",
  "employeeId",
  "resourceId",
  "startsAt",
  "startsAtList",
  "mode",
] as const;
const fixedEntityFields: Record<string, readonly string[]> = {
  "WF-01": ["clientId"],
  "WF-05": ["visitId", "mode"],
  "WF-06": ["visitId", "stateId", "actionCode"],
  "WF-08": ["clientId", "branchId", "visitId"],
  "WF-09": ["clientId", "branchId", "visitId", "saleId"],
  "WF-11": ["saleId", "branchId"],
  "WF-10": ["productId"],
  "WF-29": ["employeeId", "mode"],
};
const isBooking = (intent: Intent) =>
  intent.code === "WF-07" ||
  (intent.code === "WF-04" && intent.request.mode === undefined);
function sameScope(intent: Intent, context: RestoreContext) {
  return (
    intent.userId === context.userId &&
    intent.networkId === context.networkId &&
    intent.code === context.code &&
    intent.request.networkId === context.networkId
  );
}
function matchesBookingContext(intent: Intent, context: RestoreContext) {
  const request = intent.request;
  return (
    context.actions.includes(context.code) &&
    typeof request.branchId === "string" &&
    context.allowedBranchIds.includes(request.branchId) &&
    (!context.branchId || request.branchId === context.branchId) &&
    bookingFields.every(
      (field) =>
        context.initial[field] === undefined ||
        canonical(request[field]) === canonical(context.initial[field]),
    )
  );
}
function matchesFixedEntityContext(intent: Intent, context: RestoreContext) {
  if (
    context.code === "WF-04" &&
    canonical(intent.request.mode) !== canonical(context.initial.mode)
  )
    return false;
  if (
    context.code === "WF-01" &&
    Object.hasOwn(intent.request, "clientId") !==
      Object.hasOwn(context.initial, "clientId")
  )
    return false;
  if (
    context.code === "WF-08" &&
    context.branchId &&
    intent.request.branchId !== context.branchId
  )
    return false;
  const fields = fixedEntityFields[context.code];
  if (!fields || !fields.some((field) => context.initial[field] !== undefined))
    return true;
  if (!context.actions.includes(context.code)) return false;
  if (
    !fields.every(
      (field) =>
        context.initial[field] === undefined ||
        (context.code === "WF-29" && field === "mode" &&
          context.initial.mode === "staff" && intent.request.mode === undefined) ||
        canonical(intent.request[field]) === canonical(context.initial[field]),
    )
  )
    return false;
  const patch = context.initial.patch;
  if (
    context.code === "WF-05" &&
    context.initial.mode === "edit" &&
    patch &&
    typeof patch === "object" &&
    !Array.isArray(patch) &&
    Object.keys(patch).length === 1 &&
    Object.hasOwn(patch, "stateId") &&
    canonical(intent.request.patch) !== canonical(patch)
  )
    return false;
  if (context.code === "WF-29") {
    for (const field of ["employee", "branches"])
      if (
        Object.hasOwn(context.initial, field) !==
        Object.hasOwn(intent.request, field)
      )
        return false;
  }
  return true;
}

function matchesCommandContext(intent: Intent, context: RestoreContext) {
  return (
    (!isBooking(intent) || matchesBookingContext(intent, context)) &&
    matchesFixedEntityContext(intent, context)
  );
}

/** A terminal rejection may yield to a fresh selection; unknown requests never do. */
export function restoreCommandIntent(
  schema: JsonSchema,
  intent: Intent | null,
  context: RestoreContext,
): Intent | null {
  if (!intent) return null;
  if (
    intent.state === "rejected" &&
    sameScope(intent, context) &&
    context.actions.includes(context.code)
  )
    return null;
  if (!restorableCommandIntent(schema, intent, context))
    throw new Error(
      "Не удалось прочитать сохранённую операцию. Проверьте результат в журнале перед созданием нового действия.",
    );
  return intent;
}

/** Only an already submitted old request may retry without the newly required source. */
export function restorableCommandIntent(
  schema: JsonSchema,
  intent: Intent,
  context: RestoreContext,
): boolean {
  if (!sameScope(intent, context)) return false;
  if (!matchesCommandContext(intent, context)) return false;
  if (validStoredRequest(schema, intent.request)) return true;
  const request = intent.request;
  if (
    intent.state !== "unknown" ||
    !["WF-04", "WF-07"].includes(context.code) ||
    Object.hasOwn(request, "sourceId") ||
    !context.actions.includes(context.code)
  )
    return false;
  if (context.branchId && request.branchId !== context.branchId) return false;
  const branchId = context.initial.branchId ?? context.branchId;
  if (
    typeof branchId !== "string" ||
    !branchId ||
    request.branchId !== branchId ||
    !context.allowedBranchIds.includes(branchId)
  )
    return false;
  for (const field of [
    "clientId",
    "leadId",
    "employeeId",
    "startsAt",
    "startsAtList",
  ])
    if (
      context.initial[field] !== undefined &&
      canonical(request[field]) !== canonical(context.initial[field])
    )
      return false;
  const compatible = structuredClone(schema);
  const target =
    context.code === "WF-04"
      ? (compatible.oneOf as JsonSchema[] | undefined)?.find(
          (branch) =>
            canonical(branch.not) === canonical({ required: ["mode"] }) &&
            branch.required?.includes("items"),
        )
      : compatible;
  if (!target || !Array.isArray(target.allOf)) return false;
  const original = target.allOf as JsonSchema[];
  const remaining = original.filter(
    (rule) => canonical(rule) !== canonical(sourceRule),
  );
  if (original.length - remaining.length !== 1) return false;
  if (remaining.length) target.allOf = remaining;
  else delete target.allOf;
  return validStoredRequest(compatible, request);
}

/** Compact status uses the canonical edit schema without a hidden generic patch field. */
export function buildVisitStatusCorrection(
  schema: JsonSchema,
  draft: Draft,
  initial: Draft,
  networkId: string,
) {
  const request: Draft = {
    networkId,
    mode: "edit",
    visitId: initial.visitId,
    expectedRevision: Number(draft.expectedRevision),
    reason: typeof draft.reason === "string" ? draft.reason.trim() : "",
    patch: initial.patch,
  };
  const errors: Record<string, string> = {};
  if (
    !Number.isSafeInteger(request.expectedRevision) ||
    Number(request.expectedRevision) < 1
  )
    errors.expectedRevision = "Обновите запись перед сменой статуса";
  if (!request.reason) errors.reason = "Укажите причину изменения";
  if (!Object.keys(errors).length && !validStoredRequest(schema, request))
    errors.reason = "Проверьте причину и выбранный статус";
  return { request, errors };
}
