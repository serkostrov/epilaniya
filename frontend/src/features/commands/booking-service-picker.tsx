"use client";

import { useId, useState, type ReactNode } from "react";
import { Check, ChevronDown, Plus, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldSet,
} from "@/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/shared/async-state";
import { ReferenceLabel } from "@/features/records/reference-picker";
import { money } from "@/lib/format";
import type { Draft } from "./schema-model";
import { useBookingCatalog } from "./use-booking-duration";
import {
  filterBookingServices,
  toggleBookingService,
  type BookingService,
} from "./booking-services-model";

type PickerProps = {
  items: Draft[];
  onChange: (items: Draft[]) => void;
  branchId: string;
  employeeId: string;
  disabled?: boolean;
  error?: string;
  maxItems: number;
  disabledReason?: string;
  automaticResource?: boolean;
  selectedTerms?: (item: Draft, service?: BookingService) => ReactNode;
  employeeLabel?: ReactNode;
  renderSections?: (selection: ReactNode, catalog: ReactNode) => ReactNode;
  renderItem: (
    item: Draft,
    index: number,
    service?: BookingService,
  ) => ReactNode;
};

export function BookingServicePicker(props: PickerProps) {
  const result = useBookingCatalog(props.branchId, props.employeeId);
  const catalog = result.catalog;
  const scope = result.scope;
  return (
    <BookingServicePickerView
      key={scope}
      {...props}
      services={catalog?.services ?? []}
      popular={catalog?.popular ?? []}
      loading={result.loading}
      catalogError={result.error}
      catalogNotice={result.notice}
      onRetry={() => void result.mutate()}
      unavailableService={(serviceId) => (
        <ReferenceLabel module="services" value={serviceId} />
      )}
    />
  );
}

export type BookingServicePickerViewProps = Omit<
  PickerProps,
  "branchId" | "employeeId"
> & {
  services: BookingService[];
  popular: BookingService[];
  loading?: boolean;
  catalogError?: unknown;
  catalogNotice?: string;
  onRetry?: () => void;
  unavailableService?: (id: string) => ReactNode;
};

