import { Temporal } from "@js-temporal/polyfill";
import { decimalToMinor, minorToDecimal } from "../../lib/format";
import type { ActionOutcome, RecordData, Schema } from "../../lib/types";
import {
  canonical,
  intentStorageKey,
  type Intent,
  type IntentScope,
  type IntentStorage,
} from "../commands/intent";
import { readablePayrollModule } from "./payroll-model";

export const payrollEditorActions = {
  payroll_rules: "rule_draft_save",
  payroll_criteria: "criterion_draft_save",
  motivation_schemes: "scheme_draft_save",
  employee_motivation: "assignment_save",
  payroll_adjustments: "adjustment_save",
} as const;
export type PayrollEditorAction =
  (typeof payrollEditorActions)[keyof typeof payrollEditorActions];
export const payrollEditorTitles: Record<PayrollEditorAction, string> = {
  rule_draft_save: "Правило расчёта",
  criterion_draft_save: "Критерий расчёта",
  scheme_draft_save: "Схема расчёта",
  assignment_save: "Назначение сотруднику",
  adjustment_save: "Премия или штраф",
};
export const deductionLabels = {
  discount: "Скидка",
  cashback: "Кешбэк",
  certificate: "Оплата сертификатом",
  package: "Оплата абонементом",
  promotionDiscount: "Скидка по акции",
  serviceCost: "Себестоимость услуг",
  goodsCost: "Себестоимость товаров",
  costBeforeDiscount: "Себестоимость до скидки",
  serviceVat: "НДС услуг",
  goodsVat: "НДС товаров",
} as const;
type Json = Record<string, unknown>;
export type RewardDraft = {
  type: "percentage" | "fixed";
  value: string;
  original: Json;
};
export type ExceptionDraft = {
  categoryId: string;
  itemId: string;
  reward: RewardDraft;
  original: Json;
};
export type RuleDraft = {
  original: Json;
  fixed: string;
  unit: string;
  minimum: string;
  minimumUnit: string;
  services: RewardDraft;
  goods: RewardDraft;
  serviceExceptions: ExceptionDraft[];
  goodsExceptions: ExceptionDraft[];
  deductions: Record<keyof typeof deductionLabels, boolean>;
};
export type PayrollEditorDraft = {
  branchId: string;
  name: string;
  employeeId: string;
  schemeId: string;
  validFrom: string;
  validTo: string;
  kind: string;
  amount: string;
  occurredAt: string;
  reason: string;
  metric: string;
  op: string;
  threshold: string;
  standardRuleId: string;
  conditionalLinks: { ruleId: string; criterionId: string }[];
  rule: RuleDraft;
  individualParameters?: Json;
  rawScheme?: Json;
};
export type PayrollEditorRequest = {
  networkId: string;
  action: PayrollEditorAction;
  values: Json;
  recordId?: string;
  expectedRevision?: number;
};
const json = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value)
    ? structuredClone(value as Json)
    : {};
const str = (value: unknown) => (value == null ? "" : String(value));
const rewardDraft = (value: unknown, allowDefaults = true): RewardDraft => {
  const original = json(value),
    type = original.type === "fixed" ? "fixed" : "percentage";
  return {
    type,
    value:
      minorToDecimal(original[type === "fixed" ? "amountMinor" : "rateBps"]) ||
      (allowDefaults ? "0.00" : ""),
    original,
  };
};
const exceptions = (value: unknown): ExceptionDraft[] =>
  Array.isArray(value)
    ? value.map((entry) => {
        const original = json(entry);
        return {
          original,
          categoryId: str(original.categoryId),
          itemId: str(original.itemId),
          reward: rewardDraft(original.reward),
        };
      })
    : [];
