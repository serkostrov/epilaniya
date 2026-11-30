"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import useSWR from "swr";
import { ChevronsUpDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { localToInstant } from "@/features/commands/schema-model";
import {
  loadPackageUnits,
  currentPackageOptions,
} from "@/features/commands/booking-client-unit-options";
import {
  packageProcedureBalance,
  procedureQuantityLabel,
  procedureQuantityUnits,
} from "./package-procedure-balance";

import {
  packageUnitsForService,
  packageVisitAutoSelections,
  type PackageVisitLine,
} from "./package-visit-selection";

type Patch = {
  clientProductUnitId?: string;
  packageReady?: boolean;
  packageAvailableQuantity?: string;
};
type Props = {
  prefix: string;
  index: number;
  lineKey: string;
  serviceTitle: string;
  clientId: string;
  branchId: string;
  startsLocal: string;
  unitId: string;
  serviceId: string;
  verified: boolean;
  availableQuantity?: string;
  lines: readonly PackageVisitLine[];
  disabled: boolean;
  onChange: (patch: Patch) => void;
};
export function PackageServiceFields({
  prefix,
  index,
  lineKey,
  serviceTitle,
  clientId,
  branchId,
  startsLocal,
  unitId,
  serviceId,
  verified,
  availableQuantity,
  lines,
  disabled,
  onChange,
}: Props) {
  const { identity, networkId, branches, schema } = useWorkspace();
  const timeZone = String(
    branches.find((branch) => branch.recordID === branchId)?.timezone ?? "",
  );
  let startMs = NaN;
  try {
    if (timeZone && startsLocal)
      startMs = Date.parse(localToInstant(startsLocal, timeZone));
  } catch {
    /* The visit owns its civil datetime. */
  }
  const canRead = ["client_products", "client_product_units", "services"].every(
    (handle) =>
      schema.permissions.readableModules?.includes(handle) &&
      schema.modules.some((module) => module.handle === handle),
  );
  const canReadSources = Boolean(
    schema.permissions.readableModules?.includes("source_package_snapshots"),
  );
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    clientId,
    branchId,
    startsLocal,
    timeZone,
    schema.actor,
    schema.permissions,
  ]);
  const currentScope = useRef(scope),
    previousScope = useRef(scope);
  useLayoutEffect(() => {
    currentScope.current = scope;
  }, [scope]);
  const [open, setOpen] = useState(false),
    [freshScope, setFreshScope] = useState("");
  const ready = Boolean(
    clientId && branchId && Number.isFinite(startMs) && canRead,
  );
  const result = useSWR(
    ready ? ["package-service-fields", scope] : null,
    async () => ({
      scope,
      units: await loadPackageUnits({
        networkId,
        clientId,
        branchId,
        startMs,
        canReadSources,
      }),
    }),
  );
  const allUnits = currentPackageOptions(result.data, scope);
  const units = allUnits
    ? packageUnitsForService(allUnits, serviceId)
    : undefined;
  const selected = units?.find((unit) => unit.unitId === unitId);
  const valid = Boolean(
    selected?.services.some((service) => service.serviceId === serviceId) &&
    !result.error &&
    !result.isValidating,
  );
  let balance: ReturnType<typeof packageProcedureBalance> | undefined;
  let balanceError = "";
  if (selected && valid) {
    try {
      balance = packageProcedureBalance(
        selected.unitId,
        selected.remainingQuantity,
        lines,
      );
      if (balance.after < 0n)
        balanceError = "Недостаточно процедур для всех выбранных услуг";
    } catch (error) {
      balanceError =
        error instanceof Error ? error.message : "Проверьте количество";
    }
  }
  useEffect(() => {
    if (previousScope.current !== scope) {
      previousScope.current = scope;
      setOpen(false);
      setFreshScope("");
      onChange({
        clientProductUnitId: "",
        packageReady: false,
        packageAvailableQuantity: undefined,
      });
    }
  }, [scope, onChange]);
  useEffect(() => {
    const available = valid ? selected?.remainingQuantity : undefined;
    if (!disabled && (verified !== valid || availableQuantity !== available))
      onChange({ packageReady: valid, packageAvailableQuantity: available });
    if (
      !disabled &&
      units &&
      unitId &&
      (!selected ||
        (Boolean(serviceId) &&
          !selected.services.some(
            (service) => service.serviceId === serviceId,
          )))
    ) {
      onChange({
        clientProductUnitId: "",
        packageReady: false,
        packageAvailableQuantity: undefined,
      });
    }
  }, [
    disabled,
    verified,
    valid,
    units,
    unitId,
    serviceId,
    selected,
    availableQuantity,
    onChange,
  ]);
  useEffect(() => {
    if (
      disabled ||
      unitId ||
      !allUnits ||
      result.error ||
      result.isValidating ||
      currentScope.current !== scope
    )
      return;
    const unit = packageVisitAutoSelections(lines, allUnits).get(lineKey);
    if (unit)
      onChange({
        clientProductUnitId: unit.unitId,
        packageAvailableQuantity: unit.remainingQuantity,
        packageReady: true,
      });
  }, [
    disabled,
    unitId,
    allUnits,
    result.error,
    result.isValidating,
    scope,
    lines,
    lineKey,
    onChange,
  ]);
  const optionsReady =
    freshScope === scope &&
    Boolean(units) &&
    !result.isValidating &&
    !result.error;
  function refresh() {
    setFreshScope("");
    void result
      .mutate()
      .then((data) => {
        if (data?.scope === scope && currentScope.current === scope)
          setFreshScope(scope);
      })
      .catch(() => {});
  }
  function choose(nextUnitId: string) {
    if (currentScope.current !== scope || !optionsReady || disabled) return;
    const unit = units?.find((option) => option.unitId === nextUnitId);
    onChange({
      clientProductUnitId: unit?.unitId ?? "",
      packageReady: Boolean(unit),
      packageAvailableQuantity: unit?.remainingQuantity,
    });
    setOpen(false);
  }
  return (
    <>
      <Field>
        <FieldLabel htmlFor={`${prefix}-service`}>
          Услуга {index + 1}
        </FieldLabel>
        <Input
          id={`${prefix}-service`}
          value={serviceTitle || serviceId}
          readOnly
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${prefix}-product`}>Абонемент</FieldLabel>
        <Popover
          open={open && !disabled && ready}
          onOpenChange={(next) => {
            setOpen(next);
            if (next) refresh();
          }}
        >
          <PopoverTrigger asChild>
            <Button
              id={`${prefix}-product`}
              type="button"
              variant="outline"
              role="combobox"
              aria-label="Абонемент"
              aria-expanded={open && !disabled && ready}
              aria-haspopup="dialog"
              disabled={disabled || !ready}
              className="h-auto min-h-9 w-full justify-between text-left"
            >
              <span className="min-w-0 whitespace-normal">
                {selected && !result.error
                  ? `${selected.title} · ${selected.detail}`
                  : "Выберите абонемент"}
              </span>
              <ChevronsUpDown aria-hidden="true" data-icon="inline-end" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            role="dialog"
            aria-label="Выбор абонемента"
            align="start"
            className="w-[min(520px,calc(100vw-2rem))] p-1"
          >
            <Command loop>
              <CommandInput
                placeholder="Найти абонемент…"
                aria-label="Найти абонемент"
              />
              <CommandList>
                {optionsReady && units?.length ? (
                  <CommandEmpty>Ничего не найдено</CommandEmpty>
                ) : null}
                <CommandGroup>
                  {optionsReady ? (
                    <CommandItem value="__clear__" onSelect={() => choose("")}>
                      Не выбрано
                    </CommandItem>
                  ) : null}
                  {optionsReady
                    ? units?.map((unit) => (
                        <CommandItem
                          key={unit.unitId}
                          value={`${unit.title} ${unit.detail} ${unit.unitId}`}
                          onSelect={() => choose(unit.unitId)}
                          className="items-start whitespace-normal"
                        >
                          <span>
                            {unit.title}
                            <span className="block text-muted-foreground">
                              {unit.detail}
                            </span>
                          </span>
                        </CommandItem>
                      ))
                    : null}
                </CommandGroup>
                {result.error ? (
                  <p
                    role="alert"
                    className="px-3 py-2 text-sm text-destructive"
                  >
                    Не удалось загрузить абонементы
                  </p>
                ) : !optionsReady ? (
                  <p role="status" className="px-3 py-2 text-sm">
                    Загружаем абонементы…
                  </p>
                ) : !units?.length ? (
                  <p role="status" className="px-3 py-2 text-sm">
                    Нет доступного абонемента для этой услуги
                  </p>
                ) : null}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
      </Field>
      {selected && valid ? (
        <>
          <Field>
            <FieldLabel htmlFor={`${prefix}-available`}>
              Доступно процедур
            </FieldLabel>
            <Input
              id={`${prefix}-available`}
              value={procedureQuantityLabel(
                procedureQuantityUnits(selected.remainingQuantity, true),
              )}
              readOnly
            />
          </Field>
          <Field data-invalid={Boolean(balanceError) || undefined}>
            <FieldLabel htmlFor={`${prefix}-after`}>После списания</FieldLabel>
            <Input
              id={`${prefix}-after`}
              value={
                balance && balance.after >= 0n
                  ? procedureQuantityLabel(balance.after)
                  : "—"
              }
              readOnly
              aria-invalid={Boolean(balanceError) || undefined}
            />
          </Field>
          {balanceError ? (
            <p role="alert" className="text-sm text-destructive">
              {balanceError}
            </p>
          ) : null}
        </>
      ) : null}
      {result.error ? (
        <p role="alert" className="text-sm text-destructive">
          Не удалось проверить состав абонемента
        </p>
      ) : null}
    </>
  );
}
