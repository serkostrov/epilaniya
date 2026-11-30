"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import useSWR, { type SWRResponse, useSWRConfig } from "swr";
import { unstable_serialize } from "swr/infinite";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { LoadingState, ErrorState } from "@/components/shared/async-state";
import { fetcher, recordPath } from "@/lib/api";
import type { RecordData, RecordPage } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { TaskSheet } from "@/features/tasks/task-sheet";
import { taskTimeZoneFor, type TaskRecord } from "@/features/tasks/task-utils";
import {
  contactsForConnection,
  MessageOptions,
  type MessageConnection,
} from "./message-options";
import { LeadWazzupChat } from "./lead-wazzup-chat";
import { LeadActivityTimeline } from "./lead-activity";
import { getLeadTimelineKey } from "./lead-timeline-key";
import { LeadGifts } from "@/features/gift-wheel/lead-gifts";
import { LeadNoteComposer } from "./lead-note-composer";
import { LeadTaskComposer } from "./lead-task-composer";

type ComposerMode = "message" | "note" | "task";
type MessageOptionsData = { connections: MessageConnection[] };
type MessageAvailability =
  | { kind: "ready"; connections: MessageConnection[]; contacts: RecordData[] }
  | { kind: "blocked"; title: string }
  | { kind: "error"; error: string; retry: () => void }
  | { kind: "loading" };

export function LeadWorkspace({
  leadId,
  lead,
  onChanged,
}: {
  leadId: string;
  lead?: RecordData;
  onChanged?: () => void;
}) {
  const workspace = useWorkspace();
  const { mutate } = useSWRConfig();
  const [modeChoice, setModeChoice] = useState<{
    scope: string;
    mode: ComposerMode;
  }>();
  const [selectedTask, setSelectedTask] = useState<TaskRecord>();
  const [selectedTaskScope, setSelectedTaskScope] = useState<string>();
  const clientId = String(lead?.client_id ?? "");
  const branchId = String(lead?.branch_id ?? workspace.branchId ?? "");
  const workspaceScopeKey = `${workspace.identity.userId}:${workspace.networkId}:${leadId}:${branchId}`;
  const composerScopeKey = `${workspaceScopeKey}:${clientId}`;
  const workspaceScopeRef = useRef(workspaceScopeKey);
  useEffect(() => {
    workspaceScopeRef.current = workspaceScopeKey;
    setSelectedTask(undefined);
    setSelectedTaskScope(undefined);
  }, [workspaceScopeKey]);
  const handleTaskSelect = useCallback(
    (task: TaskRecord) => {
      if (workspaceScopeRef.current !== workspaceScopeKey) return;
      setSelectedTask(task);
      setSelectedTaskScope(workspaceScopeKey);
    },
    [workspaceScopeKey],
  );
  const currentSelectedTask =
    selectedTask && selectedTaskScope === workspaceScopeKey
      ? selectedTask
      : undefined;
  const timeZone = useMemo(
    () =>
      lead
        ? taskTimeZoneFor(
            lead as TaskRecord,
            workspace.branches,
            workspace.timeZone,
            workspace.branchId,
          )
        : workspace.timeZone,
    [lead, workspace.branchId, workspace.branches, workspace.timeZone],
  );
  const actions = workspace.schema.permissions.actions;
  const canSend = actions.includes("WF-18");
  const canReadContacts =
    workspace.schema.permissions.readableModules?.includes(
      "client_contacts",
    ) !== false;
  const options = useSWR<MessageOptionsData>(
    canSend && clientId && branchId
      ? `/v1/communication-options?${new URLSearchParams({ networkId: workspace.networkId, clientId, branchId })}`
      : null,
    fetcher,
  );
  const contacts = useSWR<RecordPage>(
    canSend && canReadContacts && clientId && branchId
      ? recordPath("client_contacts", workspace.networkId, {
          "filter.client_id": clientId,
          "filter.active": "true",
          limit: 100,
        })
      : null,
    fetcher,
  );
  const refresh = useCallback(() => {
    void mutate(
      unstable_serialize(getLeadTimelineKey(leadId, workspace.networkId)),
    );
    onChanged?.();
  }, [leadId, mutate, onChanged, workspace.networkId]);
  const threads = lead?.communication_thread_ids;
  const hasLinkedChat = Array.isArray(threads) && threads.length > 0;
  const message = messageAvailability({
    canSend,
    canReadContacts,
    clientId,
    branchId,
    hasLinkedChat,
    options,
    contacts,
  });
  const fallbackMode = actions.includes("WF-03")
    ? "note"
    : actions.includes("WF-13")
      ? "task"
      : "message";
  const defaultMode = message.kind === "blocked" ? fallbackMode : "message";
  const mode =
    modeChoice?.scope === composerScopeKey ? modeChoice.mode : defaultMode;
  const hasLead = Boolean(lead);
  useEffect(() => {
    if (!hasLead || message.kind === "loading") return;
    setModeChoice((current) =>
      current?.scope === composerScopeKey
        ? current
        : { scope: composerScopeKey, mode: defaultMode },
    );
  }, [composerScopeKey, defaultMode, hasLead, message.kind]);
  const canOpenWazzup =
    (workspace.schema.actor.superuser ||
      workspace.schema.actor.roles.includes("epilaniya-administrator")) &&
    workspace.schema.permissions.readableModules?.includes(
      "communication_threads",
    ) &&
    hasLinkedChat;

  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-background lg:overflow-y-auto lg:overscroll-contain"
      aria-label="Рабочая область сделки"
    >
      {lead ? <LeadGifts key={workspaceScopeKey} leadId={leadId} branchId={branchId} /> : null}
      <LeadActivityTimeline
        leadId={leadId}
        className="flex min-h-0 min-w-0 flex-1 flex-col bg-muted/20"
        layout="workspace"
        onTaskSelect={handleTaskSelect}
        awaitingLead={!lead}
        taskBranchId={branchId}
        onTaskChanged={refresh}
      />
      {lead ? (
        <div className="shrink-0 border-t bg-card px-4 py-3">
          <Field>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <FieldLabel htmlFor={`lead-composer-mode-${leadId}`}>
                Добавить в историю
              </FieldLabel>
              {canOpenWazzup ? (
                <LeadWazzupChat
                  key={workspaceScopeKey}
                  networkId={workspace.networkId}
                  userId={workspace.identity.userId}
                  leadId={leadId}
                  onClosed={refresh}
                />
              ) : null}
            </div>
            <NativeSelect
              id={`lead-composer-mode-${leadId}`}
              value={mode}
              onChange={(event) =>
                setModeChoice({
                  scope: composerScopeKey,
                  mode: event.target.value as ComposerMode,
                })
              }
            >
              <NativeSelectOption value="message">Сообщение</NativeSelectOption>
              <NativeSelectOption value="note">Примечание</NativeSelectOption>
              <NativeSelectOption value="task">Задача</NativeSelectOption>
            </NativeSelect>
          </Field>
          <div className="mt-3 min-w-0">
            {mode === "message" ? (
              <MessageComposerSlot
                availability={message}
                clientId={clientId}
                leadId={leadId}
                branchId={branchId}
                onSuccess={refresh}
              />
            ) : mode === "note" ? (
              <LeadNoteComposer leadId={leadId} onSuccess={refresh} />
            ) : (
              <LeadTaskComposer
                leadId={leadId}
                branchId={branchId || undefined}
                timeZone={timeZone}
                onSuccess={refresh}
              />
            )}
          </div>
        </div>
      ) : null}
      {lead && currentSelectedTask ? (
        <TaskSheet
          key={`history-task:${workspaceScopeKey}:${currentSelectedTask.recordID}`}
          task={currentSelectedTask}
          context={{
            leadId,
            clientId: clientId || undefined,
            branchId: branchId || undefined,
          }}
          open
          onOpenChange={(open) => {
            if (!open) {
              setSelectedTask(undefined);
              setSelectedTaskScope(undefined);
            }
          }}
          onChanged={() => {
            setSelectedTask(undefined);
            setSelectedTaskScope(undefined);
            refresh();
          }}
        />
      ) : null}
    </section>
  );
}

