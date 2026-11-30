import { api, recordPath } from "@/lib/api";
import type { RecordData, RecordPage, Schema } from "@/lib/types";
import { readablePayrollModule } from "./payroll-model";

export function canAssignPayroll(schema: Schema) {
  const fields: Record<string, string[]> = {
    payroll_scheme_rules: [
      "scheme_id",
      "rule_id",
      "criterion_id",
      "sort_order",
      "branch_id",
    ],
    payroll_rules: ["rule_json"],
    motivation_schemes: ["name", "publication_state", "calculation_mode"],
    employee_motivation: [
      "employee_id",
      "branch_id",
      "scheme_id",
      "valid_from",
      "valid_to",
    ],
  };
  return (
    schema.permissions.actions.includes("WF-41") &&
    schema.permissions.actions.includes("WF-24") &&
    schema.permissions.editableModules.includes("employee_motivation") &&
    schema.workflows.some((item) => item.code === "WF-41") &&
    [
      "employees",
      "branches",
      "employee_motivation",
      "motivation_schemes",
      "payroll_scheme_rules",
      "payroll_rules",
    ].every((item) => readablePayrollModule(schema, item)) &&
    Object.entries(fields).every(([module, names]) =>
      names.every((name) =>
        schema.modules
          .find((item) => item.handle === module)
          ?.fields.some((field) => field.name === name),
      ),
    )
  );
}

