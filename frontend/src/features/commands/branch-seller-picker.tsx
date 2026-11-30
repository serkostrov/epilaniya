"use client";

import { useEffect, useId, useRef } from "react";
import useSWR from "swr";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { Button } from "@/components/ui/button";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  branchSellerDefault,
  currentBranchSellers,
  loadBranchSellers,
} from "./branch-seller-model";

export type BranchSellerPickerProps = {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  id?: string;
  disabled?: boolean;
  branchId: string;
  preferredEmployeeId?: string;
};
export function BranchSellerPicker({
  value,
  onChange,
  label = "Продавец",
  id: suppliedId,
  disabled = false,
  branchId,
  preferredEmployeeId,
}: BranchSellerPickerProps) {
  const generatedId = useId(),
    id = suppliedId ?? generatedId;
  const { identity, networkId, schema, branches } = useWorkspace();
  const branch = branches.find(
    (item) => item.recordID === branchId && item.network_id === networkId,
  );
  const timeZone = typeof branch?.timezone === "string" ? branch.timezone : "";
  const canRead = ["employee_branches", "employees"].every(
    (module) =>
      schema.modules.some((item) => item.handle === module) &&
      (!schema.permissions.readableModules ||
        schema.permissions.readableModules.includes(module)),
  );
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    branch?.revision,
    timeZone,
    schema.actor,
    schema.permissions,
  ]);
  const result = useSWR(
    canRead && branch && timeZone ? ["branch-sellers", scope] : null,
    () => loadBranchSellers({ scope, networkId, branchId, timeZone }),
    {
      keepPreviousData: false,
      revalidateOnMount: true,
      revalidateOnFocus: true,
    },
  );
  const current =
    result.error || result.isValidating
      ? undefined
      : currentBranchSellers(result.data, scope);
  const options = current?.options ?? [];
  const preferred = preferredEmployeeId ?? schema.actor.employeeId;
  const defaultId = branchSellerDefault(
    value,
    options,
    preferred,
    Boolean(current),
    disabled,
  );
  const live = useRef({ scope, value, disabled });
  live.current = { scope, value, disabled };
  const proposed = useRef("");
  useEffect(() => {
    const proposal = JSON.stringify([scope, defaultId]);
    if (
      defaultId &&
      !live.current.disabled &&
      !live.current.value &&
      live.current.scope === scope &&
      proposed.current !== proposal
    ) {
      proposed.current = proposal;
      onChange(defaultId);
    }
  }, [scope, defaultId, onChange]);
  const ineligible = Boolean(
    value && current && !options.some((option) => option.id === value),
  );
  const error = !canRead
    ? "Нет доступа к сотрудникам филиала"
    : branchId && !branch
      ? "Филиал недоступен"
      : branch && !timeZone
        ? "Не задан часовой пояс филиала"
        : result.error
          ? "Не удалось проверить продавцов филиала"
          : ineligible
            ? "Выбранный продавец не работает в этом филиале. Выберите другого."
            : current && !options.length
              ? "Нет активных продавцов в филиале"
              : "";
  const locked = disabled || !current || !options.length;
  return (
    <Field data-invalid={Boolean(error)} data-disabled={locked}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <NativeSelect
        id={id}
        className="w-full"
        value={value}
        disabled={locked}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(event) => {
          const selected = event.target.value;
          if (
            !disabled &&
            current?.scope === scope &&
            options.some((option) => option.id === selected)
          )
            onChange(selected);
        }}
      >
        <NativeSelectOption value="" disabled>
          {!branch
            ? "Выберите филиал"
            : !current && !error
              ? "Загрузка…"
              : "Выберите продавца"}
        </NativeSelectOption>
        {value && !options.some((option) => option.id === value) ? (
          <NativeSelectOption value={value} disabled>
            {ineligible ? "Продавец недоступен" : "Проверяем продавца…"}
          </NativeSelectOption>
        ) : null}
        {options.map((option) => (
          <NativeSelectOption key={option.id} value={option.id}>
            {option.label}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {error ? (
        <FieldError id={`${id}-error`}>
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
  );
}
