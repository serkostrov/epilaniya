"use client";

import { useEffect, useState } from "react";
import { Temporal } from "@js-temporal/polyfill";
import { ChevronDown, Plus } from "lucide-react";
import useSWR from "swr";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { ErrorState } from "@/components/shared/async-state";
import { money } from "@/lib/format";
import { loadDailyCash, loadDailySales } from "./daily-cash";
import { canReadFinanceOverview } from "@/features/finance/finance-access";

export type SaleKind = "retail" | "package" | "certificate";

function Metric({
  label,
  amount,
  unavailable,
}: {
  label: string;
  amount?: string;
  unavailable?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-6 py-1.5 text-sm">
      <dt className="text-muted-foreground" title={unavailable}>
        {label}
      </dt>
      <dd className="shrink-0 font-medium tabular-nums" title={unavailable}>
        {amount === undefined ? "—" : money(amount)}
      </dd>
    </div>
  );
}

export function CalendarDayFinance({
  branchId,
  timeZone,
  onSale,
}: {
  branchId: string;
  timeZone: string;
  onSale: (kind: SaleKind) => void;
}) {
  const { identity, networkId, schema } = useWorkspace();
  const [date, setDate] = useState(() =>
    Temporal.Now.plainDateISO(timeZone).toString(),
  );
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const refreshDate = () =>
      setDate(Temporal.Now.plainDateISO(timeZone).toString());
    refreshDate();
    const timer = window.setInterval(refreshDate, 30_000);
    return () => window.clearInterval(timer);
  }, [timeZone]);
  const readable = schema.permissions.readableModules;
  const canReadCash =
    canReadFinanceOverview(schema.actor) &&
    ["money_movements", "cash_accounts"].every((handle) =>
      schema.modules.some((module) => module.handle === handle),
    ) &&
    (!readable ||
      ["money_movements", "cash_accounts"].every((handle) =>
        readable.includes(handle),
      ));
  const canReadSales =
    canReadFinanceOverview(schema.actor) &&
    ["sales", "sale_items"].every((handle) =>
      schema.modules.some((module) => module.handle === handle),
    ) &&
    (!readable ||
      ["sales", "sale_items"].every((handle) => readable.includes(handle)));
  const canSale = schema.permissions.actions.includes("WF-08");
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    date,
    timeZone,
  ]);
  const cash = useSWR(
    canReadCash && branchId ? (["calendar-day-cash", scope] as const) : null,
    ([, requestScope]: readonly [string, string]) =>
      loadDailyCash(requestScope),
    { keepPreviousData: false, refreshInterval: 30_000 },
  );
  const sales = useSWR(
    open && canReadSales && branchId
      ? (["calendar-day-sales", scope] as const)
      : null,
    ([, requestScope]: readonly [string, string]) =>
      loadDailySales(requestScope),
    { keepPreviousData: false, refreshInterval: 60_000 },
  );
  if (!canReadCash && !canSale) return null;
  const currentCash = cash.data?.scope === scope ? cash.data : undefined;
  const currentSales = sales.data?.scope === scope ? sales.data : undefined;
  return (
    <div
      className="calendar-day-finance"
      aria-label="Продажи и деньги за сегодня"
    >
      {canSale && branchId ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Новая продажа"
              title="Новая продажа"
            >
              <Plus aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-44">
            <DropdownMenuLabel>Продажа</DropdownMenuLabel>
            <DropdownMenuGroup>
              <DropdownMenuItem onSelect={() => onSale("retail")}>
                Товар
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onSale("package")}>
                Абонемент
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onSale("certificate")}>
                Сертификат
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {canReadCash && branchId ? (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              aria-label={`Поступления за сегодня за вычетом возвратов: ${currentCash ? money(currentCash.netMinor) : cash.error ? "ошибка загрузки" : "загрузка"}`}
              aria-expanded={open}
              className="tabular-nums"
            >
              {currentCash
                ? money(currentCash.netMinor)
                : cash.error
                  ? "—"
                  : "…"}
              <ChevronDown data-icon="inline-end" aria-hidden="true" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="w-[min(22rem,calc(100vw-2rem))] p-4"
          >
            <div className="flex items-baseline justify-between gap-4">
              <PopoverTitle className="whitespace-nowrap">
                Сегодня, {date.split("-").reverse().join(".")}
              </PopoverTitle>
              {currentCash ? (
                <span
                  className="text-right text-xs text-muted-foreground tabular-nums"
                  title="Уникальные клиенты, указанные в поступлениях за этот день"
                >
                  Клиентов с оплатой: {currentCash.payingClients}
                </span>
              ) : null}
            </div>
            {cash.error ? (
              <ErrorState
                error={cash.error.message}
                onRetry={() => void cash.mutate()}
              />
            ) : !currentCash ? (
              <span role="status" className="text-sm text-muted-foreground">
                Загружаем данные…
              </span>
            ) : (
              <dl>
                <Metric
                  label="Поступления в кассы"
                  amount={currentCash.receiptsMinor}
                />
                <Metric
                  label="Наличные, с учётом возвратов"
                  amount={currentCash.cashNetMinor}
                />
                <Metric
                  label="Безналичные, с учётом возвратов"
                  amount={currentCash.noncashNetMinor}
                />
                {currentCash.unclassifiedNetMinor !== "0" ? (
                  <Metric
                    label="Другой тип кассы"
                    amount={currentCash.unclassifiedNetMinor}
                  />
                ) : null}
                <Metric label="Возвраты" amount={currentCash.refundsMinor} />
                <Separator className="my-2" />
                <Metric
                  label="Выполнено на сумму"
                  unavailable="Стоимость оказанных услуг требует отдельного расчёта по фактам оказания и правилам учёта."
                />
                <Metric
                  label="Записей на сумму"
                  unavailable="Стоимость записей не является денежным поступлением; готовой дневной сводки в API нет."
                />
                <Metric
                  label="Лояльность на сумму"
                  unavailable="Правило денежной оценки лояльности не настроено в текущем контракте."
                />
                {canReadSales ? (
                  sales.error ? (
                    <ErrorState
                      error={sales.error.message}
                      onRetry={() => void sales.mutate()}
                    />
                  ) : currentSales ? (
                    <>
                      <Metric
                        label="Товаров продано на сумму"
                        amount={currentSales.retailMinor}
                      />
                      <Metric
                        label="Абонементов продано на сумму"
                        amount={currentSales.packageMinor}
                      />
                      <Metric
                        label="Сертификатов продано на сумму"
                        amount={currentSales.certificateMinor}
                      />
                      <Metric
                        label="Все продажи на сумму"
                        amount={currentSales.soldMinor}
                      />
                    </>
                  ) : (
                    <span
                      role="status"
                      className="text-sm text-muted-foreground"
                    >
                      Загружаем продажи…
                    </span>
                  )
                ) : (
                  <Metric
                    label="Товаров продано на сумму"
                    unavailable="Нет доступа к продажам и позициям продаж."
                  />
                )}
                <Separator className="my-2" />
                <div className="flex items-baseline justify-between gap-6 py-2 font-semibold">
                  <dt>Итог за день</dt>
                  <dd className="tabular-nums">
                    {money(currentCash.netMinor)}
                  </dd>
                </div>
              </dl>
            )}
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );
}