async function allRecords(
  module: string,
  networkId: string,
  filters: Record<string, string>,
  signal: AbortSignal,
) {
  const records: RecordData[] = [];
  const seen = new Set<string>();
  let total: number | undefined;
  do {
    const page = await api<RecordPage>(
      recordPath(module, networkId, {
        ...filters,
        limit: 200,
        offset: records.length,
      }),
      { signal },
    );
    if (
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      (total !== undefined && total !== page.total) ||
      (!page.records.length && records.length < page.total)
    )
      throw new Error(
        "Список изменился или загружен не полностью. Повторите загрузку.",
      );
    total = page.total;
    for (const record of page.records) {
      if (seen.has(record.recordID))
        throw new Error("Список изменился. Повторите загрузку.");
      seen.add(record.recordID);
      records.push(record);
    }
    if (records.length > total)
      throw new Error("Список загружен не полностью.");
  } while (records.length < total);
  return records;
}
const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const rate = (value: unknown) => {
  const reward = object(value),
    n = reward?.rateBps;
  if (
    reward?.type !== "percentage" ||
    Object.hasOwn(reward, "amountMinor") ||
    typeof n !== "string" ||
    !/^\d+$/.test(n) ||
    BigInt(n) > 10000n
  )
    return null;
  return `${Number(n) / 100}%`;
};
export type SchemeChoice = {
  scheme: RecordData;
  summary: string | null;
  exceptions: {
    kind: "services" | "retail_items";
    itemId: string;
    rate: string;
  }[];
  deductions: string[];
  basis: string;
  complex: boolean;
  unconfirmed: boolean;
  bookingUnconfirmed: boolean;
};
export function summarizeScheme(
  scheme: RecordData,
  links: RecordData[],
  rules: RecordData[],
  branchId: string,
): SchemeChoice | null {
  if (
    scheme.publication_state !== "published" ||
    !links.length ||
    links.some((link) => link.branch_id !== branchId) ||
    new Set(links.map((link) => link.recordID)).size !== links.length ||
    links.some(
      (link) =>
        !rules.find(
          (rule) =>
            rule.recordID === link.rule_id &&
            rule.publication_state === "published",
        ),
    )
  )
    return null;
  const standard = links.filter(
    (link) => String(link.sort_order) === "0" && !link.criterion_id,
  );
  if (standard.length !== 1) return null;
  const rule = rules.find((row) => row.recordID === standard[0].rule_id),
    data = object(rule?.rule_json),
    services = object(data?.services),
    goods = object(data?.goods),
    deductions = object(data?.deductions);
  const salary = object(data?.salary),
    group = object(data?.group),
    booking = object(data?.booking),
    turnover = object(data?.turnover),
    metadata = object(data?.metadata);
  const zeroReward = (value: unknown) => {
    const item = object(value);
    return item?.type === "fixed"
      ? item.amountMinor === "0"
      : item?.type === "percentage" && item.rateBps === "0";
  };
  const onlyKnown = (value: Record<string, unknown> | null, keys: string[]) =>
    Boolean(value) && Object.keys(value!).every((key) => keys.includes(key));
  const rewardShape = (value: unknown) => {
    const reward = object(value);
    return (
      onlyKnown(reward, ["type", "rateBps", "amountMinor"]) &&
      ((reward?.type === "percentage" &&
        !Object.hasOwn(reward, "amountMinor") &&
        typeof reward.rateBps === "string") ||
        (reward?.type === "fixed" &&
          !Object.hasOwn(reward, "rateBps") &&
          typeof reward.amountMinor === "string"))
    );
  };
  const knownShape =
    onlyKnown(data, [
      "format",
      "sourceTenant",
      "sourceRuleId",
      "roundingPolicy",
      "roundingVersion",
      "salary",
      "services",
      "goods",
      "deductions",
      "group",
      "booking",
      "turnover",
      "promotionReward",
      "metadata",
    ]) &&
    onlyKnown(salary, ["fixedMinor", "unit", "minimumMinor", "minimumUnit"]) &&
    onlyKnown(group, ["attendedReward", "emptyReward", "perAttendedClient"]) &&
    onlyKnown(booking, [
      "createdRecordMinor",
      "createdServiceReward",
      "onlineAttendedServiceReward",
    ]) &&
    onlyKnown(turnover, ["rateBps", "basis", "kind"]) &&
    onlyKnown(services, ["defaultReward", "exceptions"]) &&
    onlyKnown(goods, ["defaultReward", "exceptions"]) &&
    [
      services?.defaultReward,
      goods?.defaultReward,
      group?.attendedReward,
      group?.emptyReward,
      booking?.createdServiceReward,
      booking?.onlineAttendedServiceReward,
      data?.promotionReward,
    ].every(rewardShape) &&
    [services?.exceptions, goods?.exceptions].every(
      (value) =>
        Array.isArray(value) &&
        value.every((item) => {
          const entry = object(item);
          return (
            onlyKnown(entry, ["categoryId", "itemId", "reward"]) &&
            rewardShape(entry?.reward)
          );
        }),
    ) &&
    onlyKnown(metadata, [
      "unsupportedInputs",
      "bookingExtrasVerified",
      "origin",
      "derivedFromSourceHash",
    ]) &&
    ["hour", "day", "month"].includes(String(salary?.unit)) &&
    ["hour", "day", "month"].includes(String(salary?.minimumUnit)) &&
    data?.roundingPolicy === "half_up_per_fact" &&
    data?.roundingVersion === "minor-per-fact-half-up-v1";
  const otherTermsComplete =
    knownShape &&
    data?.format === "yclients_v1" &&
    salary?.fixedMinor === "0" &&
    salary?.minimumMinor === "0" &&
    group?.perAttendedClient === false &&
    zeroReward(group?.attendedReward) &&
    zeroReward(group?.emptyReward) &&
    booking?.createdRecordMinor === "0" &&
    zeroReward(booking?.createdServiceReward) &&
    zeroReward(booking?.onlineAttendedServiceReward) &&
    turnover?.rateBps === "0" &&
    zeroReward(data?.promotionReward) &&
    Array.isArray(metadata?.unsupportedInputs) &&
    metadata.unsupportedInputs.length === 0;
  const serviceRate = rate(services?.defaultReward),
    goodsRate = rate(goods?.defaultReward);
  const names: Record<string, string> = {
    discount: "Скидка записи",
    cashback: "Кешбэк",
    certificate: "Оплата сертификатом",
    package: "Оплата абонементом",
    promotionDiscount: "Скидка по акции",
    serviceCost: "Себестоимость услуг",
    goodsCost: "Себестоимость товаров",
    costBeforeDiscount: "Себестоимость до скидки",
    serviceVat: "НДС услуг",
    goodsVat: "НДС товаров",
  };
  if (
    !data ||
    !knownShape ||
    !services ||
    !goods ||
    !deductions ||
    !serviceRate ||
    !goodsRate ||
    !Array.isArray(services.exceptions) ||
    !Array.isArray(goods.exceptions) ||
    Object.keys(names).some((key) => typeof deductions[key] !== "boolean") ||
    Object.keys(deductions).some((key) => !(key in names))
  )
    return {
      scheme,
      summary: null,
      exceptions: [],
      deductions: [],
      basis: "",
      complex: true,
      unconfirmed: true,
      bookingUnconfirmed: false,
    };
  const exceptions = [
    ...services.exceptions.map((value) => ({
      kind: "services" as const,
      value: object(value),
    })),
    ...goods.exceptions.map((value) => ({
      kind: "retail_items" as const,
      value: object(value),
    })),
  ];
  if (
    exceptions.some(
      ({ value }) =>
        !value ||
        typeof value.itemId !== "string" ||
        typeof value.categoryId !== "string" ||
        !value.itemId.trim() ||
        !value.categoryId.trim() ||
        !rate(value.reward),
    ) ||
    new Set(
      exceptions.map(({ kind, value }) =>
        JSON.stringify([kind, value?.categoryId, value?.itemId]),
      ),
    ).size !== exceptions.length
  )
    return {
      scheme,
      summary: null,
      exceptions: [],
      deductions: [],
      basis: "",
      complex: true,
      unconfirmed: true,
      bookingUnconfirmed: false,
    };
  return {
    scheme,
    summary: `Услуги ${serviceRate} · товары ${goodsRate}`,
    exceptions: exceptions.map(({ kind, value }) => ({
      kind,
      itemId: String(value!.itemId),
      rate: rate(value!.reward)!,
    })),
    deductions: Object.keys(names)
      .filter((key) => key !== "costBeforeDiscount" && deductions[key] === true)
      .map((key) => names[key]),
    basis:
      deductions.serviceCost || deductions.goodsCost
        ? deductions.costBeforeDiscount
          ? "Порядок вычета себестоимости требует проверки"
          : "Себестоимость вычитается после скидки"
        : "Себестоимость не вычитается",
    complex:
      links.length > 1 ||
      scheme.calculation_mode !== "yclients_v1" ||
      !otherTermsComplete,
    unconfirmed:
      !knownShape ||
      !Array.isArray(metadata?.unsupportedInputs) ||
      metadata.unsupportedInputs.length > 0,
    bookingUnconfirmed:
      (Array.isArray(metadata?.unsupportedInputs) &&
        metadata.unsupportedInputs.includes("booking.createdRecordMinor")) ||
      booking?.createdRecordMinor == null,
  };
}
export async function loadBranchSchemes(
  networkId: string,
  branchId: string,
  signal: AbortSignal,
): Promise<SchemeChoice[]> {
  const branchLinks = await allRecords(
    "payroll_scheme_rules",
    networkId,
    { "filter.branch_id": branchId },
    signal,
  );
  const ids = [
    ...new Set(
      branchLinks.map((link) => String(link.scheme_id ?? "")).filter(Boolean),
    ),
  ];
  const choices = await Promise.all(
    ids.map(async (id) => {
      const links = await allRecords(
        "payroll_scheme_rules",
        networkId,
        { "filter.scheme_id": id },
        signal,
      );
      const scheme = await api<RecordData>(
        `/v1/records/motivation_schemes/${encodeURIComponent(id)}?networkId=${encodeURIComponent(networkId)}`,
        { signal },
      );
      const rules = await Promise.all(
        [
          ...new Set(
            links.map((link) => String(link.rule_id ?? "")).filter(Boolean),
          ),
        ].map((ruleId) =>
          api<RecordData>(
            `/v1/records/payroll_rules/${encodeURIComponent(ruleId)}?networkId=${encodeURIComponent(networkId)}`,
            { signal },
          ),
        ),
      );
      return summarizeScheme(scheme, links, rules, branchId);
    }),
  );
  return choices.filter((choice): choice is SchemeChoice => choice !== null);
}
export async function loadEmployeeAssignments(
  networkId: string,
  employeeId: string,
  branchId: string,
  signal: AbortSignal,
) {
  return (
    await allRecords(
      "employee_motivation",
      networkId,
      { "filter.employee_id": employeeId },
      signal,
    )
  ).filter((row) => !row.branch_id || row.branch_id === branchId);
}