export function initialRuleDraft(value: unknown): RuleDraft {
  const original = json(value),
    salary = json(original.salary),
    services = json(original.services),
    goods = json(original.goods),
    deductions = json(original.deductions),
    allowDefaults = Object.keys(original).length === 0;
  return {
    original,
    fixed: minorToDecimal(salary.fixedMinor) || (allowDefaults ? "0.00" : ""),
    unit: str(salary.unit) || "day",
    minimum:
      minorToDecimal(salary.minimumMinor) || (allowDefaults ? "0.00" : ""),
    minimumUnit: str(salary.minimumUnit) || "day",
    services: rewardDraft(services.defaultReward, allowDefaults),
    goods: rewardDraft(goods.defaultReward, allowDefaults),
    serviceExceptions: exceptions(services.exceptions),
    goodsExceptions: exceptions(goods.exceptions),
    deductions: Object.fromEntries(
      Object.keys(deductionLabels).map((key) => [
        key,
        deductions[key] === true,
      ]),
    ) as RuleDraft["deductions"],
  };
}
export function scaledHours(value: string): string {
  const normalized = value.trim().replace(",", ".");
  if (!/^\d+(?:\.\d{1,4})?$/.test(normalized))
    throw new Error("Введите часы с точностью до четырёх знаков после запятой");
  const [whole, fraction = ""] = normalized.split(".");
  return (BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, "0"))).toString();
}
const hoursLabel = (value: unknown) =>
  /^\d+$/.test(str(value))
    ? `${BigInt(str(value)) / 10000n}.${String(BigInt(str(value)) % 10000n).padStart(4, "0")}`
    : "";
