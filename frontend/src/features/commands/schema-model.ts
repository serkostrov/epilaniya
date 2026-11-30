import Ajv2020, {
  type ErrorObject,
  type ValidateFunction,
} from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { Temporal } from "@js-temporal/polyfill";
import { decimalToMinor, minorToDecimal } from "@/lib/format";
import type { JsonSchema } from "@/lib/types";
import { fieldLabel, hiddenField, isMoney, isPercent } from "./catalog";

export type Draft = Record<string, unknown>;
export type FieldErrors = Record<string, string>;
export function bookingDraftChange(
  code: string,
  previous: Draft,
  value: Draft,
): Draft {
  if (code === "WF-08" &&
    (previous.clientId !== value.clientId || previous.branchId !== value.branchId)) {
    const next = { ...value };
    delete next.bonus;
    return next;
  }
  if (!["WF-04", "WF-07"].includes(code)) return value;
  const next = { ...value };
  if (previous.branchId !== next.branchId || next.mode) delete next.retailItems;
  if (next.mode) delete next.initialStateId;
  if (
    next.clientId !== previous.clientId ||
    next.mode !== previous.mode
  )
    delete next.leadId;
  if (previous.leadId && next.leadId !== previous.leadId) delete next.sourceId;
  if (!next.leadId) delete next.leadId;
  if (code === "WF-04" && (next.leadId !== previous.leadId || next.clientId !== previous.clientId || next.branchId !== previous.branchId || next.mode !== previous.mode)) delete next.expectedLeadRevision;
  if (code === "WF-04" && Array.isArray(next.items)) {
    const previousItems = Array.isArray(previous.items) ? previous.items : [];
    const changedContext =
      next.clientId !== previous.clientId ||
      next.branchId !== previous.branchId ||
      next.startsAt !== previous.startsAt ||
      next.mode !== previous.mode;
    next.items = next.items.map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const prior = previousItems[index];
      const currentService = (item as Draft).serviceId;
      const previousService =
        prior && typeof prior === "object" && !Array.isArray(prior)
          ? (prior as Draft).serviceId
          : undefined;
      if (!changedContext && currentService === previousService) return item;
      const copy = { ...(item as Draft) };
      delete copy.clientProductUnitId;
      return copy;
    });
  }
  return next;
}
export function mergeRefreshedDraft(
  current: Draft,
  fresh: Draft,
  changed: ReadonlySet<string>,
): Draft {
  const result = { ...fresh };
  for (const name of changed) result[name] = current[name];
  return result;
}
const ajv = new Ajv2020({
  allErrors: true,
  strict: false,
  addUsedSchema: false,
});
addFormats(ajv);
const validators = new WeakMap<JsonSchema, ValidateFunction>();
function validator(schema: JsonSchema) {
  let value = validators.get(schema);
  if (!value) {
    value = ajv.compile(schema);
    validators.set(schema, value);
  }
  return value;
}
/** Validate a persisted wire request without transforming its body for retry. */
export function validStoredRequest(
  schema: JsonSchema,
  request: Draft,
): boolean {
  return validator(schema)(request) === true;
}
const branches = (schema: JsonSchema, key: string) =>
  (schema[key] ?? []) as JsonSchema[];
const object = (value: unknown): Draft =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Draft)
    : {};
const present = (value: unknown) =>
  value !== undefined && value !== null && value !== "";