export async function resolveExceptionNames(
  networkId: string,
  choice: SchemeChoice,
  schema: Schema,
  signal: AbortSignal,
): Promise<(string | null)[]> {
  const aliases = schema.modules.find(
    (module) => module.handle === "external_ids",
  );
  const fields = [
    "source_system",
    "source_tenant",
    "entity_kind",
    "external_id",
    "target_module",
    "target_record_id",
  ];
  if (
    !readablePayrollModule(schema, "external_ids") ||
    !fields.every((field) =>
      aliases?.fields.some((item) => item.name === field),
    ) ||
    typeof choice.scheme.source_tenant !== "string" ||
    !choice.scheme.source_tenant ||
    choice.exceptions.length > 100
  )
    return choice.exceptions.map(() => null);
  const tenant = choice.scheme.source_tenant;
  return Promise.all(
    choice.exceptions.map(async (entry) => {
      if (entry.itemId === "0" || !readablePayrollModule(schema, entry.kind))
        return null;
      try {
        const matches = await allRecords(
          "external_ids",
          networkId,
          {
            "filter.source_system": "yclients",
            "filter.source_tenant": tenant,
            "filter.entity_kind": entry.kind,
            "filter.external_id": entry.itemId,
          },
          signal,
        );
        const exact = matches.filter(
          (row) =>
            row.source_system === "yclients" &&
            row.source_tenant === tenant &&
            row.entity_kind === entry.kind &&
            row.external_id === entry.itemId &&
            row.target_module === entry.kind &&
            typeof row.target_record_id === "string",
        );
        if (exact.length !== 1) return null;
        const target = await api<RecordData>(
          `/v1/records/${entry.kind}/${encodeURIComponent(String(exact[0].target_record_id))}?networkId=${encodeURIComponent(networkId)}`,
          { signal },
        );
        return typeof target.name === "string" && target.name.trim()
          ? target.name
          : null;
      } catch {
        return null;
      }
    }),
  );
}