const percentage = (value: string) => {
  const result = decimalToMinor(value);
  if (BigInt(result) > 10000n)
    throw new Error("Процент должен быть от 0 до 100");
  return result;
};
function wireReward(value: RewardDraft): Json {
  const original = { ...value.original };
  delete original.rateBps;
  delete original.amountMinor;
  return {
    ...original,
    type: value.type,
    [value.type === "fixed" ? "amountMinor" : "rateBps"]:
      value.type === "fixed"
        ? decimalToMinor(value.value)
        : percentage(value.value),
  };
}
export function ruleDraftToJson(draft: RuleDraft): Json {
  const original = json(draft.original);
  const nativeDefaults =
    Object.keys(original).length === 0
      ? {
          format: "yclients_v1",
          roundingPolicy: "half_up_per_fact",
          roundingVersion: "minor-per-fact-half-up-v1",
          group: {
            attendedReward: { type: "fixed", amountMinor: "0" },
            emptyReward: { type: "fixed", amountMinor: "0" },
            perAttendedClient: false,
          },
          booking: {
            createdRecordMinor: "0",
            createdServiceReward: { type: "fixed", amountMinor: "0" },
            onlineAttendedServiceReward: { type: "fixed", amountMinor: "0" },
          },
          turnover: { rateBps: "0", basis: "0", kind: "0" },
          promotionReward: { type: "fixed", amountMinor: "0" },
          metadata: { origin: "crm_draft", unsupportedInputs: [] },
        }
      : {};
  const wireExceptions = (rows: ExceptionDraft[]) =>
    rows.map((entry) => {
      if (!entry.categoryId.trim() || !entry.itemId.trim())
        throw new Error(
          "Укажите исходную категорию и позицию для каждого исключения",
        );
      return {
        ...entry.original,
        categoryId: entry.categoryId.trim(),
        itemId: entry.itemId.trim(),
        reward: wireReward(entry.reward),
      };
    });
  return {
    ...nativeDefaults,
    ...original,
    salary: {
      ...json(original.salary),
      fixedMinor: decimalToMinor(draft.fixed),
      unit: draft.unit,
      minimumMinor: decimalToMinor(draft.minimum),
      minimumUnit: draft.minimumUnit,
    },
    services: {
      ...json(original.services),
      defaultReward: wireReward(draft.services),
      exceptions: wireExceptions(draft.serviceExceptions),
    },
    goods: {
      ...json(original.goods),
      defaultReward: wireReward(draft.goods),
      exceptions: wireExceptions(draft.goodsExceptions),
    },
    deductions: { ...json(original.deductions), ...draft.deductions },
  };
}
export function payrollDraftFromValues(
  values: Json,
  timeZone: string,
): PayrollEditorDraft {
  const criterion = json(values.criterionJson);
  let occurredAt = "";
  try {
    if (values.occurredAt)
      occurredAt = Temporal.Instant.from(str(values.occurredAt))
        .toZonedDateTimeISO(timeZone)
        .toPlainDateTime()
        .toString({ smallestUnit: "minute" });
  } catch {
    /* Preserve absent invalid dates for validation. */
  }
  return {
    branchId: str(values.branchId),
    name: str(values.name),
    employeeId: str(values.employeeId),
    schemeId: str(values.schemeId),
    validFrom: str(values.validFrom),
    validTo: str(values.validTo),
    kind: str(values.kind) || "bonus",
    amount: minorToDecimal(values.amountMinor),
    occurredAt,
    reason: str(values.reason),
    metric: str(criterion.metric) || "services_revenue",
    op: str(criterion.op) || "gte",
    threshold:
      criterion.metric === "hours"
        ? hoursLabel(criterion.value)
        : minorToDecimal(criterion.value),
    standardRuleId: str(values.standardRuleId),
    conditionalLinks: Array.isArray(values.conditionalLinks)
      ? values.conditionalLinks.map((entry) => ({
          ruleId: str(json(entry).ruleId),
          criterionId: str(json(entry).criterionId),
        }))
      : [],
    rule: initialRuleDraft(values.ruleJson),
    individualParameters: json(values.individualParameters),
    rawScheme: json(values.rawScheme),
  };
}
export function payrollValuesFromRecord(
  record?: RecordData,
  branchId = "",
  links: RecordData[] = [],
): Json {
  return {
    branchId: str(record?.branch_id) || str(links[0]?.branch_id) || branchId,
    name: record?.name,
    ruleJson: record?.rule_json,
    criterionJson: record?.criterion_json,
    rawScheme: record?.source_scheme_json,
    standardRuleId: links.find(
      (row) => str(row.sort_order) === "0" && !row.criterion_id,
    )?.rule_id,
    conditionalLinks: links
      .filter((row) => row.criterion_id)
      .sort((a, b) => Number(a.sort_order) - Number(b.sort_order))
      .map((row) => ({ ruleId: row.rule_id, criterionId: row.criterion_id })),
    employeeId: record?.employee_id,
    schemeId: record?.scheme_id,
    validFrom: record?.valid_from,
    validTo: record?.valid_to,
    individualParameters: record?.individual_parameters_json,
    kind: record?.kind,
    amountMinor: record?.amount_minor,
    occurredAt: record?.occurred_at,
    reason: record?.reason,
  };
}
export function payrollEditorRequest(
  action: PayrollEditorAction,
  networkId: string,
  draft: PayrollEditorDraft,
  timeZone: string,
  current?: RecordData,
): PayrollEditorRequest {
  if (!draft.branchId) throw new Error("Выберите филиал");
  let values: Json;
  if (action === "rule_draft_save")
    values = {
      branchId: draft.branchId,
      name: draft.name.trim(),
      ruleJson: ruleDraftToJson(draft.rule),
    };
  else if (action === "criterion_draft_save")
    values = {
      branchId: draft.branchId,
      name: draft.name.trim(),
      criterionJson: {
        metric: draft.metric,
        op: draft.op,
        value:
          draft.metric === "hours"
            ? scaledHours(draft.threshold)
            : decimalToMinor(draft.threshold),
      },
    };
  else if (action === "scheme_draft_save")
    values = {
      branchId: draft.branchId,
      name: draft.name.trim(),
      standardRuleId: draft.standardRuleId,
      conditionalLinks: draft.conditionalLinks,
      ...(draft.rawScheme && Object.keys(draft.rawScheme).length
        ? { rawScheme: draft.rawScheme }
        : {}),
    };
  else if (action === "assignment_save") {
    if (draft.validTo && draft.validTo < draft.validFrom)
      throw new Error("Дата окончания должна быть не раньше начала");
    values = {
      branchId: draft.branchId,
      employeeId: draft.employeeId,
      schemeId: draft.schemeId,
      validFrom: draft.validFrom,
      ...(draft.validTo
        ? { validTo: draft.validTo }
        : current?.valid_to
          ? { validTo: null }
          : {}),
      ...(draft.individualParameters &&
      Object.keys(draft.individualParameters).length
        ? { individualParameters: draft.individualParameters }
        : {}),
    };
  } else {
    const amountMinor = decimalToMinor(draft.amount);
    if (BigInt(amountMinor) <= 0n)
      throw new Error("Сумма премии или штрафа должна быть больше нуля");
    let occurredAt: string;
    try {
      occurredAt = Temporal.PlainDateTime.from(draft.occurredAt)
        .toZonedDateTime(timeZone, { disambiguation: "reject" })
        .toInstant()
        .toString();
    } catch {
      throw new Error("Укажите однозначное время в часовом поясе филиала");
    }
    values = {
      branchId: draft.branchId,
      employeeId: draft.employeeId,
      kind: draft.kind,
      amountMinor,
      occurredAt,
      reason: draft.reason.trim(),
    };
  }
  return {
    networkId,
    action,
    values,
    ...(current
      ? { recordId: current.recordID, expectedRevision: current.revision }
      : {}),
  };
}
export function canConfigurePayroll(schema: Schema, module: string) {
  if (module === "payroll_adjustments") {
    return (
      schema.permissions.actions.includes("WF-41") &&
      schema.permissions.actions.includes("WF-24") &&
      schema.permissions.operations?.includes("payroll_adjust_prior") ===
        true &&
      schema.workflows.some((workflow) => workflow.code === "WF-41") &&
      [module, "employees", "branches"].every((handle) =>
        readablePayrollModule(schema, handle),
      )
    );
  }
  if (
    !["payroll_rules", "payroll_criteria", "motivation_schemes"].includes(
      module,
    )
  )
    return false;
  const required =
    module === "motivation_schemes"
      ? [module, "payroll_rules", "payroll_criteria", "payroll_scheme_rules"]
      : [module];
  const privateFields: Record<string, string[]> =
    module === "motivation_schemes"
      ? {
          payroll_scheme_rules: [
            "scheme_id",
            "rule_id",
            "criterion_id",
            "sort_order",
            "branch_id",
          ],
        }
      : module === "payroll_rules"
        ? { payroll_rules: ["rule_json"] }
        : { payroll_criteria: ["criterion_json"] };
  return (
    Boolean(
      payrollEditorActions[module as keyof typeof payrollEditorActions],
    ) &&
    schema.permissions.actions.includes("WF-41") &&
    schema.permissions.actions.includes("WF-24") &&
    schema.workflows.some((workflow) => workflow.code === "WF-41") &&
    required.every((handle) => readablePayrollModule(schema, handle)) &&
    Object.entries(privateFields).every(([handle, names]) =>
      names.every((name) =>
        schema.modules
          .find((item) => item.handle === handle)
          ?.fields.some((field) => field.name === name),
      ),
    ) &&
    schema.permissions.editableModules.includes(
      module === "employee_motivation"
        ? "employee_motivation"
        : "motivation_schemes",
    )
  );
}
export function matchesPayrollIntent(
  intent: Intent,
  target: {
    networkId: string;
    action: PayrollEditorAction;
    recordId?: string;
    branchId?: string;
  },
) {
  const values = json(intent.request.values);
  return (
    intent.request.networkId === target.networkId &&
    intent.request.action === target.action &&
    intent.request.recordId === target.recordId &&
    (!target.branchId || values.branchId === target.branchId)
  );
}
export function finishPayrollIntent(
  storage: IntentStorage,
  scope: IntentScope,
  expectedKey: string,
  next?: Intent,
) {
  const key = intentStorageKey(scope),
    raw = storage.getItem(key);
  if (!raw) return false;
  let current: Intent;
  try {
    current = JSON.parse(raw) as Intent;
  } catch {
    return false;
  }
  if (current.key !== expectedKey) return false;
  if (next) storage.setItem(key, JSON.stringify(next));
  else storage.removeItem(key);
  return true;
}
export function validPayrollOutcome(
  outcome: ActionOutcome,
  request: PayrollEditorRequest,
): boolean {
  const result = outcome.result,
    record = json(result?.record);
  const module = Object.entries(payrollEditorActions).find(
    ([, action]) => action === request.action,
  )?.[0];
  return (
    outcome.ok === true &&
    result?.published === false &&
    result.payrollReady === false &&
    result?.action === request.action &&
    record.module === module &&
    record.network_id === request.networkId &&
    /^\d+$/.test(str(record.recordID)) &&
    (!request.recordId || result.createdVersion === true
      ? !request.recordId || result?.supersedesId === request.recordId
      : record.recordID === request.recordId)
  );
}
export const samePayrollValue = (a: unknown, b: unknown) =>
  canonical(a) === canonical(b);
