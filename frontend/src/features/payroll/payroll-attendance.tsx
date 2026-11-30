"use client";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { readIntent, type Intent } from "@/features/commands/intent";
import { CommandDialog } from "@/features/commands/command-dialog";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import type { RecordData } from "@/lib/types";
import type { PayrollRecordDefinition } from "./payroll-catalog";
import { PayrollRecords } from "./payroll-records";
import { usePayrollRefresh } from "./use-payroll-read";
import { payrollHasMode } from "./payroll-payout-model";

export function PayrollAttendance({
  tab,
  employeeId = "",
}: {
  tab: PayrollRecordDefinition;
  employeeId?: string;
}) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  return (
    <AttendanceScope
      key={JSON.stringify([
        identity.userId,
        networkId,
        branchId,
        employeeId,
        schema.actor,
        schema.permissions,
      ])}
      tab={tab}
      employeeId={employeeId}
    />
  );
}
function AttendanceScope({
  tab,
  employeeId,
}: {
  tab: PayrollRecordDefinition;
  employeeId: string;
}) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const refreshPayroll = usePayrollRefresh();
  const [selected, setSelected] = useState<RecordData | null | undefined>();
  const [refresh, setRefresh] = useState(0);
  const [recovery, setRecovery] = useState<
    (Intent & { contextKey?: string }) | null
  >(null);
  const [recovering, setRecovering] = useState(false);
  useEffect(() => {
    try {
      const saved = readIntent(sessionStorage, {
        userId: identity.userId,
        networkId,
        code: "WF-22",
      }) as (Intent & { contextKey?: string }) | null;
      const context = saved?.contextKey ? JSON.parse(saved.contextKey) : null;
      setRecovery(
        saved?.state === "unknown" &&
          saved.request.mode === "record_attendance" &&
          Array.isArray(context) &&
          context[0] === "payroll-attendance" &&
          context[1] === identity.userId &&
          context[2] === networkId &&
          context[3] === branchId
          ? saved
          : null,
      );
    } catch {
      setRecovery(null);
    }
  }, [identity.userId, networkId, branchId, selected, refresh]);
  const workflow = schema.workflows.find((item) => item.code === "WF-22");
  const allowed =
    tab.module === "attendance_records" &&
    payrollHasMode(schema, "WF-22", "record_attendance") &&
    schema.permissions.operations?.includes("payroll_attendance") === true;
  const canCreate =
    allowed && Boolean(workflow?.inputSchema.properties?.createOnly);
  function editable(row: RecordData) {
    return (
      typeof row.employee_id === "string" &&
      Boolean(row.employee_id) &&
      typeof row.branch_id === "string" &&
      Boolean(row.branch_id) &&
      typeof row.work_date === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(row.work_date) &&
      Number.isSafeInteger(row.revision) &&
      row.revision > 0 &&
      row.source_json &&
      typeof row.source_json === "object" &&
      !Array.isArray(row.source_json) &&
      row.hours != null &&
      row.shifts != null
    );
  }
  const fixed = selected
    ? {
        mode: "record_attendance",
        employeeId: selected.employee_id,
        branchId: selected.branch_id,
        workDate: selected.work_date,
        expectedRevision: selected.revision,
        source: selected.source_json,
      }
    : {
        mode: "record_attendance",
        createOnly: true,
        ...(branchId ? { branchId } : {}),
        ...(employeeId ? { employeeId } : {}),
        source: { kind: "manual", origin: "crm-ui" },
      };
  const initial = selected
    ? {
        ...fixed,
        hours: selected.hours,
        shifts: selected.shifts,
        source: selected.source_json,
      }
    : {
        ...fixed,
        ...(employeeId ? { employeeId } : {}),
        source: { kind: "manual", origin: "crm-ui" },
      };
  const contextKey = JSON.stringify([
    "payroll-attendance",
    identity.userId,
    networkId,
    branchId,
    selected?.recordID ?? "new",
    fixed,
  ]);
  return (
    <div className="space-y-4">
      <Alert>
        <AlertTitle>Фактический табель</AlertTitle>
        <AlertDescription>
          Для подтверждения используйте соответствующее поле формы. Сохранение
          без подтверждения снимает прежнее подтверждение записи.
        </AlertDescription>
      </Alert>
      {allowed && recovery ? (
        <Button variant="outline" onClick={() => setRecovering(true)}>
          Повторить сохранённую запись табеля
        </Button>
      ) : null}
      {canCreate ? (
        <div className="flex justify-end">
          <Button onClick={() => setSelected(null)}>Добавить запись</Button>
        </div>
      ) : null}
      {selected ? (
        <p className="text-sm text-muted-foreground">
          Сотрудник: {String(selected.employee_id)} · филиал:{" "}
          {String(selected.branch_id)} · дата: {String(selected.work_date)}.
          Источник сохраняется из записи.
        </p>
      ) : null}
      <PayrollRecords
        key={refresh}
        tab={tab}
        employeeId={employeeId}
        onSelect={
          allowed
            ? (row) => {
                if (editable(row)) setSelected(row);
              }
            : undefined
        }
      />
      {recovering && recovery ? (
        <CommandDialog
          code="WF-22"
          open
          titleOverride="Повтор записи табеля"
          initial={recovery.request}
          fixedFields={Object.fromEntries(
            (recovery.request.createOnly === true
              ? ["mode", "createOnly", "source"]
              : [
                  "mode",
                  "employeeId",
                  "branchId",
                  "workDate",
                  "expectedRevision",
                  "source",
                ]
            ).map((name) => [name, recovery.request[name]]),
          )}
          contextKey={recovery.contextKey}
          onOpenChange={(open) => {
            if (!open) setRecovering(false);
          }}
          onSuccess={async () => {
            await refreshPayroll();
            setRecovery(null);
            setRecovering(false);
            setRefresh((value) => value + 1);
          }}
        />
      ) : null}
      {selected !== undefined && allowed && (selected || canCreate) ? (
        <CommandDialog
          code="WF-22"
          open
          titleOverride={
            selected ? "Изменить табель" : "Добавить запись табеля"
          }
          initial={initial}
          fixedFields={fixed}
          contextKey={contextKey}
          onOpenChange={(open) => {
            if (!open) setSelected(undefined);
          }}
          onRevisionConflictReload={() => {
            setSelected(undefined);
            void refreshPayroll().finally(() => setRefresh((value) => value + 1));
          }}
          onSuccess={async () => {
            await refreshPayroll();
            setRefresh((value) => value + 1);
            setSelected(undefined);
          }}
        />
      ) : null}
    </div>
  );
}
