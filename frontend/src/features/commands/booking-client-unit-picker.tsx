"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import useSWR from "swr";
import { ChevronsUpDown } from "lucide-react";
import {
  loadEligibleUnits,
  currentUnitOptions,
} from "./booking-client-unit-options";
import { localToInstant } from "@/features/commands/schema-model";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { Button } from "@/components/ui/button";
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

/** Controlled WF-04 item picker. Its parent owns the field label and error. */
export type BookingClientUnitPickerProps = {
  clientId: string;
  branchId: string;
  serviceId: string;
  /** WF-04 form's local datetime value, in the selected branch's timezone. */
  startsAt: string;
  value: string;
  onChange: (unitId: string) => void;
  disabled?: boolean;
  id?: string;
  invalid?: boolean;
};

export function BookingClientUnitPicker({
  clientId,
  branchId,
  serviceId,
  startsAt,
  value,
  onChange,
  disabled = false,
  id,
  invalid = false,
}: BookingClientUnitPickerProps) {
  const { identity, networkId, branches, schema } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [freshScope, setFreshScope] = useState("");
  const branch = branches.find((item) => item.recordID === branchId);
  const timeZone = typeof branch?.timezone === "string" ? branch.timezone : "";
  let startMs = Number.NaN;
  if (startsAt && timeZone) {
    try {
      startMs = Date.parse(localToInstant(startsAt, timeZone));
    } catch {
      // The form owns validation of a missing or ambiguous local datetime.
    }
  }
  const canRead = ["client_products", "client_product_units"].every(
    (module) =>
      schema.modules.some((item) => item.handle === module) &&
      (!schema.permissions.readableModules ||
        schema.permissions.readableModules.includes(module)),
  );
  const canReadSources =
    schema.modules.some((item) => item.handle === "source_package_snapshots") &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes("source_package_snapshots"));
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    schema.actor.id,
    schema.actor.superuser,
    schema.actor.employeeId,
    [...schema.actor.roles].sort(),
    [...schema.actor.branches].sort(),
    clientId,
    branchId,
    serviceId,
    startsAt,
    timeZone,
    schema.permissions.readableModules,
    canRead,
    canReadSources,
  ]);
  const previousScope = useRef(scope);
  const currentScope = useRef(scope);
  useLayoutEffect(() => {
    currentScope.current = scope;
  }, [scope]);
  const ready = Boolean(
    clientId && branchId && serviceId && timeZone && Number.isFinite(startMs),
  );
  const result = useSWR(
    ready && canRead ? ["booking-client-unit", scope] : null,
    async () => ({
      scope,
      units: await loadEligibleUnits({
        networkId,
        clientId,
        branchId,
        serviceId,
        startMs,
        canReadSources,
      }),
    }),
    { keepPreviousData: false, revalidateOnFocus: true },
  );
  const units = currentUnitOptions(result.data, scope);
  const selected = units?.find((unit) => unit.unitId === value);

  // A selection from an earlier client, network, user, branch, service or date
  // must not be sent with the next WF-04 request.
  useEffect(() => {
    if (previousScope.current !== scope) {
      previousScope.current = scope;
      setFreshScope("");
      setOpen(false);
      if (value) onChange("");
    }
  }, [scope, value, onChange]);
  useEffect(() => {
    if (units && value && !units.some((unit) => unit.unitId === value))
      onChange("");
  }, [units, value, onChange]);

  const inactive = disabled || !ready || !canRead;
  function refreshOptions() {
    setFreshScope("");
    void result
      .mutate()
      .then((data) => {
        if (data?.scope === scope && currentScope.current === scope)
          setFreshScope(scope);
      })
      .catch(() => {
        /* SWR renders the error; previous options stay hidden. */
      });
  }
  const optionsReady =
    Boolean(units) &&
    freshScope === scope &&
    !result.isValidating &&
    !result.error;
  return (
    <div className="flex flex-col gap-2">
      <Popover
        open={open && !inactive}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) {
            refreshOptions();
          }
        }}
      >
        <PopoverTrigger asChild>
          <Button
            id={id}
            type="button"
            variant="outline"
            role="combobox"
            aria-haspopup="dialog"
            aria-expanded={open && !inactive}
            aria-label="Остаток абонемента или сертификата"
            aria-invalid={invalid}
            disabled={inactive}
            className="w-full justify-between"
          >
            <span className="truncate">
              {selected && !result.error
                ? `${selected.title} · ${selected.detail}`
                : "Не выбрано"}
            </span>
            <ChevronsUpDown aria-hidden="true" data-icon="inline-end" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          role="dialog"
          aria-label="Выбор остатка абонемента или сертификата"
          className="w-[min(420px,calc(100vw-2rem))] p-1"
          align="start"
        >
          <Command loop>
            <CommandInput
              placeholder="Найти абонемент или сертификат…"
              aria-label="Найти абонемент или сертификат"
            />
            <CommandList>
              {optionsReady && units?.length ? (
                <CommandEmpty>Ничего не найдено</CommandEmpty>
              ) : null}
              <CommandGroup>
                <CommandItem
                  value="__clear__"
                  onSelect={() => {
                    if (currentScope.current !== scope) return;
                    onChange("");
                    setOpen(false);
                  }}
                >
                  Не выбрано
                </CommandItem>
                {optionsReady
                  ? units?.map((unit) => (
                      <CommandItem
                        key={unit.unitId}
                        value={`${unit.title} ${unit.detail} ${unit.unitId}`}
                        data-checked={value === unit.unitId}
                        onSelect={() => {
                          if (
                            currentScope.current !== scope ||
                            result.data?.scope !== scope ||
                            result.isValidating ||
                            result.error
                          )
                            return;
                          onChange(unit.unitId);
                          setOpen(false);
                        }}
                      >
                        <span className="min-w-0 truncate">{unit.title}</span>
                        <span className="text-muted-foreground">
                          {unit.detail}
                        </span>
                      </CommandItem>
                    ))
                  : null}
              </CommandGroup>
              {optionsReady && units?.length === 0 ? (
                <p className="p-3 text-sm text-muted-foreground">
                  У клиента нет доступных абонементов или сертификатов
                </p>
              ) : null}
            </CommandList>
            {result.error ? (
              <div role="alert" className="p-3 text-sm text-destructive">
                Не удалось загрузить остатки.
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={refreshOptions}
                >
                  Повторить
                </Button>
              </div>
            ) : !optionsReady ? (
              <p role="status" className="p-3 text-sm text-muted-foreground">
                Проверяем остатки…
              </p>
            ) : null}
          </Command>
        </PopoverContent>
      </Popover>
      {!ready ? (
        <p className="text-sm text-muted-foreground">
          Выберите клиента, филиал, услугу и время
        </p>
      ) : !canRead ? (
        <p role="alert" className="text-sm text-destructive">
          Нет доступа к остаткам абонементов или сертификатов
        </p>
      ) : null}
    </div>
  );
}
