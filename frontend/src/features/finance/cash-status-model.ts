import type { RecordData } from "@/lib/types";

export type CashSummary = {
  networkId: string;
  branchId: string | null;
  total_minor: string;
  accounts: { accountId: string; branchId: string; balance_minor: string }[];
};
const integer = (value: unknown): value is string =>
  typeof value === "string" && /^-?\d+$/.test(value);

export function joinCashSummary(
  summary: CashSummary,
  records: RecordData[],
  networkId: string,
  branchId: string,
  allowedBranches: Set<string>,
  complete: boolean,
) {
  if (
    !summary ||
    summary.networkId !== networkId ||
    summary.branchId !== (branchId || null) ||
    !integer(summary.total_minor) ||
    !Array.isArray(summary.accounts)
  )
    throw new Error("Не удалось подтвердить состав и остатки касс.");
  const balances = new Map<
    string,
    { branchId: string; balance_minor: string }
  >();
  let total = 0n;
  for (const account of summary.accounts) {
    if (
      !account ||
      !account.accountId ||
      !allowedBranches.has(account.branchId) ||
      (branchId && account.branchId !== branchId) ||
      !integer(account.balance_minor) ||
      balances.has(account.accountId)
    )
      throw new Error("Не удалось подтвердить филиал или остаток кассы.");
    balances.set(account.accountId, account);
    total += BigInt(account.balance_minor);
  }
  if (total !== BigInt(summary.total_minor))
    throw new Error("Общий остаток не совпадает с остатками касс.");
  for (const record of records) {
    const account = balances.get(record.recordID);
    if (!account || account.branchId !== String(record.branch_id ?? ""))
      throw new Error("Список касс и остатки не совпадают. Обновите данные.");
  }
  if (complete && records.length !== balances.size)
    throw new Error("Список касс и остатки не совпадают. Обновите данные.");
  return balances;
}
