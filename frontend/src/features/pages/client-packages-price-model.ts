import type { RecordData } from "@/lib/types";
import { minorToDecimal } from "@/lib/format";
import { percentToBps } from "@/features/finance/visit-payment-price-model";
import { serviceAmount } from "@/features/finance/visit-payment-plan";

export type PackageSalePrice = {
  templateId: string;
  templateRevision: number;
  priceMinor: string;
  price: string;
  discountBps: string;
  discountPercent: string;
  finalMinor: string;
};

export type TemplateSalePrice = PackageSalePrice & {
  kind: "package" | "certificate";
};

/** Price comes from the selected template; an explicit percentage alone changes it. */
export function packageSalePrice(
  template: RecordData,
  client: RecordData,
  networkId: string,
  branchId: string,
  discountPercent?: string,
): PackageSalePrice {
  if (template.kind !== "package")
    throw new Error("Выберите шаблон абонемента");
  return templateSalePrice(
    template,
    client,
    networkId,
    branchId,
    discountPercent,
  );
}

/** Shared display model for packages and certificates; the domain still prices the sale. */
export function templateSalePrice(
  template: RecordData,
  client: RecordData,
  networkId: string,
  branchId: string,
  discountPercent?: string,
): TemplateSalePrice {
  if (
    template.module !== "product_templates" ||
    template.network_id !== networkId ||
    !["package", "certificate"].includes(String(template.kind)) ||
    template.active !== true ||
    !Number.isSafeInteger(template.revision) ||
    template.revision < 1 ||
    !/^\d{1,15}$/.test(String(template.price_minor ?? "")) ||
    (Array.isArray(template.branch_ids) &&
      template.branch_ids.length > 0 &&
      !template.branch_ids.includes(branchId)) ||
    client.module !== "clients" ||
    client.network_id !== networkId ||
    client.active === false ||
    client.merged_into_id
  )
    throw new Error("Шаблон недоступен текущему клиенту или филиалу");
  const priceMinor = String(template.price_minor);
  const personal = String(client.personal_discount_bps ?? "0");
  if (!/^\d{1,5}$/.test(personal) || BigInt(personal) > 10000n)
    throw new Error("Скидка клиента требует проверки");
  const discountBps =
    discountPercent === undefined ? personal : percentToBps(discountPercent);
  const finalMinor = serviceAmount(priceMinor, "1", discountBps).toString();
  return {
    kind: template.kind as "package" | "certificate",
    templateId: template.recordID,
    templateRevision: template.revision,
    priceMinor,
    price: minorToDecimal(priceMinor),
    discountBps,
    discountPercent: minorToDecimal(discountBps)
      .replace(/\.00$/, "")
      .replace(/(\.\d)0$/, "$1"),
    finalMinor,
  };
}

export function templateSaleItem(price: TemplateSalePrice) {
  return {
    kind: price.kind,
    productTemplateId: price.templateId,
    quantity: "1",
    discountBps: price.discountBps,
  };
}

/** Do not send the template price as a manual override or silently force zero discount. */
export function packageSaleItem(price: PackageSalePrice) {
  return {
    kind: "package",
    productTemplateId: price.templateId,
    quantity: "1",
    discountBps: price.discountBps,
  };
}
