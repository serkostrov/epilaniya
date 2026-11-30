"use client";

import { useState } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/shared/page-header";
import { RecordList } from "@/features/records/record-list";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { employeeScheduleHref } from "@/features/calendar/employee-schedule-link";
import { IntervalEditor } from "./interval-editor";
import { intervalWorkflow } from "./model";

export function WorkIntervalsPage() {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    schema.actor,
    schema.permissions,
    intervalWorkflow(schema)?.inputSchema,
  ]);
  return <ScopedWorkIntervalsPage key={scope} />;
}

function ScopedWorkIntervalsPage() {
  const { schema, branches } = useWorkspace();
  const [creating, setCreating] = useState(false);
  const [refresh, setRefresh] = useState(0);
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Аппараты и отсутствия">
        <Button variant="outline" asChild>
          <Link href={employeeScheduleHref()}>Расписание сотрудников</Link>
        </Button>
        {intervalWorkflow(schema) ? (
          <Button disabled={!branches.length} onClick={() => setCreating(true)}>
            <Plus data-icon="inline-start" />
            Добавить интервал
          </Button>
        ) : null}
      </PageHeader>
      <RecordList
        key={refresh}
        embedded
        definition={{
          module: "work_intervals",
          title: "Аппараты и отсутствия",
          description: "",
          columns: [
            "branch_id",
            "employee_id",
            "resource_id",
            "kind",
            "starts_at",
            "ends_at",
          ],
          branchField: "branch_id",
          dateField: "starts_at",
          statusField: "kind",
        }}
        renderDetail={({ record, onClose, onSaved }) => (
          <IntervalEditor
            key={record.recordID}
            record={record}
            settingsOnly
            onClose={onClose}
            onSaved={onSaved}
          />
        )}
      >
        <div>
          <Button variant="link" asChild>
            <Link href="/settings">← Все настройки</Link>
          </Button>
        </div>
      </RecordList>
      {creating ? (
        <IntervalEditor
          settingsOnly
          onClose={() => setCreating(false)}
          onSaved={() => setRefresh((value) => value + 1)}
        />
      ) : null}
    </div>
  );
}
