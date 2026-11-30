"use client";
import { useLayoutEffect, useState } from "react";
import Link from "next/link";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { Button } from "@/components/ui/button";
import type { RecordData } from "@/lib/types";
import { recordLabel } from "@/lib/format";
import {
  payrollSchemeRules,
  type PayrollRecordDefinition,
} from "./payroll-catalog";
import { readablePayrollModule } from "./payroll-model";
import { PayrollRecords } from "./payroll-records";
import { canConfigurePayroll } from "./payroll-editor-model";
import { PayrollConfigEditor } from "./payroll-config-editor";
import { PayrollBonusBasis } from "./payroll-bonus-basis";
import { recordPath } from "@/lib/api";
import type { RecordPage } from "@/lib/types";
import { usePayrollRead } from "./use-payroll-read";

export function PayrollSchemes({ tab }: { tab: PayrollRecordDefinition }) {
  const { schema, identity, networkId, branchId } = useWorkspace();
  const [selected, setSelected] = useState<RecordData>();
  const [editing, setEditing] = useState<RecordData | null | undefined>();
  const [refresh, setRefresh] = useState(0);
  const canEdit = canConfigurePayroll(schema, tab.module);
  const canReadRules = readablePayrollModule(schema, payrollSchemeRules.module);
  const scope = JSON.stringify([identity.userId, networkId, branchId]);
  useLayoutEffect(() => {
    setSelected(undefined);
    setEditing(undefined);
  }, [scope]);
  const basisAvailable =
    selected?.publication_state === "published" &&
    selected.calculation_mode === "yclients_v1";
  const schemeRules = usePayrollRead<RecordPage>(
    scope,
    basisAvailable && canReadRules && selected
      ? recordPath("payroll_scheme_rules", networkId, {
          "filter.scheme_id": selected.recordID,
          limit: 200,
        })
      : null,
  );
  const branchIds = [
    ...new Set(
      schemeRules.data?.records.map((rule) => String(rule.branch_id ?? "")),
    ),
  ];
  const basisBranch =
    schemeRules.data?.total === schemeRules.data?.records.length &&
    branchIds.length === 1
      ? branchIds[0]
      : "";
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {schema.permissions.actions.includes("WF-24") ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            Сохранение создаёт черновик. Для применения опубликуйте версию с
            датой начала действия.
          </p>
          <Button variant="outline" asChild>
            <Link href="/settings/motivation_schemes">
              Публикация и история версий
            </Link>
          </Button>
        </div>
      ) : null}
      {canEdit ? (
        <div className="flex justify-end">
          <Button onClick={() => setEditing(null)}>Добавить черновик</Button>
        </div>
      ) : null}
      <PayrollRecords
        key={refresh}
        tab={tab}
        onSelect={canReadRules ? setSelected : undefined}
      />
      {selected && canReadRules ? (
        <section
          className="flex min-w-0 flex-col gap-4"
          aria-labelledby="payroll-scheme-rules-heading"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2
              id="payroll-scheme-rules-heading"
              className="text-lg font-semibold"
            >
              Правила схемы «{recordLabel(selected)}»
            </h2>
            <Button variant="outline" onClick={() => setSelected(undefined)}>
              Закрыть схему
            </Button>
            {canEdit ? (
              <Button variant="outline" onClick={() => setEditing(selected)}>
                Изменить черновик
              </Button>
            ) : null}
          </div>
          {basisAvailable && basisBranch ? (
            <PayrollBonusBasis
              schemeId={selected.recordID}
              branchId={basisBranch}
            />
          ) : null}
          <PayrollRecords
            key={JSON.stringify([
              identity.userId,
              networkId,
              branchId,
              selected.recordID,
            ])}
            tab={payrollSchemeRules}
            embedded
            fixedFilters={{ "filter.scheme_id": selected.recordID }}
          />
        </section>
      ) : null}
      {editing !== undefined && canEdit ? (
        <PayrollConfigEditor
          key={JSON.stringify([
            identity.userId,
            networkId,
            branchId,
            editing?.recordID,
          ])}
          module="motivation_schemes"
          recordId={editing?.recordID}
          onClose={() => setEditing(undefined)}
          onSuccess={() => {
            setEditing(undefined);
            setSelected(undefined);
            setRefresh((value) => value + 1);
          }}
        />
      ) : null}
    </div>
  );
}
