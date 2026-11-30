"use client";

import { useId } from "react";
import useSWR from "swr";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { minorToDecimal } from "@/lib/format";
import {
  currentTemplateSaleRecords,
  loadTemplateSaleRecords,
  selectedTemplateSalePrice,
  type SaleTemplateKind,
} from "./template-sale-price-model";

export type TemplateSalePriceProps = {
  templateId: string;
  clientId: string;
  kind: SaleTemplateKind;
  branchId: string;
  quantity?: string;
  discountPercent?: string;
};
/** Display only: the domain prices the sale, and no manual unitPriceMinor is written. */
export function TemplateSalePrice({
  templateId,
  clientId,
  kind,
  branchId,
  quantity = "1",
  discountPercent,
}: TemplateSalePriceProps) {
  const id = useId();
  const { identity, networkId, schema, branches } = useWorkspace();
  const canRead = ["product_templates", "clients"].every(
    (module) =>
      schema.modules.some((item) => item.handle === module) &&
      (!schema.permissions.readableModules ||
        schema.permissions.readableModules.includes(module)),
  );
  const branch = branches.find(
    (item) => item.recordID === branchId && item.network_id === networkId,
  );
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    branch?.revision,
    schema.actor,
    schema.permissions,
    templateId,
    clientId,
    kind,
  ]);
  const context = { scope, networkId, branchId, templateId, clientId, kind };
  const ready = canRead && Boolean(branch && templateId && clientId);
  const result = useSWR(
    ready ? ["template-sale-price", scope] : null,
    () => loadTemplateSaleRecords(context),
    {
      keepPreviousData: false,
      revalidateOnMount: true,
      revalidateOnFocus: true,
    },
  );
  const records =
    result.error || result.isValidating
      ? undefined
      : currentTemplateSaleRecords(result.data, scope);
  let price: ReturnType<typeof selectedTemplateSalePrice> | undefined;
  let unitPrice = "";
  let error = result.error
    ? "Не удалось загрузить цену шаблона"
    : !canRead
      ? "Нет доступа к шаблону или клиенту"
      : branchId && !branch
        ? "Филиал недоступен"
        : "";
  if (records) {
    try {
      unitPrice = selectedTemplateSalePrice(records, context, "1", "0").price;
      price = selectedTemplateSalePrice(
        records,
        context,
        quantity,
        discountPercent,
      );
    } catch (failure) {
      error =
        failure instanceof Error
          ? failure.message
          : "Проверьте цену, количество и скидку";
    }
  }
  const placeholder =
    !templateId || !clientId
      ? "Выберите шаблон и клиента"
      : !branch
        ? "Выберите филиал"
        : result.isValidating
          ? "Загрузка…"
          : "";
  return (
    <FieldGroup className="gap-4">
      <Field data-invalid={Boolean(error)}>
        <FieldLabel htmlFor={`${id}-price`}>Цена, ₽</FieldLabel>
        <Input
          id={`${id}-price`}
          value={unitPrice}
          readOnly
          placeholder={placeholder}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${id}-price-error` : undefined}
        />
        {error ? (
          <FieldError id={`${id}-price-error`}>
            {error}
            {result.error ? (
              <Button
                type="button"
                variant="link"
                onClick={() => void result.mutate()}
              >
                Повторить
              </Button>
            ) : null}
          </FieldError>
        ) : null}
      </Field>
      <Field>
        <FieldLabel htmlFor={`${id}-total`}>Стоимость, ₽</FieldLabel>
        <Input
          id={`${id}-total`}
          value={price ? minorToDecimal(price.finalMinor) : ""}
          readOnly
        />
      </Field>
    </FieldGroup>
  );
}