export function BookingServicePickerView({
  items,
  onChange,
  services,
  popular,
  loading,
  catalogError,
  catalogNotice,
  disabled,
  error,
  maxItems,
  renderItem,
  onRetry,
  unavailableService,
  disabledReason,
  selectedTerms,
  employeeLabel,
  renderSections,
  automaticResource = false,
}: BookingServicePickerViewProps) {
  const [query, setQuery] = useState("");
  const searchId = useId(),
    selectedId = useId();
  const selected = items.flatMap((item, index) =>
    item.serviceId ? [{ item, index }] : [],
  );
  const chosen = new Set(selected.map(({ item }) => String(item.serviceId)));
  const byId = new Map(services.map((service) => [service.id, service]));
  const filtered = filterBookingServices(services, query);
  const categories = new Map<string, BookingService[]>();
  for (const service of filtered)
    categories.set(service.category, [
      ...(categories.get(service.category) ?? []),
      service,
    ]);
  const catalogReady = !loading && !catalogError && !catalogNotice;
  const toggle = (serviceId: string) => {
    if (!disabled && catalogReady)
      onChange(toggleBookingService(items, serviceId, maxItems));
  };
  const option = (service: BookingService, compact = false) => (
    <Button
      key={service.id}
      type="button"
      variant={chosen.has(service.id) ? "secondary" : "outline"}
      aria-pressed={chosen.has(service.id)}
      aria-label={`${chosen.has(service.id) ? "Убрать" : "Добавить"} услугу: ${service.name}`}
      disabled={
        disabled || (!chosen.has(service.id) && selected.length >= maxItems)
      }
      className={
        compact
          ? "h-auto min-h-24 w-full items-start justify-start whitespace-normal p-3 text-left"
          : "h-auto w-full justify-start whitespace-normal p-3 text-left"
      }
      onClick={() => toggle(service.id)}
    >
      {chosen.has(service.id) ? (
        <Check aria-hidden="true" data-icon="inline-start" />
      ) : (
        <Plus aria-hidden="true" data-icon="inline-start" />
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="break-words">{service.name}</span>
        <ServiceTerms service={service} />
      </span>
    </Button>
  );
  const selection = selected.length ? (
    <section aria-labelledby={selectedId} className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <h3 id={selectedId} className="font-medium">
          Выбранные услуги
        </h3>
        <Badge variant="secondary">{selected.length}</Badge>
      </div>
      <ul className="flex flex-col gap-2">
        {selected.map(({ item, index }) => {
          const service = byId.get(String(item.serviceId));
          return (
            <li
              key={`${item.serviceId}:${index}`}
              className="relative min-w-0 rounded-lg border bg-background"
            >
              <details
                key={
                  service?.requiresResource && !automaticResource
                    ? "resource"
                    : "standard"
                }
                open={
                  Boolean(service?.requiresResource && !automaticResource) ||
                  Object.keys(item).some(
                    (name) =>
                      name !== "serviceId" &&
                      name !== "quantity" &&
                      name !== "visitItemId" &&
                      Boolean(item[name]),
                  )
                }
              >
                <summary className="flex cursor-pointer items-center gap-2 py-2 pl-3 pr-12 focus-visible:rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
                  <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
                  <span className="flex min-w-0 flex-1 flex-col gap-1 break-words font-medium">
                    {employeeLabel ? (
                      <span className="text-xs font-normal text-muted-foreground">
                        {employeeLabel}
                      </span>
                    ) : null}
                    {service?.name ??
                      unavailableService?.(String(item.serviceId)) ??
                      "Услуга недоступна"}
                  </span>
                  <div className="flex max-w-[45%] flex-col items-end gap-1 text-right">
                    {selectedTerms ? (
                      selectedTerms(item, service)
                    ) : service ? (
                      <ServiceTerms service={service} />
                    ) : catalogReady ? (
                      <span className="text-sm text-destructive">
                        Недоступна у выбранного сотрудника или в филиале
                      </span>
                    ) : null}
                    {item.quantity && String(item.quantity) !== "1" ? (
                      <span className="text-sm">
                        Количество: {String(item.quantity)}
                      </span>
                    ) : null}
                  </div>
                </summary>
                <FieldGroup className="gap-3 px-3 pb-3 pt-2">
                  {renderItem(item, index, service)}
                </FieldGroup>
              </details>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="absolute right-2 top-1"
                aria-label={`Удалить выбранную услугу ${index + 1}`}
                disabled={disabled || !catalogReady}
                onClick={() => {
                  if (!disabled && catalogReady)
                    onChange(items.filter((_, position) => position !== index));
                }}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  ) : null;
  const catalog = (
    <section
      aria-label="Каталог услуг"
      className="flex min-w-0 flex-col gap-3 rounded-lg bg-muted p-3"
    >
      <h3 className="font-medium">Услуги *</h3>
      <Field data-invalid={Boolean(error)} data-disabled={disabled}>
        <FieldLabel htmlFor={searchId} className="sr-only">
          Поиск по услугам
        </FieldLabel>
        <InputGroup>
          <InputGroupAddon>
            <Search aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            id={searchId}
            name="service-search"
            autoComplete="off"
            placeholder="Поиск по услугам…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            disabled={disabled}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? `${searchId}-error` : undefined}
          />
        </InputGroup>
        {error ? (
          <FieldError id={`${searchId}-error`}>{error}</FieldError>
        ) : null}
      </Field>
      {loading ? (
        <div
          role="status"
          aria-label="Загрузка услуг"
          className="flex flex-col gap-2"
        >
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : catalogError ? (
        <ErrorState
          title="Не удалось загрузить услуги"
          error={
            catalogError instanceof Error
              ? catalogError.message
              : "Не удалось получить каталог"
          }
          onRetry={onRetry}
        />
      ) : catalogNotice ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{catalogNotice}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : services.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Нет доступных услуг</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          {!query && popular.length ? (
            <section
              aria-label="Популярные услуги выбранного сотрудника"
              className="flex flex-col gap-3"
            >
              <h3 className="font-medium">
                Популярные у сотрудника за 90 дней
              </h3>
              <div className="grid gap-2 sm:grid-cols-3">
                {popular.map((service) => option(service, true))}
              </div>
            </section>
          ) : null}
          <details key={query ? "search" : "catalog"} open={Boolean(query)}>
            <summary className="cursor-pointer py-1 font-medium focus-visible:rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
              {query ? "Результаты поиска" : "Все услуги"}
            </summary>
            <div
              className="max-h-[42dvh] min-h-24 overflow-y-auto overscroll-contain pr-1"
              tabIndex={0}
              role="region"
              aria-label="Список услуг"
            >
              {filtered.length ? (
                [...categories.entries()].map(([category, group]) => (
                  <ServiceCategory
                    key={`${query ? "search" : "catalog"}:${category}`}
                    title={category}
                    services={group}
                    expanded={Boolean(query)}
                    renderOption={option}
                  />
                ))
              ) : (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>Услуги не найдены</EmptyTitle>
                  </EmptyHeader>
                </Empty>
              )}
            </div>
          </details>
        </>
      )}
    </section>
  );
  return (
    <FieldSet
      aria-label="Услуги"
      disabled={disabled}
      data-invalid={Boolean(error)}
      className="min-w-0 gap-4"
      title={disabled ? disabledReason : undefined}
    >
      {renderSections ? (
        renderSections(selection, catalog)
      ) : (
        <>
          {selection}
          {catalog}
        </>
      )}
    </FieldSet>
  );
}

function ServiceCategory({
  title,
  services,
  expanded,
  renderOption,
}: {
  title: string;
  services: BookingService[];
  expanded: boolean;
  renderOption: (service: BookingService) => ReactNode;
}) {
  return (
    <details open={expanded || undefined} className="mb-2 rounded-lg border">
      <summary className="flex cursor-pointer items-center gap-2 p-3 font-medium focus-visible:rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
        <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 break-words">{title}</span>
        <Badge variant="secondary">{services.length}</Badge>
      </summary>
      <ul className="flex flex-col gap-2 p-2 pt-0">
        {services.map((service) => (
          <li
            key={service.id}
            className="[content-visibility:auto] [contain-intrinsic-size:auto_64px]"
          >
            {renderOption(service)}
          </li>
        ))}
      </ul>
    </details>
  );
}

function ServiceTerms({ service }: { service: BookingService }) {
  return (
    <span className="text-sm tabular-nums text-muted-foreground">
      {service.durationMinutes
        ? `${service.durationMinutes} мин`
        : "Длительность —"}{" "}
      · {money(service.priceMinor)}
    </span>
  );
}
