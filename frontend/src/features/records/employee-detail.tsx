"use client";
import { canRunGenericCommand } from "@/features/commands/catalog";

import { useId, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import useSWR from "swr";
import { api, fetcher, recordPath } from "@/lib/api";
import { recordLabel } from "@/lib/format";
import type { CursorRecordPage, RecordData } from "@/lib/types";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { RecordLabels, RecordValue } from "./record-value";
import { presentationFieldVisibility } from "./presentation";
import { validateCursorRecordPage } from "./record-list-cursor";
import { employeeScheduleHref } from "@/features/calendar/employee-schedule-link";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import {
  currentEmployeeServiceBranches,
  employeeServicesAccess,
} from "./employee-services-model";

const EmployeeServicesTab = dynamic(
  () =>
    import("./employee-services-tab").then(
      (module) => module.EmployeeServicesTab,
    ),
  { ssr: false },
);

const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);
const AccessPage = dynamic(
  () =>
    import("@/features/access/access-page").then((module) => module.AccessPage),
  { ssr: false },
);

async function employeeAssignments(networkId: string, employeeId: string) {
  const records: RecordData[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = validateCursorRecordPage(
      await api<CursorRecordPage>(
        recordPath("employee_branches", networkId, {
          "filter.employee_id": employeeId,
          pagination: "cursor",
          limit: 100,
          cursor,
        }),
      ),
      100,
    );
    for (const record of page.records) {
      if (
        record.module !== "employee_branches" ||
        record.network_id !== networkId ||
        record.employee_id !== employeeId ||
        ids.has(record.recordID)
      )
        throw new Error(
          "Назначения изменились во время загрузки. Обновите карточку.",
        );
      ids.add(record.recordID);
      records.push(record);
    }
    if (records.length > 2000)
      throw new Error("Слишком много назначений. Откройте раздел сотрудников.");
    if (!page.hasMore) return records;
    if (!page.nextCursor || cursors.has(page.nextCursor))
      throw new Error("Не удалось полностью прочитать назначения.");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export function EmployeeDetail({
  employeeId,
  onClose,
  onRefresh,
}: {
  employeeId: string;
  onClose: () => void;
  onRefresh: () => void;
}) {
  const { identity, networkId, branchId, branches, timeZone, schema } =
    useWorkspace();
  const [tab, setTab] = useState("profile");
  const [servicesOpened, setServicesOpened] = useState(false);
  const [action, setAction] = useState<"profile" | "branches" | "">("");
  const scheduleBranchId = useId();
  const [scheduleSelection, setScheduleSelection] = useState({
    scope: "",
    branchId: "",
  });
  const employeeModule = schema.modules.find(
    (item) => item.handle === "employees",
  );
  const branchModule = schema.modules.find(
    (item) => item.handle === "employee_branches",
  );
  const readable = (handle: string) =>
    schema.modules.some((module) => module.handle === handle) &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes(handle));
  const canRead = readable("employees");
  const canReadBranches = readable("employee_branches");
  const canReadSchedule = readable("work_intervals");
  const { canRead: canReadServices } = employeeServicesAccess(schema);
  const canManage = canRunGenericCommand(schema, "WF-29");
  const canManageAccess =
    schema.permissions.actions.includes("WF-29") &&
    schema.permissions.operations?.includes("manage_access") === true;
  const record = useSWR<RecordData>(
    canRead
      ? `/v1/records/employees/${encodeURIComponent(employeeId)}?networkId=${encodeURIComponent(networkId)}`
      : null,
    fetcher,
  );
  const assignmentScope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    employeeId,
    schema.actor,
    schema.permissions.readableModules,
  ]);
  const assignments = useSWR<RecordData[]>(
    canReadBranches ? ["employee-detail-branches", assignmentScope] : null,
    () => employeeAssignments(networkId, employeeId),
  );
  const scheduleBranches = branches.filter((branch) => {
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: String(branch.timezone || timeZone),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    return assignments.data?.some(
      (assignment) =>
        assignment.active === true &&
        assignment.branch_id === branch.recordID &&
        typeof assignment.valid_from === "string" &&
        assignment.valid_from <= today &&
        (!assignment.valid_to || String(assignment.valid_to) >= today),
    );
  });
  const serviceBranches = currentEmployeeServiceBranches({
    branches,
    assignments: assignments.data ?? [],
    networkId,
    employeeId,
    timeZone,
  });
  const selectedScheduleBranch =
    scheduleSelection.scope === assignmentScope &&
    scheduleBranches.some(
      (branch) => branch.recordID === scheduleSelection.branchId,
    )
      ? scheduleSelection.branchId
      : scheduleBranches.some((branch) => branch.recordID === branchId)
        ? branchId
        : "";
  const employee =
    record.data?.recordID === employeeId ? record.data : undefined;
  const fields =
    employeeModule?.fields.filter(
      (field) =>
        field.name !== "network_id" &&
        employee?.[field.name] !== undefined &&
        presentationFieldVisibility(employeeModule, field),
    ) ?? [];
  const branchFields =
    branchModule?.fields.filter((field) =>
      [
        "branch_id",
        "valid_from",
        "valid_to",
        "can_receive_visits",
        "active",
      ].includes(field.name),
    ) ?? [];
  const branchField = branchFields.find((field) => field.name === "branch_id");
  const canEditBranches =
    canManage && canReadBranches && Boolean(assignments.data);
  const initial = employee
    ? action === "branches"
      ? {
          mode: "staff",
          employeeId,
          expectedRevision: employee.revision,
          branches: (assignments.data ?? [])
            .filter((item) => item.active === true)
            .map((item) => ({
              branchId: item.branch_id,
              validFrom: item.valid_from,
              canReceiveVisits: item.can_receive_visits === true,
              ...(typeof item.online_available === "boolean"
                ? { onlineAvailable: item.online_available }
                : {}),
            })),
        }
      : {
          mode: "staff",
          employeeId,
          expectedRevision: employee.revision,
          employee: Object.fromEntries(
            [
              "full_name",
              "position_id",
              "sales_specialization",
              "phone",
              "email",
              "status",
              "hired_on",
              "left_on",
            ]
              .filter(
                (name) =>
                  employee[name] !== undefined && employee[name] !== null,
              )
              .map((name) => [name, employee[name]]),
          ),
        }
    : {};

  return (
    <>
      <Sheet open onOpenChange={(open) => !open && onClose()}>
        <SheetContent
          className="w-full overflow-hidden data-[side=right]:w-full data-[side=right]:sm:max-w-none data-[side=right]:sm:w-[92vw] data-[side=right]:lg:w-[min(88vw,1180px)] data-[side=right]:lg:max-w-[min(88vw,1180px)]"
          aria-describedby={undefined}
        >
          <SheetHeader className="shrink-0 border-b px-6 py-4 pr-14">
            <SheetTitle className="break-words">
              {employee ? recordLabel(employee) : "Карточка сотрудника"}
            </SheetTitle>
          </SheetHeader>
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-8">
            {!canRead || !employeeModule ? (
              <ErrorState error="У вашей роли нет доступа к карточке сотрудника." />
            ) : record.error ? (
              <ErrorState
                error={record.error.message}
                onRetry={() => void record.mutate()}
              />
            ) : !employee ? (
              <LoadingState />
            ) : (
              <Tabs
                value={tab}
                onValueChange={(next) => {
                  if (next === "services") setServicesOpened(true);
                  setTab(next);
                }}
                className="min-w-0 pt-4"
              >
                <TabsList className="max-w-full justify-start overflow-x-auto">
                  <TabsTrigger value="profile">Профиль</TabsTrigger>
                  {canReadBranches ? (
                    <TabsTrigger value="branches">Филиалы</TabsTrigger>
                  ) : null}
                  {canReadServices ? (
                    <TabsTrigger value="services">Услуги</TabsTrigger>
                  ) : null}
                  {canReadSchedule ? (
                    <TabsTrigger value="schedule">Расписание</TabsTrigger>
                  ) : null}
                  {canManageAccess ? (
                    <TabsTrigger value="roles">Роли</TabsTrigger>
                  ) : null}
                </TabsList>
                <TabsContent
                  value="profile"
                  className="mt-5 flex flex-col gap-5"
                >
                  {canManage ? (
                    <Button
                      variant="outline"
                      className="self-start"
                      onClick={() => setAction("profile")}
                    >
                      Редактировать
                    </Button>
                  ) : null}
                  <Card>
                    <CardHeader>
                      <CardTitle>Данные сотрудника</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <RecordLabels records={[employee]} fields={fields}>
                        <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
                          {fields.map((field) => (
                            <div key={field.name} className="min-w-0">
                              <dt className="text-sm text-muted-foreground">
                                {field.label}
                              </dt>
                              <dd className="mt-1 wrap-anywhere text-sm font-medium">
                                <RecordValue
                                  field={field}
                                  value={employee[field.name]}
                                />
                              </dd>
                            </div>
                          ))}
                        </dl>
                      </RecordLabels>
                    </CardContent>
                  </Card>
                  {canReadBranches ? (
                    <Card>
                      <CardHeader>
                        <CardTitle>Филиалы</CardTitle>
                      </CardHeader>
                      <CardContent>
                        {assignments.error ? (
                          <ErrorState
                            error={assignments.error.message}
                            onRetry={() => void assignments.mutate()}
                          />
                        ) : !assignments.data ? (
                          <LoadingState />
                        ) : assignments.data.some(
                            (item) => item.active === true,
                          ) ? (
                          <RecordLabels
                            records={assignments.data}
                            fields={branchFields}
                          >
                            <div className="flex flex-wrap gap-2">
                              {assignments.data
                                .filter((item) => item.active === true)
                                .map((item) => (
                                  <span
                                    key={item.recordID}
                                    className="rounded-md border px-3 py-1.5 text-sm"
                                  >
                                    {branchField ? (
                                      <RecordValue
                                        field={branchField}
                                        value={item.branch_id}
                                      />
                                    ) : (
                                      String(item.branch_id)
                                    )}
                                  </span>
                                ))}
                            </div>
                          </RecordLabels>
                        ) : (
                          <p className="text-sm text-muted-foreground">
                            Действующих назначений нет
                          </p>
                        )}
                      </CardContent>
                    </Card>
                  ) : null}
                </TabsContent>
                {canReadBranches ? (
                  <TabsContent
                    value="branches"
                    className="mt-5 flex flex-col gap-4"
                  >
                    {canEditBranches ? (
                      <Button
                        variant="outline"
                        className="self-start"
                        onClick={() => setAction("branches")}
                      >
                        Изменить филиалы
                      </Button>
                    ) : null}
                    {assignments.error ? (
                      <ErrorState
                        error={assignments.error.message}
                        onRetry={() => void assignments.mutate()}
                      />
                    ) : !assignments.data ? (
                      <LoadingState />
                    ) : assignments.data.length ? (
                      <RecordLabels
                        records={assignments.data}
                        fields={branchFields}
                      >
                        <div className="grid gap-3 md:grid-cols-2">
                          {assignments.data.map((item) => (
                            <Card key={item.recordID} size="sm">
                              <CardHeader>
                                <CardTitle>
                                  {branchField ? (
                                    <RecordValue
                                      field={branchField}
                                      value={item.branch_id}
                                    />
                                  ) : (
                                    String(item.branch_id)
                                  )}
                                </CardTitle>
                              </CardHeader>
                              <CardContent>
                                <dl className="grid gap-3 sm:grid-cols-2">
                                  {branchFields
                                    .filter(
                                      (field) => field.name !== "branch_id",
                                    )
                                    .map((field) => (
                                      <div key={field.name} className="min-w-0">
                                        <dt className="text-xs text-muted-foreground">
                                          {field.label}
                                        </dt>
                                        <dd className="wrap-anywhere text-sm">
                                          <RecordValue
                                            field={field}
                                            value={item[field.name]}
                                          />
                                        </dd>
                                      </div>
                                    ))}
                                </dl>
                              </CardContent>
                            </Card>
                          ))}
                        </div>
                      </RecordLabels>
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        Назначений нет
                      </p>
                    )}
                  </TabsContent>
                ) : null}
                {canReadServices && servicesOpened ? (
                  <TabsContent
                    value="services"
                    forceMount
                    className="mt-5 data-[state=inactive]:hidden"
                  >
                    {assignments.error ? (
                      <ErrorState
                        error={assignments.error.message}
                        onRetry={() => void assignments.mutate()}
                      />
                    ) : !assignments.data ? (
                      <LoadingState />
                    ) : (
                      <EmployeeServicesTab
                        employeeId={employeeId}
                        branches={serviceBranches}
                        onAssignBranch={() => setTab("branches")}
                        onSaved={onRefresh}
                      />
                    )}
                  </TabsContent>
                ) : null}
                {canReadSchedule ? (
                  <TabsContent
                    value="schedule"
                    className="mt-5 flex flex-col gap-4"
                  >
                    {assignments.error ? (
                      <ErrorState
                        error={assignments.error.message}
                        onRetry={() => void assignments.mutate()}
                      />
                    ) : !assignments.data ? (
                      <LoadingState />
                    ) : scheduleBranches.length ? (
                      <>
                        <Field className="max-w-sm">
                          <FieldLabel htmlFor={scheduleBranchId}>
                            Филиал
                          </FieldLabel>
                          <NativeSelect
                            id={scheduleBranchId}
                            value={selectedScheduleBranch}
                            onChange={(event) =>
                              setScheduleSelection({
                                scope: assignmentScope,
                                branchId: event.target.value,
                              })
                            }
                            className="w-full"
                          >
                            <NativeSelectOption value="">
                              Выберите филиал
                            </NativeSelectOption>
                            {scheduleBranches.map((branch) => (
                              <NativeSelectOption
                                key={branch.recordID}
                                value={branch.recordID}
                              >
                                {recordLabel(branch)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </Field>
                        {selectedScheduleBranch ? (
                          <Button asChild>
                            <Link
                              href={employeeScheduleHref({
                                branchId: selectedScheduleBranch,
                                employeeId,
                              })}
                            >
                              Открыть расписание сотрудника
                            </Link>
                          </Button>
                        ) : null}
                      </>
                    ) : (
                      <ErrorState error="У сотрудника нет действующих назначений в доступных филиалах." />
                    )}
                  </TabsContent>
                ) : null}
                {canManageAccess ? (
                  <TabsContent value="roles" className="mt-5">
                    <AccessPage focusEmployeeId={employeeId} />
                  </TabsContent>
                ) : null}
              </Tabs>
            )}
          </div>
        </SheetContent>
      </Sheet>
      {action && employee ? (
        <CommandDialog
          key={`${identity.userId}:${networkId}:${employeeId}:${action}:${employee.revision}`}
          code="WF-29"
          open
          onOpenChange={(open) => !open && setAction("")}
          initial={initial}
          onSuccess={() => {
            void record.mutate();
            void assignments.mutate();
            onRefresh();
          }}
        />
      ) : null}
    </>
  );
}