function merge(a: JsonSchema, b: JsonSchema): JsonSchema {
  const properties = { ...a.properties };
  for (const [name, schema] of Object.entries(b.properties ?? {}))
    properties[name] = { ...properties[name], ...schema };
  return {
    ...a,
    ...b,
    properties,
    required: [...new Set([...(a.required ?? []), ...(b.required ?? [])])],
  };
}
function branchMatches(schema: JsonSchema, values: Draft): boolean {
  const forbidden = object(schema.not).required as string[] | undefined;
  if (forbidden?.every((key) => present(values[key]))) return false;
  const tests = Object.entries(schema.properties ?? {}).filter(
    ([, item]) => typeof item.const === "string" || item.enum,
  );
  if (tests.length)
    return tests.every(
      ([name, item]) =>
        present(values[name]) &&
        (item.const !== undefined
          ? values[name] === item.const
          : item.enum?.includes(values[name] as string)),
    );
  return (
    Boolean(forbidden) ||
    Boolean(schema.required?.some((key) => present(values[key])))
  );
}
/** Resolve presentation hints only. The complete canonical schema validates submit. */
export function effectiveSchema(schema: JsonSchema, values: Draft): JsonSchema {
  let result = {
    ...schema,
    properties: { ...schema.properties },
    required: [...(schema.required ?? [])],
  };
  const alternatives = [
    ...branches(schema, "oneOf"),
    ...branches(schema, "anyOf"),
  ];
  if (!schema.properties && alternatives.length) {
    for (const branch of alternatives)
      for (const [name, item] of Object.entries(branch.properties ?? {})) {
        if (item.const !== undefined) {
          const previous = result.properties[name];
          result.properties[name] = {
            type: "string",
            enum: [
              ...new Set([...(previous?.enum ?? []), item.const as string]),
            ],
          };
        }
      }
  }
  const selected = alternatives.find((branch) => branchMatches(branch, values));
  if (selected)
    result = merge(result, effectiveSchema(selected, values)) as typeof result;
  for (const rule of branches(schema, "allOf")) {
    if (rule.if && validator(rule.if as JsonSchema)(values))
      result = merge(
        result,
        effectiveSchema(rule.then as JsonSchema, values),
      ) as typeof result;
    else if (!rule.if) result = merge(result, rule) as typeof result;
  }
  return result;
}