function messageAvailability({
  canSend,
  canReadContacts,
  clientId,
  branchId,
  hasLinkedChat,
  options,
  contacts,
}: {
  canSend: boolean;
  canReadContacts: boolean;
  clientId: string;
  branchId: string;
  hasLinkedChat: boolean;
  options: SWRResponse<MessageOptionsData>;
  contacts: SWRResponse<RecordPage>;
}): MessageAvailability {
  if (!canSend)
    return { kind: "blocked", title: "Нет права отправлять сообщения" };
  if (!clientId)
    return { kind: "blocked", title: "К сделке не привязан клиент" };
  if (!branchId)
    return { kind: "blocked", title: "Не указан филиал для отправки" };
  if (options.error)
    return {
      kind: "error",
      error: options.error.message,
      retry: () => void options.mutate(),
    };
  if (!options.data) return { kind: "loading" };
  const connections = options.data.connections.filter(
    (connection) =>
      connection.configured &&
      connection.operations.includes("message.send") &&
      connection.channels.length > 0,
  );
  if (!connections.length)
    return {
      kind: "blocked",
      title: hasLinkedChat
        ? "Отправка из карточки недоступна"
        : "К сделке не привязан чат",
    };
  if (!canReadContacts)
    return { kind: "blocked", title: "Нет доступа к контактам клиента" };
  if (contacts.error)
    return {
      kind: "error",
      error: contacts.error.message,
      retry: () => void contacts.mutate(),
    };
  if (!contacts.data) return { kind: "loading" };
  const records = contacts.data.records;
  if (
    !connections.some(
      (connection) =>
        contactsForConnection(records, connection, "message.send").length > 0,
    )
  )
    return { kind: "blocked", title: "У клиента нет контакта для отправки" };
  return { kind: "ready", connections, contacts: records };
}

function MessageComposerSlot({
  availability,
  clientId,
  leadId,
  branchId,
  onSuccess,
}: {
  availability: MessageAvailability;
  clientId: string;
  leadId: string;
  branchId: string;
  onSuccess: () => void;
}) {
  if (availability.kind === "blocked")
    return (
      <Alert>
        <AlertTitle>{availability.title}</AlertTitle>
      </Alert>
    );
  if (availability.kind === "error")
    return <ErrorState error={availability.error} onRetry={availability.retry} />;
  if (availability.kind === "loading")
    return <LoadingState label="Загружаем варианты сообщения…" />;
  return (
    <MessageOptions
      key={`${clientId}:${leadId}:${branchId}`}
      clientId={clientId}
      leadId={leadId}
      branchId={branchId}
      connections={availability.connections}
      contacts={availability.contacts}
      onSuccess={onSuccess}
    />
  );
}
