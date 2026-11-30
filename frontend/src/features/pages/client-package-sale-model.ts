import type { RecordData } from "@/lib/types";
import type { Draft } from "@/features/commands/schema-model";

export type ClientTemplateKind = "package" | "certificate";
export type ClientPackageSaleContext = {
  userId: string;
  networkId: string;
  branchId: string;
  clientId: string;
  kind: ClientTemplateKind;
};

export function clientPackageSaleInitial(
  client: RecordData,
  context: ClientPackageSaleContext,
): Draft {
  if (
    client.module !== "clients" ||
    client.recordID !== context.clientId ||
    client.network_id !== context.networkId ||
    client.active === false ||
    client.merged_into_id ||
    !Number.isSafeInteger(client.revision) ||
    client.revision < 1
  )
    throw new Error("Карточка клиента недоступна для продажи");
  const discount = String(client.personal_discount_bps ?? "0");
  if (!/^\d{1,5}$/.test(discount) || BigInt(discount) > 10000n)
    throw new Error("Скидка клиента требует проверки");
  return {
    clientId: context.clientId,
    ...(context.branchId ? { branchId: context.branchId } : {}),
    ...(typeof client.first_source_id === "string" &&
    /^[1-9]\d*$/.test(client.first_source_id)
      ? { sourceId: client.first_source_id }
      : {}),
    items: [{ kind: context.kind, quantity: "1", discountBps: discount }],
  };
}
