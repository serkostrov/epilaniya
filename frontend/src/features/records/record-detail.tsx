"use client";
import { canRunGenericCommand } from "@/features/commands/catalog";
import { useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import type { ModuleDefinition, RecordData } from "@/lib/types";
import { recordLabel } from "@/lib/format";
import { moduleActions, actionLabels, contextualRequest } from "./catalog";
import { RecordValue } from "./record-value";
import {
  presentationActionVisibility,
  presentationFieldVisibility,
  presentationFieldAvailable,
  presentationFieldValueVisibility,
  presentationModuleLabel,
  type RecordPresentation,
} from "./presentation";
import dynamic from "next/dynamic";
import { VisitDetail } from "@/features/visits/visit-detail";
const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);
const RecordEditor = dynamic(
  () => import("./record-editor").then((module) => module.RecordEditor),
  { ssr: false },
);
const CalendarClientDetail = dynamic(
  () =>
    import("@/features/calendar/calendar-client-detail").then(
      (module) => module.CalendarClientDetail,
    ),
  { ssr: false },
);
const EmployeeDetail = dynamic(
  () => import("./employee-detail").then((module) => module.EmployeeDetail),
  { ssr: false },
);

export function RecordDetail({
  module,
  record,
  onClose,
  onRefresh,
  onClientOpen,
  onReschedule,
  sourceSelectionScope,
  onSourceSaved,
  presentation = "record",
}: {
  module: ModuleDefinition;
  record: RecordData;
  onClose: () => void;
  onRefresh: () => void;
  onClientOpen?: (id: string) => void;
  onReschedule?: (record: RecordData) => void;
  sourceSelectionScope?: string;
  onSourceSaved?: (
    record: RecordData,
    expectedRevision: number,
    scope: string,
  ) => boolean | void;
  presentation?: RecordPresentation;
}) {
  const { schema } = useWorkspace();
  const [action, setAction] = useState("");
  const [edit, setEdit] = useState(false);
  if (module.handle === "visits" || module.handle === "legacy_visits")
    return (
      <VisitDetail
        module={module}
        record={record}
        onClose={onClose}
        onRefresh={onRefresh}
        onClientOpen={onClientOpen}
        onReschedule={onReschedule}
        sourceSelectionScope={sourceSelectionScope}
        onSourceSaved={onSourceSaved}
      />
    );
  if (module.handle === "clients")
    return (
      <CalendarClientDetail
        clientId={record.recordID}
        onClose={onClose}
        onRefresh={onRefresh}
      />
    );
  if (module.handle === "employees")
    return (
      <EmployeeDetail
        employeeId={record.recordID}
        onClose={onClose}
        onRefresh={onRefresh}
      />
    );
  const leadPipeline =
    ["lifecycle_states", "lifecycle_transitions"].includes(module.handle) &&
    record.entity_kind === "lead";
  const commands = [
    ...(moduleActions[module.handle] ?? []),
    ...(module.fields.some((f) => f.name === "publication_state")
      ? ["WF-24", "WF-25"]
      : []),
  ]
    .filter((code) => code !== "WF-01")
    .filter(presentationActionVisibility)
    .filter((code) => canRunGenericCommand(schema, code));
  const initial = {
    ...contextualRequest(module.handle, record),
    ...(module.handle === "clients"
      ? {
          fullName: record.full_name,
          birthDate: record.birth_date,
          note: record.note,
        }
      : {}),
    ...(module.fields.some((f) => f.name === "publication_state")
      ? { module: module.handle, recordId: record.recordID }
      : {}),
  };
  return (
    <>
      <Sheet
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
          <SheetHeader>
            <SheetTitle>{recordLabel(record)}</SheetTitle>
            <SheetDescription>
              {presentationModuleLabel(module)}
            </SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-6 px-6 pb-8">
            <div className="flex flex-wrap gap-2">
              {schema.permissions.editableModules.includes(module.handle) &&
              !leadPipeline &&
              (!record.publication_state ||
                record.publication_state === "draft") ? (
                <Button variant="outline" onClick={() => setEdit(true)}>
                  Редактировать
                </Button>
              ) : null}
              {leadPipeline && schema.permissions.actions.includes("WF-24") ? (
                <Button variant="outline" asChild>
                  <Link href="/settings/leads">Настроить этапы</Link>
                </Button>
              ) : null}
              {commands.map((code) => (
                <Button
                  key={code}
                  variant="outline"
                  onClick={() => setAction(code)}
                >
                  {actionLabels[code]}
                </Button>
              ))}
              {record.client_id &&
              (!schema.permissions.readableModules ||
                schema.permissions.readableModules.includes("clients")) ? (
                onClientOpen ? (
                  <Button
                    variant="outline"
                    onClick={() => onClientOpen(String(record.client_id))}
                  >
                    Карточка клиента
                  </Button>
                ) : (
                  <Button variant="outline" asChild>
                    <Link href={`/clients/${String(record.client_id)}`}>
                      Карточка клиента
                    </Link>
                  </Button>
                )
              ) : null}
            </div>
            <dl className="flex flex-col gap-4">
              {module.fields
                .filter(
                  (f) =>
                    f.name !== "network_id" &&
                    presentationFieldAvailable(module, f, record) &&
                    presentationFieldValueVisibility(f.name, record[f.name]) &&
                    presentationFieldVisibility(module, f, presentation),
                )
                .map((field) => (
                  <div
                    key={field.name}
                    className="grid grid-cols-[minmax(100px,0.8fr)_minmax(0,1.2fr)] gap-4"
                  >
                    <dt className="text-sm text-muted-foreground">
                      {field.label}
                    </dt>
                    <dd className="min-w-0 break-words text-sm">
                      <RecordValue field={field} value={record[field.name]} />
                    </dd>
                  </div>
                ))}
            </dl>
          </div>
        </SheetContent>
      </Sheet>
      <RecordEditor
        module={module}
        current={record}
        presentation={presentation}
        open={edit}
        onOpenChange={setEdit}
        onSuccess={() => {
          onRefresh();
          onClose();
        }}
      />
      {action ? (
        <CommandDialog
          code={action}
          open
          onOpenChange={(open) => {
            if (!open) setAction("");
          }}
          initial={initial}
          onSuccess={() => {
            onRefresh();
            onClose();
          }}
        />
      ) : null}
    </>
  );
}
