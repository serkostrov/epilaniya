"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import type { RecordData } from "@/lib/types";
import type { PayrollRecordDefinition } from "./payroll-catalog";
import { PayrollConfigEditor } from "./payroll-config-editor";
import { canConfigurePayroll } from "./payroll-editor-model";
import { PayrollRecords } from "./payroll-records";

export function PayrollAdjustments({ tab }: { tab: PayrollRecordDefinition }) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  return (
    <AdjustmentScope
      key={JSON.stringify([
        identity.userId,
        networkId,
        branchId,
        schema.actor,
        schema.permissions,
      ])}
      tab={tab}
    />
  );
}
function AdjustmentScope({ tab }: { tab: PayrollRecordDefinition }) {
  const { schema } = useWorkspace();
  const [selected, setSelected] = useState<RecordData | null | undefined>();
  const [refresh, setRefresh] = useState(0);
  const allowed =
    tab.module === "payroll_adjustments" &&
    canConfigurePayroll(schema, tab.module);
  return (
    <div className="space-y-4">
      <Alert>
        <AlertTitle>Черновики премий и штрафов</AlertTitle>
        <AlertDescription>
          Черновики не входят в расчёт зарплаты. Подтверждение корректировок
          пока недоступно.
        </AlertDescription>
      </Alert>
      {allowed ? (
        <div className="flex justify-end">
          <Button onClick={() => setSelected(null)}>Добавить черновик</Button>
        </div>
      ) : null}
      <PayrollRecords
        key={refresh}
        tab={tab}
        onSelect={
          allowed
            ? (row) => {
                if (
                  row.state === "draft" &&
                  (row.kind === "bonus" || row.kind === "penalty")
                )
                  setSelected(row);
              }
            : undefined
        }
      />
      {selected !== undefined && allowed ? (
        <PayrollConfigEditor
          module={tab.module}
          recordId={selected?.recordID}
          onClose={() => setSelected(undefined)}
          onSuccess={() => {
            setRefresh((value) => value + 1);
            setSelected(undefined);
          }}
        />
      ) : null}
    </div>
  );
}
