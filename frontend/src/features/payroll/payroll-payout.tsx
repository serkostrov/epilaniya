"use client";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { readIntent, type Intent } from "@/features/commands/intent";
import { CommandDialog } from "@/features/commands/command-dialog";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { money } from "@/lib/format";
import { ReferencePicker } from "@/features/records/reference-picker";
import type { PayrollTableRow } from "./payroll-model";
import { canPayPayrollRow, payrollHasMode } from "./payroll-payout-model";
import { usePayrollRefresh } from "./use-payroll-read";

export function PayrollPayout({
  row,
  onSuccess,
}: {
  row: PayrollTableRow;
  onSuccess: () => void;
}) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const key = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    schema.actor,
    schema.permissions,
    row.employeeId,
    row.branchId,
    row.periodId,
    row.runId,
  ]);
  return (
    <PayoutScope key={key} row={row} onSuccess={onSuccess} contextKey={key} />
  );
}
function PayoutScope({
  row,
  onSuccess,
  contextKey,
}: {
  row: PayrollTableRow;
  onSuccess: () => void;
  contextKey: string;
}) {
  const { schema, identity, networkId } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [cashAccountId, setCashAccountId] = useState("");
  const [saved, setSaved] = useState<(Intent & { contextKey?: string }) | null>(
    null,
  );
  useEffect(() => {
    try {
      const intent = readIntent(sessionStorage, {
        userId: identity.userId,
        networkId,
        code: "WF-30",
      }) as (Intent & { contextKey?: string }) | null;
      setSaved(
        intent?.state === "unknown" &&
          intent.request.mode === "payroll_payout" &&
          intent.contextKey === contextKey
          ? intent
          : null,
      );
    } catch {
      setSaved(null);
    }
  }, [identity.userId, networkId, contextKey, open]);
  const eligible = canPayPayrollRow(schema, row);
  const mayRecover =
    saved &&
    payrollHasMode(schema, "WF-30", "payroll_payout") &&
    schema.permissions.operations?.includes("payroll_payout");
  if (!eligible && !mayRecover && !open) return null;
  const fixed = {
    mode: "payroll_payout",
    periodId: row.periodId,
    runId: row.runId,
    employeeId: row.employeeId,
    accrualBranchId: row.branchId,
    cashAccountId: mayRecover ? saved.request.cashAccountId : cashAccountId,
  };
  return (
    <div className="space-y-2">
      {!mayRecover ? (
        <ReferencePicker
          module="cash_accounts"
          label="Касса для выплаты"
          value={cashAccountId}
          onChange={setCashAccountId}
          filters={{
            "filter.branch_id": row.branchId,
            "filter.active": "true",
          }}
        />
      ) : null}
      <Button
        disabled={!mayRecover && !cashAccountId}
        onClick={() => setOpen(true)}
      >
        {mayRecover ? "Повторить сохранённую выплату" : "Выплатить зарплату"}
      </Button>
      {open ? (
        <>
          <p className="text-sm text-muted-foreground">
            {row.employeeName} · остаток {money(row.remainingMinor)}. Выберите
            кассу и зарплатную статью расходов.
          </p>
          <CommandDialog
            code="WF-30"
            open
            titleOverride="Выплата зарплаты"
            initial={
              mayRecover
                ? saved.request
                : { ...fixed, amountMinor: row.remainingMinor }
            }
            fixedFields={fixed}
            contextKey={contextKey}
            onOpenChange={(value) => {
              setOpen(value);
              window.dispatchEvent(new Event("payroll-payout-intent"));
            }}
            onSuccess={() => {
              setOpen(false);
              onSuccess();
            }}
          />
        </>
      ) : null}
    </div>
  );
}

export function PayrollPayoutRecovery() {
  const refreshPayroll = usePayrollRefresh();
  const { identity, networkId, branchId, schema } = useWorkspace();
  const [saved, setSaved] = useState<(Intent & { contextKey?: string }) | null>(
    null,
  );
  const [open, setOpen] = useState(false);
  const mayRun =
    payrollHasMode(schema, "WF-30", "payroll_payout") &&
    schema.permissions.operations?.includes("payroll_payout") === true;
  useEffect(() => {
    const refresh = () => {
      try {
        const intent = readIntent(sessionStorage, {
          userId: identity.userId,
          networkId,
          code: "WF-30",
        }) as (Intent & { contextKey?: string }) | null;
        const context = intent?.contextKey
          ? JSON.parse(intent.contextKey)
          : null;
        setSaved(
          intent?.state === "unknown" &&
            intent.request.mode === "payroll_payout" &&
            intent.request.networkId === networkId &&
            Array.isArray(context) &&
            context[0] === identity.userId &&
            context[1] === networkId &&
            context[2] === branchId
            ? intent
            : null,
        );
      } catch {
        setSaved(null);
      }
    };
    setOpen(false);
    refresh();
    window.addEventListener("payroll-payout-intent", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("payroll-payout-intent", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [identity.userId, networkId, branchId, mayRun]);
  if (!saved || !mayRun) return null;
  const fixed = Object.fromEntries(
    [
      "mode",
      "periodId",
      "runId",
      "employeeId",
      "cashAccountId",
      "accrualBranchId",
    ]
      .filter((field) => Object.hasOwn(saved.request, field))
      .map((field) => [field, saved.request[field]]),
  );
  return (
    <div className="space-y-2 rounded-lg border p-4">
      <p className="text-sm">
        Результат сохранённой выплаты неизвестен. Повтор использует исходные
        данные и ключ операции, даже если строка расчёта больше не отображается.
      </p>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Восстановить результат выплаты
      </Button>
      {open ? (
        <CommandDialog
          key={saved.key}
          code="WF-30"
          open
          titleOverride="Восстановление выплаты"
          initial={saved.request}
          fixedFields={fixed}
          contextKey={saved.contextKey}
          onOpenChange={setOpen}
          onSuccess={() => {
            setOpen(false);
            setSaved(null);
            void refreshPayroll();
          }}
        />
      ) : null}
    </div>
  );
}
