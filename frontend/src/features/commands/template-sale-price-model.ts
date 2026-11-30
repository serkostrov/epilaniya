import { api } from "@/lib/api";
import type { RecordData } from "@/lib/types";
import { templateSalePrice } from "@/features/pages/client-packages-price-model";
import { serviceAmount } from "@/features/finance/visit-payment-plan";

export type SaleTemplateKind = "package" | "certificate";
export type TemplateSaleRecords = {
  scope: string;
  template: RecordData;
  client: RecordData;
};
export type TemplateSaleReadContext = {
  scope: string;
  networkId: string;
  branchId: string;
  templateId: string;
  clientId: string;
  kind: SaleTemplateKind;
};
export async function loadTemplateSaleRecords(
  context: TemplateSaleReadContext,
  read: typeof api = api,
): Promise<TemplateSaleRecords> {
  const [template, client] = await Promise.all([
    read<RecordData>(
      `/v1/records/product_templates/${context.templateId}?networkId=${context.networkId}`,
    ),
    read<RecordData>(
      `/v1/records/clients/${context.clientId}?networkId=${context.networkId}`,
    ),
  ]);
  if (
    template.recordID !== context.templateId ||
    template.kind !== context.kind ||
    client.recordID !== context.clientId ||
    !Number.isSafeInteger(client.revision) ||
    client.revision < 1
  )
    throw new Error("Не удалось подтвердить выбранный шаблон и клиента");
  templateSalePrice(template, client, context.networkId, context.branchId);
  return { scope: context.scope, template, client };
}
export function currentTemplateSaleRecords(
  result: TemplateSaleRecords | undefined,
  scope: string,
) {
  return result?.scope === scope ? result : undefined;
}
export function selectedTemplateSalePrice(
  result: TemplateSaleRecords,
  context: Pick<
    TemplateSaleReadContext,
    "networkId" | "branchId" | "kind" | "templateId" | "clientId"
  >,
  quantity = "1",
  discountPercent?: string,
) {
  if (
    result.template.recordID !== context.templateId ||
    result.template.kind !== context.kind ||
    result.client.recordID !== context.clientId
  )
    throw new Error("Выбран другой шаблон или клиент");
  const price = templateSalePrice(
    result.template,
    result.client,
    context.networkId,
    context.branchId,
    discountPercent,
  );
  return {
    ...price,
    finalMinor: serviceAmount(
      price.priceMinor,
      quantity.replace(",", "."),
      price.discountBps,
    ).toString(),
  };
}
