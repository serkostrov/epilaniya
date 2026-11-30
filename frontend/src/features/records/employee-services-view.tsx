"use client";

import { useId, useState } from "react";
import { LoaderCircle, Minus, Search } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Field,
  FieldContent,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Separator } from "@/components/ui/separator";
import { money } from "@/lib/format";
import {
  employeeServiceCategoryState,
  employeeServicesDelta,
  filterEmployeeServices,
  groupEmployeeServices,
  toggleEmployeeServiceCategory,
  type EmployeeServicesFilter,
  type EmployeeServicesSnapshot,
} from "./employee-services-model";

export type EmployeeServicesPhase =
  "ready" | "saving" | "unknown" | "rejected" | "blocked";

export type EmployeeServicesNotice = {
  kind: "error" | "conflict" | "success";
  message: string;
};

export type EmployeeServicesViewProps = {
  snapshot: EmployeeServicesSnapshot;
  selectedIds: ReadonlySet<string>;
  onSelectionChange: (ids: Set<string>) => void;
  canManage: boolean;
  phase: EmployeeServicesPhase;
  notice?: EmployeeServicesNotice | null;
  onSave: () => void;
  onCancel: () => void;
  onRefresh: () => void;
};

export function EmployeeServicesView({
  snapshot,
  selectedIds,
  onSelectionChange,
  canManage,
  phase,
  notice,
  onSave,
  onCancel,
  onRefresh,
}: EmployeeServicesViewProps) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<EmployeeServicesFilter>("all");
  const filtered = filterEmployeeServices(
    snapshot.services,
    selectedIds,
    query,
    filter,
  );
  const groups = groupEmployeeServices(filtered);
  const delta = employeeServicesDelta(snapshot, selectedIds);
  const dirty = delta.added > 0 || delta.removed > 0;
  const disabled = !canManage || phase !== "ready";
  const limited = Boolean(query.trim()) || filter !== "all";

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <FieldGroup className="gap-3">
        <Field>
          <FieldLabel htmlFor={`${id}-search`} className="sr-only">
            Поиск по названию услуги или категории
          </FieldLabel>
          <InputGroup>
            <InputGroupAddon>
              <Search aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              id={`${id}-search`}
              name="employee-service-search"
              autoComplete="off"
              placeholder="Название услуги или категория…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </InputGroup>
        </Field>
        <Field>
          <FieldLabel id={`${id}-filter`} className="sr-only">
            Назначение услуг
          </FieldLabel>
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={filter}
            aria-labelledby={`${id}-filter`}
            onValueChange={(value) => {
              if (
                value === "all" ||
                value === "assigned" ||
                value === "unassigned"
              )
                setFilter(value);
            }}
            className="max-w-full flex-wrap"
          >
            <ToggleGroupItem value="all">Все</ToggleGroupItem>
            <ToggleGroupItem value="assigned">Назначенные</ToggleGroupItem>
            <ToggleGroupItem value="unassigned">Неназначенные</ToggleGroupItem>
          </ToggleGroup>
        </Field>
      </FieldGroup>

      {notice ? (
        notice.kind === "success" ? (
          <p role="status" aria-live="polite" className="text-sm">
            {notice.message}
          </p>
        ) : (
          <Alert variant={notice.kind === "error" ? "destructive" : "default"}>
            <AlertTitle>
              {phase === "unknown"
                ? "Итог сохранения неизвестен"
                : notice.kind === "conflict"
                  ? "Назначения услуг изменились"
                  : "Не удалось сохранить услуги"}
            </AlertTitle>
            <AlertDescription className="flex flex-col gap-3">
              <p>{notice.message}</p>
              {phase === "rejected" || phase === "blocked" ? (
                <Button
                  type="button"
                  variant="outline"
                  className="self-start"
                  onClick={onRefresh}
                >
                  {phase === "rejected"
                    ? "Обновить список"
                    : "Проверить сохранённое действие"}
                </Button>
              ) : null}
            </AlertDescription>
          </Alert>
        )
      ) : null}

      {limited && canManage && snapshot.services.length > 0 ? (
        <Alert>
          <AlertTitle>
            Выбор категории изменит только показанные услуги
          </AlertTitle>
        </Alert>
      ) : null}

      <div
        className="max-h-[48dvh] min-h-24 overflow-y-auto overscroll-contain pb-2 pr-1"
        role="region"
        aria-label="Услуги выбранного филиала"
        tabIndex={0}
      >
        {groups.length ? (
          <div className="flex flex-col gap-3">
            {groups.map((group, index) => {
              const checked = employeeServiceCategoryState(
                group.services,
                selectedIds,
              );
              const categoryId = `${id}-category-${index}`;
              return (
                <FieldSet
                  key={group.category}
                  className="min-w-0 gap-2 rounded-lg border p-3"
                >
                  <FieldLegend variant="label" className="w-full">
                    <span className="flex min-w-0 items-center gap-3">
                      <EmployeeServicesCheckbox
                        id={categoryId}
                        checked={checked}
                        disabled={disabled}
                        aria-label={`Все показанные услуги категории «${group.category}»`}
                        onCheckedChange={(value) => {
                          if (!disabled)
                            onSelectionChange(
                              toggleEmployeeServiceCategory(
                                selectedIds,
                                group.services,
                                value === true,
                              ),
                            );
                        }}
                      />
                      <FieldLabel
                        htmlFor={categoryId}
                        className="min-w-0 flex-1 break-words"
                      >
                        {group.category}
                      </FieldLabel>
                      <Badge variant="secondary" className="tabular-nums">
                        {group.services.length}
                      </Badge>
                    </span>
                  </FieldLegend>
                  <FieldGroup className="gap-1">
                    {group.services.map((service) => (
                      <FieldLabel
                        key={service.serviceId}
                        htmlFor={`${id}-service-${service.serviceId}`}
                        className="min-w-0 [content-visibility:auto] [contain-intrinsic-size:auto_64px]"
                      >
                        <Field
                          orientation="horizontal"
                          data-disabled={disabled}
                        >
                          <EmployeeServicesCheckbox
                            id={`${id}-service-${service.serviceId}`}
                            aria-label={service.name}
                            checked={selectedIds.has(service.serviceId)}
                            disabled={disabled}
                            onCheckedChange={(value) => {
                              if (disabled) return;
                              const next = new Set(selectedIds);
                              if (value === true) next.add(service.serviceId);
                              else next.delete(service.serviceId);
                              onSelectionChange(next);
                            }}
                          />
                          <FieldContent className="min-w-0">
                            <span className="break-words">{service.name}</span>
                            <span className="text-sm tabular-nums text-muted-foreground">
                              {service.durationMinutes} мин ·{" "}
                              {money(service.priceMinor)}
                            </span>
                          </FieldContent>
                        </Field>
                      </FieldLabel>
                    ))}
                  </FieldGroup>
                </FieldSet>
              );
            })}
          </div>
        ) : (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                {snapshot.services.length
                  ? "Услуги не найдены"
                  : "В филиале нет доступных услуг"}
              </EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}

        {snapshot.unavailableAssignments.length ? (
          <section
            aria-labelledby={`${id}-unavailable`}
            className="mt-5 flex flex-col gap-3"
          >
            <h3 id={`${id}-unavailable`} className="font-medium">
              Недоступные назначения
            </h3>
            <ul className="flex flex-col gap-2">
              {snapshot.unavailableAssignments.map((assignment) => (
                <li
                  key={assignment.assignmentId}
                  className="flex min-w-0 items-center gap-3 rounded-lg border p-3"
                >
                  <EmployeeServicesCheckbox
                    checked
                    disabled
                    aria-label={`Сохранённое недоступное назначение: ${assignment.name || `услуга ${assignment.serviceId}`}`}
                  />
                  <span className="min-w-0 flex-1 break-words text-sm">
                    {assignment.name || `Услуга ${assignment.serviceId}`}
                  </span>
                  <Badge variant="outline">Сохранено</Badge>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>

      {canManage ? (
        <footer className="sticky bottom-0 flex flex-col gap-3 bg-background pb-[env(safe-area-inset-bottom)] pt-2">
          <Separator />
          <div className="flex flex-wrap items-center justify-between gap-3 py-2">
            <span
              className="text-sm tabular-nums"
              aria-label={`Будет добавлено услуг: ${delta.added}; снято назначений: ${delta.removed}`}
            >
              +{delta.added} / −{delta.removed}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={onCancel}
                disabled={
                  phase === "saving" ||
                  phase === "unknown" ||
                  (!dirty && phase !== "rejected")
                }
              >
                Отмена
              </Button>
              <Button
                type="button"
                onClick={onSave}
                disabled={
                  phase === "saving" ||
                  phase === "blocked" ||
                  phase === "rejected" ||
                  (!dirty && phase !== "unknown")
                }
              >
                {phase === "saving" ? (
                  <LoaderCircle
                    aria-hidden="true"
                    data-icon="inline-start"
                    className="animate-spin motion-reduce:animate-none"
                  />
                ) : null}
                {phase === "saving"
                  ? "Сохраняем…"
                  : phase === "unknown"
                    ? "Повторить сохранение"
                    : "Сохранить изменения"}
              </Button>
            </div>
          </div>
        </footer>
      ) : null}
    </div>
  );
}

/** Radix supplies aria-checked=mixed; this adds the distinct mixed-state mark. */
function EmployeeServicesCheckbox({
  checked,
  ...props
}: React.ComponentProps<typeof Checkbox>) {
  return (
    <span className="relative inline-flex shrink-0">
      <Checkbox
        checked={checked}
        {...props}
        className="data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary data-[state=indeterminate]:text-primary-foreground data-[state=indeterminate]:[&_svg]:invisible"
      />
      {checked === "indeterminate" ? (
        <Minus
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 m-auto size-3 text-primary-foreground"
        />
      ) : null}
    </span>
  );
}
