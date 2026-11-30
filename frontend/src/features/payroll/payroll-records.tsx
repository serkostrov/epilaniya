"use client";
import { useDeferredValue, useId } from "react";
import { ReferencePicker } from "@/features/records/reference-picker";
import { Field, FieldLabel } from "@/components/ui/field";
import { Temporal } from "@js-temporal/polyfill";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { useListState } from "@/features/records/use-list-state";
import { RecordLabels, RecordValue } from "@/features/records/record-value";
import { DataTable } from "@/components/shared/data-table";
import { FilterBar, type FilterField } from "@/components/shared/filter-bar";
import { PageBranchFilter } from "@/components/shared/page-branch-filter";
import { Pagination } from "@/components/shared/pagination";
import { ErrorState } from "@/components/shared/async-state";
import { recordPath } from "@/lib/api";
import type { RecordData, RecordPage } from "@/lib/types";
import type { PayrollRecordDefinition } from "./payroll-catalog";
import { usePayrollRead } from "./use-payroll-read";

export function PayrollRecords({
  tab,
  embedded = false,
  fixedFilters = {},
  onSelect,
  employeeId = "",
}: {
  tab: PayrollRecordDefinition;
  embedded?: boolean;
  fixedFilters?: Record<string, string>;
  onSelect?: (record: RecordData) => void;
  employeeId?: string;
}) {
  const { networkId, branchId, identity, timeZone, schema } = useWorkspace();
  const module = schema.modules.find((module) => module.handle === tab.module)!;
  const employeeControl = useId();
  const context = JSON.stringify([identity.userId, networkId, branchId]);
  const employeeField = module.fields.some(
    (field) => field.name === "employee_id",
  );
  const dateField = tab.dateField;
  const state = useListState(dateField ?? "recordID", embedded);
  const q = useDeferredValue(state.filters.q);
  const dateDefinition = module.fields.find(
    (field) => field.name === dateField,
  );
  const query: Record<string, string | number | undefined> = {
    limit: state.limit,
    offset: state.offset,
    q,
    sort: state.sort.key,
    direction: state.sort.direction,
    ...fixedFilters,
  };
  if (branchId && module.fields.some((field) => field.name === "branch_id"))
    query["filter.branch_id"] = branchId;
  if (employeeField && employeeId) query["filter.employee_id"] = employeeId;
  let invalidDate = false;
  if (dateField) {
    try {
      if (state.filters.from) {
        const date = Temporal.PlainDate.from(state.filters.from, {
          overflow: "reject",
        });
        if (date.year < 1 || !/^\d{4}-\d{2}-\d{2}$/.test(state.filters.from))
          throw new Error("Invalid date");
        query[`from.${dateField}`] =
          dateDefinition?.logical_type === "D"
            ? date.toString()
            : date.toZonedDateTime(timeZone).toInstant().toString();
      }
      if (state.filters.to) {
        const date = Temporal.PlainDate.from(state.filters.to, {
          overflow: "reject",
        }).add({ days: 1 });
        if (
          Number(state.filters.to.slice(0, 4)) < 1 ||
          date.year < 1 ||
          !/^\d{4}-\d{2}-\d{2}$/.test(state.filters.to)
        )
          throw new Error("Invalid date");
        query[`to.${dateField}`] =
          dateDefinition?.logical_type === "D"
            ? date.toString()
            : date.toZonedDateTime(timeZone).toInstant().toString();
      }
      if (
        state.filters.from &&
        state.filters.to &&
        state.filters.from > state.filters.to
      )
        invalidDate = true;
    } catch {
      invalidDate = true;
    }
  }
  const result = usePayrollRead<RecordPage>(
    JSON.stringify([
      identity.userId,
      networkId,
      branchId,
      tab.module,
      employeeId,
    ]),
    invalidDate ? null : recordPath(tab.module, networkId, query),
  );
  const fields = tab.columns.flatMap((name) =>
    module.fields.filter((field) => field.name === name),
  );
  const filters: FilterField[] = [
    { id: "q", type: "text", label: "Поиск", placeholder: "Найти запись…" },
  ];
  if (dateField)
    filters.push(
      { id: "from", type: "date", label: "С даты" },
      { id: "to", type: "date", label: "По дату" },
    );
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <FilterBar
        fields={filters}
        value={state.filters}
        onChange={(filters) => state.update({ filters, offset: 0 })}
      >
        {module.fields.some((field) => field.name === "branch_id") ? (
          <PageBranchFilter />
        ) : null}
        {!embedded && employeeField ? (
          <Field className="min-w-48 gap-1.5">
            <FieldLabel htmlFor={employeeControl}>Сотрудник</FieldLabel>
            <ReferencePicker
              key={context}
              id={employeeControl}
              module="employees"
              label="Сотрудник"
              value={employeeId}
              onChange={(employee) => {
                const next = new URLSearchParams(window.location.search);
                next.delete("offset");
                if (employee) {
                  next.set("employee", employee);
                  next.set("employeeContext", context);
                } else {
                  next.delete("employee");
                  next.delete("employeeContext");
                }
                window.history.replaceState(
                  null,
                  "",
                  `${window.location.pathname}?${next}`,
                );
              }}
            />
          </Field>
        ) : null}
      </FilterBar>
      {invalidDate ? (
        <ErrorState
          title="Проверьте даты"
          error="Начало периода должно быть не позже окончания."
        />
      ) : (
        <div className="min-w-0 rounded-xl border bg-card shadow-sm">
          <RecordLabels records={result.data?.records ?? []} fields={fields}>
            <DataTable
              columns={fields.map((field) => ({
                key: field.name,
                label: field.label,
                sortable:
                  !["J", "FS"].includes(field.logical_type) &&
                  !field.multi &&
                  !field.logical_type.startsWith("RS:"),
                render: (record) => (
                  <RecordValue field={field} value={record[field.name]} />
                ),
              }))}
              records={result.data?.records ?? []}
              loading={result.isLoading}
              error={result.error?.message}
              onRetry={() => void result.mutate()}
              emptyTitle="Записи не найдены"
              emptyDescription=""
              caption={tab.label}
              onRowClick={onSelect}
              sort={state.sort}
              onSort={(key) =>
                state.update({
                  offset: 0,
                  sort: {
                    key,
                    direction:
                      state.sort.key === key && state.sort.direction === "asc"
                        ? "desc"
                        : "asc",
                  },
                })
              }
            />
            <Pagination
              inset
              total={result.data?.total ?? 0}
              offset={state.offset}
              limit={state.limit}
              onChange={(offset) => state.update({ offset })}
              onPageSizeChange={(limit) => state.update({ limit, offset: 0 })}
            />
          </RecordLabels>
        </div>
      )}
    </div>
  );
}