const modeFields: Record<string, Record<string, string[]>> = {
  "WF-04": {
    work_interval: [
      "branchId",
      "startsAt",
      "endsAt",
      "kind",
      "employeeId",
      "resourceId",
      "intervalId",
      "note",
      "reason",
    ],
    visit: [
      "clientId",
      "branchId",
      "employeeId",
      "resourceId",
      "startsAt",
      "endsAt",
      "items",
      "retailItems",
      "initialStateId",
      "policyId",
      "sourceId",
      "leadId",
      "seriesId",
      "origin",
      "purpose",
      "discountBps",
      "sumDurations",
      "durationMinutes",
      "note",
    ],
  },
  "WF-05": {
    move: [
      "visitId",
      "startsAt",
      "branchId",
      "employeeId",
      "resourceId",
      "policyId",
      "itemResources",
      "reason",
    ],
    cancel: ["visitId", "stateId", "actionCode", "reason"],
  },
  "WF-10": {
    expire: ["productId", "reason"],
    restore: ["productId", "movementId", "reason"],
  },
  "WF-17": { check: ["connectionId", "reason"], event: ["eventId", "reason"] },
  "WF-22": {
    create_period: ["periodFrom", "periodTo", "branchIds", "reason"],
    record_attendance: [
      "employeeId",
      "branchId",
      "workDate",
      "hours",
      "shifts",
      "source",
      "approve",
      "createOnly",
      "reason",
    ],
    calculate: [
      "periodId",
      "periodFrom",
      "periodTo",
      "branchIds",
      "employeeIds",
      "accountingRunId",
      "reason",
    ],
    adjust_prior: [
      "periodId",
      "priorLineId",
      "sourceEntity",
      "sourceRecordId",
      "reason",
      "confirm",
    ],
  },
  "WF-25": {
    preview: [
      "family",
      "oldPolicyId",
      "newPolicyId",
      "periodFrom",
      "periodTo",
      "branchIds",
      "periodId",
      "basis",
      "accountingRunId",
      "employeeIds",
      "reason",
    ],
    activate: ["previewRunId", "expectedWatermark", "reason"],
  },
  "WF-26": {
    scan: ["reason"],
    preview: ["caseId", "canonicalClientId", "reason"],
    merge: [
      "caseId",
      "canonicalClientId",
      "previewHash",
      "reason",
      "confirm",
      "fieldResolution",
    ],
  },
  "WF-30": {
    expense: [
      "cashAccountId",
      "categoryId",
      "amountMinor",
      "channelId",
      "incurredAt",
      "occurredAt",
      "periodFrom",
      "periodTo",
      "allocation",
      "note",
    ],
    transfer: [
      "cashAccountId",
      "destinationAccountId",
      "categoryId",
      "amountMinor",
      "occurredAt",
      "note",
    ],
    payroll_payout: [
      "accrualBranchId",
      "periodId",
      "runId",
      "employeeId",
      "cashAccountId",
      "categoryId",
      "amountMinor",
      "occurredAt",
      "note",
    ],
  },
};
export function visibleField(
  name: string,
  code: string,
  values: Draft,
  path = "",
) {
  if (hiddenField(name)) return false;
  if (code === "WF-04" && /^items\.\d+$/.test(path) && name === "clientProductUnitId") return false;
  // Structured visit edits use their own versioned panel and saved-request session.
  if (code === "WF-05" && !path && name === "patch") return false;
  if (
    path &&
    values.kind &&
    ["serviceId", "retailItemId", "productTemplateId"].includes(name)
  ) {
    if (
      ["service", "retail", "package", "certificate"].includes(
        String(values.kind),
      )
    )
      return (
        name ===
        (
          {
            service: "serviceId",
            retail: "retailItemId",
            package: "productTemplateId",
            certificate: "productTemplateId",
          } as Record<string, string>
        )[String(values.kind)]
      );
  }
  if (path) return true;
  if (["mode", "action"].includes(name)) return true;
  const mode =
    code === "WF-04"
      ? String(values.mode || "visit")
      : code === "WF-17"
        ? String(values.action || "event")
        : String(values.mode || "");
  const allowed = modeFields[code]?.[mode];
  if (allowed && !allowed.includes(name)) return false;
  if (code === "WF-16" && values.mode === "resolve" && name === "channelId")
    return false;
  if (
    code === "WF-18" &&
    values.mode === "call" &&
    ["threadId", "text", "templateId", "variables", "attachmentIds"].includes(
      name,
    )
  )
    return false;
  return true;
}
export function localToInstant(value: string, timeZone: string) {
  try {
    return Temporal.PlainDateTime.from(value)
      .toZonedDateTime(timeZone, { disambiguation: "reject" })
      .toInstant()
      .toString();
  } catch {
    throw new Error(
      "Время не существует или неоднозначно в часовом поясе филиала. Выберите другое время.",
    );
  }
}
export function instantToLocal(value: string, timeZone: string) {
  return Temporal.Instant.from(value)
    .toZonedDateTimeISO(timeZone)
    .toPlainDateTime()
    .toString({ smallestUnit: "second" });
}
function transform(
  schema: JsonSchema,
  value: unknown,
  zone: string,
  direction: "draft" | "request",
  name: string,
  code: string,
  path: string,
  errors: FieldErrors,
): unknown {
  if (value === "" && name === "note" && schema.type === "string") return "";
  if (!present(value)) return undefined;
  if (schema["x-widget"] === "json") {
    if (direction === "draft")
      return typeof value === "string" ? value : JSON.stringify(value, null, 2);
    try {
      return JSON.parse(String(value));
    } catch {
      errors[path] = "Проверьте синтаксис JSON";
      return value;
    }
  }
  const current = object(value),
    effective = effectiveSchema(schema, current);
  if (
    Object.keys(effective.properties ?? {}).length ||
    schema.type === "object"
  ) {
    if (!effective.properties || !Object.keys(effective.properties).length)
      return value;
    const result: Draft = {};
    for (const [key, child] of Object.entries(effective.properties)) {
      if (
        direction === "request" &&
        !hiddenField(key) &&
        !visibleField(key, code, current, path)
      )
        continue;
      const transformed = transform(
        child,
        current[key],
        zone,
        direction,
        key,
        code,
        path ? `${path}.${key}` : key,
        errors,
      );
      if (transformed !== undefined) result[key] = transformed;
    }
    return result;
  }
  if (Array.isArray(value))
    return value
      .map((item, index) =>
        transform(
          schema.items ?? {},
          item,
          zone,
          direction,
          name,
          code,
          `${path}.${index}`,
          errors,
        ),
      )
      .filter((item) => item !== undefined);
  try {
    if (isMoney(name) || isPercent(name)) {
      if (direction === "draft") return minorToDecimal(value);
      const result = decimalToMinor(String(value));
      if (isPercent(name) && BigInt(result) > 10000n)
        throw new Error("Процент должен быть от 0 до 100");
      return result;
    }
    if (schema.format === "date-time")
      return direction === "draft"
        ? instantToLocal(String(value), zone)
        : localToInstant(String(value), zone);
    if (schema.type === "integer" && direction === "request") {
      if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)))
        throw new Error("Введите целое число");
      return Number(value);
    }
    return value;
  } catch (error) {
    errors[path] =
      error instanceof Error ? error.message : "Проверьте значение";
    return value;
  }
}
export function requestToDraft(
  schema: JsonSchema,
  request: Draft,
  zone: string,
  code: string,
): Draft {
  return transform(schema, request, zone, "draft", "", code, "", {}) as Draft;
}
function validationMessage(error: ErrorObject) {
  if (error.keyword === "required") return "Заполните обязательное поле";
  if (error.keyword === "minItems") return "Добавьте хотя бы одну позицию";
  if (error.keyword === "maxItems")
    return `Допустимо не более ${error.params.limit} позиций`;
  if (error.keyword === "const")
    return error.params.allowedValue === true
      ? "Подтвердите действие"
      : "Выберите подходящий вариант действия";
  if (error.keyword === "format") return "Проверьте формат даты или адреса";
  if (error.keyword === "pattern")
    return "Проверьте формат и допустимый диапазон";
  if (error.keyword === "enum") return "Выберите значение из списка";
  if (error.keyword === "uniqueItems") return "Удалите повторяющиеся значения";
  if (error.keyword === "minimum" || error.keyword === "maximum")
    return `Допустимое значение: ${error.params.comparison} ${error.params.limit}`;
  return "Проверьте заполнение и сочетание полей";
}
function activeLocation(schema: JsonSchema, request: Draft, pointer: string) {
  let currentSchema = schema,
    value: unknown = request;
  for (const encoded of pointer.split("/").slice(1)) {
    const part = encoded.replaceAll("~1", "/").replaceAll("~0", "~");
    const active = effectiveSchema(currentSchema, object(value));
    currentSchema = Array.isArray(value)
      ? (active.items ?? {})
      : (active.properties?.[part] ??
        (typeof active.additionalProperties === "object"
          ? (active.additionalProperties as JsonSchema)
          : {}));
    value = Array.isArray(value) ? value[Number(part)] : object(value)[part];
  }
  return { schema: effectiveSchema(currentSchema, object(value)), value };
}
export function buildRequest(
  schema: JsonSchema,
  draft: Draft,
  timeZone: string,
  code: string,
): { request: Draft; errors: FieldErrors } {
  const errors: FieldErrors = {},
    request = transform(
      schema,
      draft,
      timeZone,
      "request",
      "",
      code,
      "",
      errors,
    ) as Draft;
  const validate = validator(schema);
  const valid = validate(request);
  const locations = new Map<
    string,
    { schema: JsonSchema; errors: ErrorObject[] }
  >();
  if (!valid)
    for (const error of validate.errors ?? []) {
      if (["oneOf", "anyOf", "if"].includes(error.keyword)) continue;
      let location = locations.get(error.instancePath);
      if (!location) {
        const active = activeLocation(schema, request, error.instancePath);
        const check = validator(active.schema);
        check(active.value);
        location = { schema: active.schema, errors: check.errors ?? [] };
        locations.set(error.instancePath, location);
      }
      let relevant = error;
      if (error.keyword === "required") {
        if (
          !location.schema.required?.includes(
            String(error.params.missingProperty),
          )
        )
          continue;
      } else {
        // Ajv reports failures from every unsuccessful alternative. Only show
        // a field error when the same constraint fails in the selected shape.
        const activeError = location.errors.find(
          (candidate) =>
            candidate.instancePath === "" &&
            candidate.keyword === error.keyword,
        );
        if (!activeError) continue;
        relevant = activeError;
      }
      const path = [
        ...error.instancePath.split("/").filter(Boolean),
        ...(error.keyword === "required"
          ? [String(error.params.missingProperty)]
          : []),
      ].join(".");
      if (!errors[path]) errors[path || "_form"] = validationMessage(relevant);
    }
  if (!Object.keys(errors).length && !valid)
    errors._form =
      "Выберите один вариант действия и заполните относящиеся к нему поля";
  return { request, errors };
}
export function describeErrors(errors: FieldErrors) {
  return Object.entries(errors).map(
    ([path, message]) =>
      `${path === "_form" ? "Форма" : fieldLabel(path.split(".").at(-1)!)}: ${message}`,
  );
}
export function emptyValue(schema: JsonSchema): unknown {
  if (schema.type === "array") return [];
  if (schema.properties || schema.type === "object" || schema.oneOf) {
    const first = branches(schema, "oneOf")[0],
      defaults: Draft = {};
    for (const [key, child] of Object.entries(
      schema.properties ?? first?.properties ?? {},
    ))
      if (child.const !== undefined) defaults[key] = child.const;
    return defaults;
  }
  return schema.type === "boolean" ? false : "";
}
