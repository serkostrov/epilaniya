import type { RecordData } from "@/lib/types";

export type IncomeCategoryPurpose =
  "services" | "packages" | "certificates" | "goods" | "account_top_up";

export const incomeCategoryDefinition: Record<
  IncomeCategoryPurpose,
  { code: string; name: string }
> = {
  services: { code: "YC_FINANCE_INCOME_SERVICES", name: "Оказание услуг" },
  packages: { code: "YC_FINANCE_INCOME_PACKAGES", name: "Продажа абонементов" },
  certificates: {
    code: "YC_FINANCE_INCOME_CERTIFICATES",
    name: "Продажа сертификатов",
  },
  goods: { code: "YC_FINANCE_INCOME_GOODS", name: "Продажа товаров" },
  account_top_up: {
    code: "YC_FINANCE_INCOME_ACCOUNT_TOP_UP",
    name: "Пополнение счета",
  },
};

export function defaultIncomeCategory(
  records: RecordData[],
  networkId: string,
  purpose: IncomeCategoryPurpose,
): string {
  if (!networkId) return "";
  const definition = incomeCategoryDefinition[purpose];
  const eligible = records.filter(
    (record) =>
      record.module === "finance_categories" &&
      record.network_id === networkId &&
      record.kind === "income" &&
      record.active === true,
  );
  const byCode = eligible.filter((record) => record.code === definition.code);
  if (byCode.length) return byCode.length === 1 ? byCode[0].recordID : "";
  const byName = eligible.filter((record) => record.name === definition.name);
  return byName.length === 1 ? byName[0].recordID : "";
}
