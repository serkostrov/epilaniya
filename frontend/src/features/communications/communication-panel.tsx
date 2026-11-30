"use client";
import { useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import dynamic from "next/dynamic";
import { fetcher, recordPath } from "@/lib/api";
import type { RecordData, RecordPage } from "@/lib/types";
import { dateLabel } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { MessageTimeline } from "./message-timeline";
import { LeadActivityTimeline } from "./lead-activity";
import { resolveThreadBranch } from "./communication-branch";
import {
  contactsForConnection,
  MessageOptions,
  type MessageConnection,
} from "./message-options";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { Field, FieldLabel } from "@/components/ui/field";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  ErrorState,
  EmptyState,
  LoadingState,
} from "@/components/shared/async-state";
import { Pagination } from "@/components/shared/pagination";
import { Alert, AlertTitle } from "@/components/ui/alert";
const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then((m) => m.CommandDialog),
  { ssr: false },
);
export function CommunicationPanel({
  clientId,
  leadId,
  branchId,
  initialThreadId,
  showCallAction = true,
}: {
  clientId: string;
  leadId?: string;
  branchId?: string;
  initialThreadId?: string;
  showCallAction?: boolean;
}) {
  const workspace = useWorkspace();
  const { mutate } = useSWRConfig();
  const {
    networkId,
    branchId: workspaceBranchId,
    timeZone,
    schema,
    branches,
    identity,
  } = workspace;
  const scopedBranchId = branchId || workspaceBranchId;
  const identityScope = JSON.stringify([
    identity.userId,
    networkId,
    schema.actor,
    schema.permissions,
  ]);
  const [tab, setTab] = useState("messages"),
    [threadId, setThreadId] = useState(initialThreadId ?? ""),
    [threadOffset, setThreadOffset] = useState(0),
    [initial, setInitial] = useState<Record<string, unknown>>(),
    [action, setAction] = useState("WF-18");
  const canSend = schema.permissions.actions.includes("WF-18");
  const canReadThreads =
    schema.permissions.readableModules?.includes("communication_threads") !==
    false;
  const canReadMessageRecords =
    schema.permissions.readableModules?.includes("messages") !== false;
  const canReadCalls =
    schema.permissions.readableModules?.includes("calls") !== false;
  const canReadLead =
    schema.permissions.readableModules?.includes("leads") !== false;
  const canReadContacts =
    schema.permissions.readableModules?.includes("client_contacts") !== false;
  const canReadMessages =
    (canReadThreads && canReadMessageRecords) || Boolean(leadId && canReadLead);
  const threads = useSWR<RecordPage>(
    canReadThreads && (canReadMessageRecords || Boolean(leadId))
      ? ([
          identityScope,
          recordPath("communication_threads", networkId, {
            "filter.client_id": clientId,
            limit: 25,
            offset: threadOffset,
            sort: "last_message_at",
            direction: "desc",
          }),
        ] as const)
      : null,
    ([, path]) => fetcher(String(path)),
    { keepPreviousData: false },
  );
  const lead = useSWR<RecordData>(
    leadId && canReadLead
      ? `/v1/records/leads/${leadId}?networkId=${networkId}`
      : null,
    fetcher,
  );
  const pageSelected =
    threads.data?.records.find((r) => r.recordID === threadId) ??
    threads.data?.records.find(
      (r) =>
        Array.isArray(lead.data?.communication_thread_ids) &&
        lead.data.communication_thread_ids.includes(r.recordID),
    ) ??
    threads.data?.records[0];
  const selectedExternal = useSWR<RecordData>(
    canReadThreads &&
      initialThreadId &&
      !threads.data?.records.some((r) => r.recordID === initialThreadId)
      ? ([
          identityScope,
          `/v1/records/communication_threads/${initialThreadId}?networkId=${networkId}`,
        ] as const)
      : null,
    ([, path]) => fetcher(String(path)),
    { keepPreviousData: false },
  );
  const selectedExternalForClient =
    selectedExternal.data &&
    String(selectedExternal.data.client_id ?? "") === String(clientId)
      ? selectedExternal.data
      : undefined;
  const selected =
    threadId === initialThreadId && selectedExternalForClient
      ? selectedExternalForClient
      : pageSelected;
  const branchIds = branches
    .filter((branch) => branch.active !== false)
    .map((branch) => branch.recordID);
  const branchResolution = useSWR(
    canSend &&
      !scopedBranchId &&
      selected?.connection_id &&
      selected?.channel_code &&
      branchIds.length
      ? [
          "communication-thread-branch",
          identityScope,
          networkId,
          clientId,
          selected.recordID,
          String(selected.connection_id),
          String(selected.channel_code),
          JSON.stringify(branchIds),
        ]
      : null,
    async () => {
      const candidates = await Promise.all(
        branchIds.map(async (id) => ({
          branchId: id,
          ...((await fetcher(
            `/v1/communication-options?${new URLSearchParams({ networkId, clientId, branchId: id })}`,
          )) as { connections: MessageConnection[] }),
        })),
      );
      return resolveThreadBranch(
        candidates,
        String(selected?.connection_id),
        String(selected?.channel_code),
      );
    },
    { keepPreviousData: false },
  );
  const effectiveBranchId =
    scopedBranchId || branchResolution.data?.branchId || "";
  const options = useSWR<{ connections: MessageConnection[] }>(
    canSend && effectiveBranchId
      ? ([
          identityScope,
          `/v1/communication-options?${new URLSearchParams({ networkId, clientId, branchId: effectiveBranchId })}`,
        ] as const)
      : null,
    ([, path]) => fetcher(String(path)),
    { keepPreviousData: false },
  );
  const contacts = useSWR<RecordPage>(
    canSend && canReadContacts && effectiveBranchId
      ? ([
          identityScope,
          recordPath("client_contacts", networkId, {
            "filter.client_id": clientId,
            "filter.active": "true",
            limit: 100,
          }),
        ] as const)
      : null,
    ([, path]) => fetcher(String(path)),
    { keepPreviousData: false },
  );
  const callConnection = options.data?.connections.find(
    (connection) =>
      connection.configured && connection.operations.includes("call.start"),
  );
  const callContact =
    callConnection && contacts.data
      ? (contactsForConnection(
          contacts.data.records,
          callConnection,
          "call.start",
        ).find(
          (contact) =>
            contact.is_primary === true ||
            String(contact.is_primary) === "true" ||
            String(contact.is_primary) === "1",
        ) ??
        contactsForConnection(
          contacts.data.records,
          callConnection,
          "call.start",
        )[0])
      : undefined;
  const linked =
    Array.isArray(lead.data?.communication_thread_ids) &&
    lead.data.communication_thread_ids.includes(selected?.recordID ?? "");
  const refreshAfterCommunication = () => {
    void threads.mutate();
    void lead.mutate();
    if (leadId) {
      void mutate(
        (key) =>
          typeof key === "string" &&
          (key.startsWith(`/v1/leads/${leadId}/timeline?`) ||
            key.startsWith(`$inf$/v1/leads/${leadId}/timeline?`)),
      );
    }
  };
  if (!canReadMessages && !canReadCalls)
    return <EmptyState title="Раздел недоступен" />;
  const initialTab = canReadMessages ? "messages" : "calls";
  const activeTab =
    tab === "messages" && !canReadMessages
      ? initialTab
      : tab === "calls" && !canReadCalls
        ? initialTab
        : tab;
  return (
    <section
      className={cn("flex min-w-0 flex-col gap-3", !leadId && "h-full min-h-0")}
      aria-label="Коммуникации клиента"
    >
      <Tabs
        value={activeTab}
        onValueChange={setTab}
        className={!leadId ? "min-h-0 flex-1" : undefined}
      >
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
          <TabsList>
            {canReadMessages ? (
              <TabsTrigger value="messages">Переписка</TabsTrigger>
            ) : null}
            {canReadCalls ? (
              <TabsTrigger value="calls">Звонки</TabsTrigger>
            ) : null}
          </TabsList>
          {showCallAction && canSend ? (
            <Button
              size="sm"
              variant="outline"
              disabled={!effectiveBranchId || !callConnection || !callContact}
              title={
                !callConnection
                  ? "Телефония не подключена"
                  : !callContact
                    ? "Нет доступного телефона"
                    : undefined
              }
              onClick={() => {
                if (!effectiveBranchId || !callConnection || !callContact)
                  return;
                setAction("WF-18");
                setInitial({
                  mode: "call",
                  clientId,
                  connectionId: callConnection.recordID,
                  contactId: callContact.recordID,
                  branchId: effectiveBranchId,
                  ...(leadId ? { leadId } : {}),
                });
              }}
            >
              Позвонить
            </Button>
          ) : null}
        </div>
        {canReadMessages ? (
          <TabsContent
            value="messages"
            className={
              !leadId
                ? "min-h-0 data-[state=active]:flex flex-col gap-2 [&>*]:shrink-0"
                : undefined
            }
          >
            {leadId && canReadLead ? (
              <LeadActivityTimeline leadId={leadId} />
            ) : null}
            {canReadThreads ? (
              threads.error ? (
                <ErrorState
                  error={threads.error.message}
                  onRetry={() => void threads.mutate()}
                />
              ) : !threads.data ? (
                <LoadingState />
              ) : (
                <>
                  {selected ? (
                    <div className="flex flex-wrap items-end gap-2">
                      <Field className="min-w-0 flex-1">
                        <FieldLabel
                          htmlFor={`conversation-${clientId}`}
                          className={
                            !leadId
                              ? "[@media(max-height:850px)]:sr-only"
                              : undefined
                          }
                        >
                          Диалог
                        </FieldLabel>
                        <NativeSelect
                          id={`conversation-${clientId}`}
                          value={selected.recordID}
                          onChange={(e) => setThreadId(e.target.value)}
                        >
                          {[
                            ...(selectedExternalForClient &&
                            !threads.data.records.some(
                              (r) =>
                                r.recordID ===
                                selectedExternalForClient.recordID,
                            )
                              ? [selectedExternalForClient]
                              : []),
                            ...threads.data.records,
                          ].map((r) => {
                            const channel =
                              String(r.channel_code).toLowerCase() ===
                              "whatsapp"
                                ? "WhatsApp"
                                : String(r.channel_code);
                            const name = String(
                              r.name ?? r.title ?? r.subject ?? "Диалог",
                            ).trim();
                            return (
                              <NativeSelectOption
                                key={r.recordID}
                                value={r.recordID}
                              >
                                {channel} · {name || "Диалог"}
                              </NativeSelectOption>
                            );
                          })}
                        </NativeSelect>
                      </Field>
                      {leadId && selected ? (
                        linked ? (
                          <Badge variant="secondary">Связан со сделкой</Badge>
                        ) : schema.permissions.actions.includes("WF-03") ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!lead.data}
                            onClick={() => {
                              setAction("WF-03");
                              setInitial({
                                mode: "link_thread",
                                leadId,
                                threadId: selected.recordID,
                                expectedRevision: lead.data?.revision,
                              });
                            }}
                          >
                            Связать со сделкой
                          </Button>
                        ) : null
                      ) : null}
                    </div>
                  ) : !leadId ? (
                    <EmptyState title="Диалогов пока нет" />
                  ) : null}
                  {threads.data.total > 25 ? (
                    <Pagination
                      total={threads.data.total}
                      offset={threadOffset}
                      limit={25}
                      onChange={setThreadOffset}
                    />
                  ) : null}
                </>
              )
            ) : null}
            {options.error ? (
              <ErrorState
                error={options.error.message}
                onRetry={() => void options.mutate()}
              />
            ) : null}
            {contacts.error ? (
              <ErrorState
                error={contacts.error.message}
                onRetry={() => void contacts.mutate()}
              />
            ) : null}
            {branchResolution.error ? (
              <ErrorState
                error="Не удалось проверить доступ к каналу"
                onRetry={() => void branchResolution.mutate()}
              />
            ) : canSend && !effectiveBranchId && branchResolution.data ? (
              <Alert>
                <AlertTitle>
                  Подключение этого диалога недоступно для отправки
                </AlertTitle>
              </Alert>
            ) : null}
            {!leadId ? (
              <div className="flex min-h-0 flex-1 flex-col gap-2">
                {selected && canReadMessageRecords ? (
                  <ThreadMessages
                    key={selected.recordID}
                    thread={selected}
                    timeZone={timeZone}
                  />
                ) : null}
              </div>
            ) : null}
            {canSend && options.data && contacts.data ? (
              <MessageOptions
                key={`${workspace.identity.userId}:${networkId}:${clientId}:${effectiveBranchId}:${selected?.recordID ?? "new"}`}
                clientId={clientId}
                leadId={leadId}
                branchId={effectiveBranchId}
                thread={selected}
                connections={options.data.connections}
                contacts={contacts.data.records}
                layout={!leadId ? "docked" : undefined}
                onSuccess={refreshAfterCommunication}
              />
            ) : null}
          </TabsContent>
        ) : null}
        {canReadCalls ? (
          <TabsContent
            value="calls"
            className={
              !leadId ? "min-h-0 overflow-y-auto overscroll-contain" : undefined
            }
          >
            <Calls clientId={clientId} leadId={leadId} />
          </TabsContent>
        ) : null}
      </Tabs>
      {initial ? (
        <CommandDialog
          code={action}
          open
          initial={initial}
          onOpenChange={(open) => {
            if (!open) setInitial(undefined);
          }}
          onSuccess={() => {
            refreshAfterCommunication();
            setInitial(undefined);
          }}
        />
      ) : null}
    </section>
  );
}
function ThreadMessages({
  thread,
  timeZone,
}: {
  thread: RecordData;
  timeZone: string;
}) {
  const { networkId } = useWorkspace();
  const [offset, setOffset] = useState(0);
  const messages = useSWR<RecordPage>(
    recordPath("messages", networkId, {
      "filter.thread_id": thread.recordID,
      sort: "occurred_at",
      direction: "desc",
      limit: 50,
      offset,
    }),
    fetcher,
    { refreshInterval: 15000 },
  );
  if (messages.error)
    return (
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <ErrorState
          error={messages.error.message}
          onRetry={() => void messages.mutate()}
        />
      </div>
    );
  if (!messages.data)
    return (
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <LoadingState />
      </div>
    );
  return (
    <>
      {messages.data.records.length ? (
        <MessageTimeline
          messages={[...messages.data.records].reverse()}
          timeZone={timeZone}
          className="min-h-0 flex-1"
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <p className="p-3 text-sm text-muted-foreground">
            В диалоге пока нет сообщений
          </p>
        </div>
      )}
      {messages.data.total > 50 ? (
        <div className="shrink-0 [&>.pagination]:gap-2 [&>.pagination]:py-0 [@media(max-height:520px)]:[&_.pagination-controls>button]:size-7">
          <Pagination
            total={messages.data.total}
            offset={offset}
            limit={50}
            onChange={setOffset}
          />
        </div>
      ) : null}
    </>
  );
}
function Calls({
  clientId,
  leadId,
  initialThreadId,
}: {
  clientId: string;
  leadId?: string;
  initialThreadId?: string;
}) {
  const { networkId, timeZone, branches } = useWorkspace();
  const [offset, setOffset] = useState(0);
  const calls = useSWR<RecordPage>(
    recordPath("calls", networkId, {
      "filter.client_id": clientId,
      ...(leadId ? { "filter.lead_id": leadId } : {}),
      sort: "started_at",
      direction: "desc",
      limit: 20,
      offset,
    }),
    fetcher,
  );
  if (calls.error)
    return (
      <ErrorState
        error={calls.error.message}
        onRetry={() => void calls.mutate()}
      />
    );
  if (!calls.data) return <LoadingState />;
  if (!calls.data.records.length)
    return <EmptyState title="Звонков пока нет" />;
  return (
    <>
      <ul className="flex flex-col gap-3">
        {calls.data.records.map((call) => (
          <li
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3"
            key={call.recordID}
          >
            <div className="flex min-w-0 flex-col gap-1">
              <strong>
                {call.direction === "in" ? "Входящий" : "Исходящий"} ·{" "}
                {String(call.phone_raw ?? "")}
              </strong>
              <span className="text-sm text-muted-foreground">
                {dateLabel(
                  call.started_at,
                  String(
                    branches.find(
                      (branch) => branch.recordID === call.branch_id,
                    )?.timezone ?? timeZone,
                  ),
                  true,
                )}
                {call.duration_seconds != null
                  ? ` · ${String(call.duration_seconds)} сек.`
                  : null}
                {call.branch_id
                  ? ` · ${String(branches.find((branch) => branch.recordID === call.branch_id)?.name ?? "Филиал недоступен")}`
                  : null}
              </span>
            </div>
            <Badge variant="outline">
              {String(
                call.business_result ?? call.provider_result ?? "Неизвестен",
              )}
            </Badge>
          </li>
        ))}
      </ul>
      <Pagination
        total={calls.data.total}
        offset={offset}
        limit={20}
        onChange={setOffset}
      />
    </>
  );
}
