"use client";

import { useId, useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Inbox,
  Instagram,
  Link2,
  MessageCircle,
  MessagesSquare,
  Search,
  Send,
  UserRound,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { dateLabel } from "@/lib/format";
import { AmoHistory, type AmoHistoryState } from "./amo-history";
import {
  amoChannelLabels,
  filterAmoThreads,
  type AmoChannel,
  type AmoInboxFilters,
  type AmoMessage,
  type AmoThread,
} from "./amo-inbox-model";

export type AmoSendState = {
  status: "idle" | "sending" | "accepted" | "failed" | "unknown";
  error?: string;
};
export type AmoInboxProps = {
  scopeKey: string;
  threads: AmoThread[];
  selectedThreadId: string | null;
  selectedThread?: AmoThread;
  messages: AmoMessage[];
  draft: string;
  sendState: AmoSendState;
  timeZone?: string;
  onSelect: (threadId: string | null) => void;
  onDraftChange: (text: string) => void;
  onSend: () => void;
  onOpenClient?: (clientId: string) => void;
  onOpenDeal?: (dealId: string) => void;
  onLink?: (threadId: string) => void;
  onLoadOlder?: () => void;
  history?: AmoHistoryState;
  onReadMessage?: (id: string) => void;
  onClaim?: () => void;
  actionError?: string;
  people?: { id: string; name: string; typing: boolean }[];
  filters?: AmoInboxFilters;
  onFiltersChange?: (filters: AmoInboxFilters) => void;
  onLoadMoreThreads?: () => void;
  loadingThreads?: boolean;
};

const channelIcons = {
  avito: MessageCircle,
  telegram: Send,
  instagram: Instagram,
  vk: MessagesSquare,
  wazzup: MessageCircle,
};

const routingLabels: Record<string, string> = {
  AMBIGUOUS_CLIENT: "Несколько клиентов — выберите вручную",
  AMBIGUOUS_OPEN_LEADS: "Несколько открытых сделок — выберите вручную",
  CLIENT_NOT_IDENTIFIED: "Клиент не определён — свяжите обращение",
  INCOMING_LEAD_CONFIGURATION_REQUIRED: "Не настроено создание входящей сделки",
  AMO_CONTEXT_CHANGED: "Изменилась сделка amoCRM — проверьте привязку",
  CLIENT_INACTIVE: "Карточка клиента неактивна",
};

export function AmoChannelBadge({ channel }: { channel: AmoChannel }) {
  const Icon = channelIcons[channel];
  return (
    <Badge variant="outline">
      <Icon className="size-3" aria-hidden="true" />
      {amoChannelLabels[channel]}
    </Badge>
  );
}

function InboxEmpty({ title }: { title: string }) {
  return (
    <Empty className="h-full min-h-48">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Inbox aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
}

export function AmoInboxState({
  state,
  onRetry,
}: {
  state: "not-configured" | "loading" | "error";
  onRetry?: () => void;
}) {
  if (state === "loading")
    return (
      <div
        role="status"
        aria-label="Загружаем чаты amoCRM"
        className="grid h-[min(72vh,760px)] min-h-96 grid-cols-1 overflow-hidden rounded-xl border md:grid-cols-[320px_minmax(0,1fr)]"
      >
        <div className="flex flex-col gap-4 border-r p-4">
          <Skeleton className="h-10" />
          {[0, 1, 2, 3].map((id) => (
            <Skeleton key={id} className="h-20" />
          ))}
        </div>
        <div className="hidden flex-col gap-6 p-6 md:flex">
          <Skeleton className="h-12 w-1/2" />
          <Skeleton className="h-24 w-2/3" />
          <Skeleton className="h-20 w-1/2 self-end" />
        </div>
      </div>
    );
  if (state === "error")
    return (
      <Alert variant="destructive">
        <AlertTitle>Не удалось загрузить чаты amoCRM</AlertTitle>
        {onRetry ? (
          <AlertDescription>
            <Button variant="outline" onClick={onRetry}>
              Попробовать снова
            </Button>
          </AlertDescription>
        ) : null}
      </Alert>
    );
  return (
    <div className="min-h-96 rounded-xl border">
      <InboxEmpty title="Приём сообщений amoCRM ещё не подключён" />
    </div>
  );
}

/** Presentation only: data and commands come from an authenticated scoped adapter.
 * Key the session by actor/network/branch so filters and selection cannot leak. */
export function AmoInbox(props: AmoInboxProps) {
  return <AmoInboxSession key={props.scopeKey} {...props} />;
}

function AmoInboxSession({
  scopeKey,
  threads,
  selectedThreadId,
  selectedThread,
  messages,
  draft,
  sendState,
  timeZone = "Europe/Moscow",
  onSelect,
  onDraftChange,
  onSend,
  onOpenClient,
  onOpenDeal,
  onLink,
  onLoadOlder,
  history,
  onReadMessage,
  onClaim,
  actionError,
  people = [],
  filters: controlledFilters,
  onFiltersChange,
  onLoadMoreThreads,
  loadingThreads,
}: AmoInboxProps) {
  const [localFilters, setLocalFilters] = useState<AmoInboxFilters>({
    query: "",
    channel: "all",
    status: "all",
  });
  const filters = controlledFilters ?? localFilters;
  const setFilters = (next: AmoInboxFilters) => {
    setLocalFilters(next);
    onFiltersChange?.(next);
  };
  const visible = useMemo(
    () => (controlledFilters ? threads : filterAmoThreads(threads, filters)),
    [threads, filters, controlledFilters],
  );
  const selected =
    selectedThread?.id === selectedThreadId
      ? selectedThread
      : threads.find((thread) => thread.id === selectedThreadId);
  // Ignore stale responses from a previously selected dialog.
  const currentMessages = useMemo(
    () =>
      selected
        ? messages.filter((message) => message.threadId === selected.id)
        : [],
    [messages, selected?.id],
  );
  const channels = Object.keys(amoChannelLabels) as AmoChannel[];
  const replyId = useId();
  const replyPending = selected?.replyPending === true;
  const sending = sendState.status === "sending";
  const draftLocked = sending || sendState.status === "unknown";
  const canSubmit =
    selected?.canReply && !replyPending && !draftLocked && Boolean(draft.trim());
  return (
    <section
      aria-label="Чаты amoCRM"
      className="grid h-[min(74vh,800px)] min-h-[540px] min-w-0 overflow-hidden rounded-xl border bg-card md:grid-cols-[320px_minmax(0,1fr)]"
    >
      <div
        className={cn(
          "min-h-0 min-w-0 flex-col md:flex md:border-r",
          selected ? "hidden" : "flex",
        )}
      >
        <div className="flex flex-col gap-3 p-4">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold">Диалоги</h2>
            <Badge variant="secondary">
              <span className="sr-only">Диалогов: </span>
              {threads.length}
            </Badge>
          </div>
          <InputGroup>
            <InputGroupAddon>
              <Search aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Поиск диалога"
              placeholder="Поиск…"
              name="conversation-search"
              autoComplete="off"
              value={filters.query}
              onChange={(event) =>
                setFilters({ ...filters, query: event.target.value })
              }
            />
          </InputGroup>
          <div className="grid grid-cols-2 gap-2">
            <NativeSelect
              aria-label="Канал"
              value={filters.channel}
              onChange={(event) =>
                setFilters({
                  ...filters,
                  channel: event.target.value as AmoInboxFilters["channel"],
                })
              }
            >
              <NativeSelectOption value="all">Все каналы</NativeSelectOption>
              {channels.map((channel) => (
                <NativeSelectOption key={channel} value={channel}>
                  {amoChannelLabels[channel]}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="Показать диалоги"
              value={filters.status}
              onChange={(event) =>
                setFilters({
                  ...filters,
                  status: event.target.value as AmoInboxFilters["status"],
                })
              }
            >
              <NativeSelectOption value="all">Все диалоги</NativeSelectOption>
              <NativeSelectOption value="unread">
                Непрочитанные
              </NativeSelectOption>
              <NativeSelectOption value="unlinked">
                Без привязки
              </NativeSelectOption>
            </NativeSelect>
          </div>
        </div>
        <Separator />
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {visible.length ? (
            <ul aria-label="Диалоги amoCRM">
              {visible.map((thread) => {
                const name = thread.client?.name ?? thread.participant;
                return (
                  <li key={thread.id}>
                    <button
                      type="button"
                      aria-current={
                        selected?.id === thread.id ? "true" : undefined
                      }
                      aria-label={`${name}, ${amoChannelLabels[thread.channel]}${thread.unreadCount ? `, непрочитанных: ${thread.unreadCount}` : ""}`}
                      onClick={() => onSelect(thread.id)}
                      className={cn(
                        "flex w-full gap-3 border-b px-4 py-4 text-left transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2",
                        selected?.id === thread.id && "bg-accent",
                      )}
                    >
                      <Avatar size="lg" aria-hidden="true">
                        {thread.avatarRevision && (
                          <AvatarImage
                            key={thread.avatarRevision}
                            src={`/api/domain/v1/amo-inbox/${thread.id}/avatar?networkId=${encodeURIComponent(scopeKey)}`}
                            alt=""
                          />
                        )}
                        <AvatarFallback>
                          {name
                            .split(/\s+/)
                            .slice(0, 2)
                            .map((part) => part[0])
                            .join("")
                            .toLocaleUpperCase("ru")}
                        </AvatarFallback>
                      </Avatar>
                      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                        <span className="flex min-w-0 items-center justify-between gap-2">
                          <span className="truncate text-sm font-medium">
                            {name}
                          </span>
                          <time
                            className="shrink-0 text-xs tabular-nums text-muted-foreground"
                            dateTime={thread.lastMessageAt}
                          >
                            {new Intl.DateTimeFormat("ru", {
                              hour: "2-digit",
                              minute: "2-digit",
                              timeZone,
                            }).format(new Date(thread.lastMessageAt))}
                          </time>
                        </span>
                        <span className="flex items-center gap-2">
                          <AmoChannelBadge channel={thread.channel} />
                          {thread.unreadCount ? (
                            <Badge
                              aria-label={`Непрочитанных: ${thread.unreadCount}`}
                            >
                              {thread.unreadCount}
                            </Badge>
                          ) : null}
                          {!thread.client || !thread.deal ? (
                            <Link2
                              className="size-3.5 text-muted-foreground"
                              aria-label="Нет привязки"
                            />
                          ) : null}
                        </span>
                        <span className="truncate text-sm text-muted-foreground">
                          {thread.lastMessage}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <InboxEmpty
              title={
                threads.length ? "Диалоги не найдены" : "Диалогов пока нет"
              }
            />
          )}
          {onLoadMoreThreads ? (
            <Button
              variant="ghost"
              className="w-full"
              disabled={loadingThreads}
              onClick={onLoadMoreThreads}
            >
              Ещё диалоги
            </Button>
          ) : null}
        </div>
      </div>
      <div
        className={cn(
          "min-h-0 min-w-0 flex-col md:flex",
          selected ? "flex" : "hidden",
        )}
      >
        {selected ? (
          <>
            <div className="flex shrink-0 flex-col gap-3 p-4">
              <div className="flex min-w-0 items-center gap-3">
                <Button
                  variant="ghost"
                  size="icon"
                  className="md:hidden"
                  aria-label="К списку диалогов"
                  onClick={() => onSelect(null)}
                >
                  <ArrowLeft aria-hidden="true" />
                </Button>
                <div className="min-w-0 flex-1">
                  <h2 className="truncate font-semibold">
                    {selected.client?.name ?? selected.participant}
                  </h2>
                </div>
                {selected.pendingSyncCount ? (
                  <Badge variant="outline" role="status">
                    Ожидают сверки: {selected.pendingSyncCount}
                  </Badge>
                ) : null}
                <AmoChannelBadge channel={selected.channel} />
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {selected.assignedTo ? (
                  <Badge variant="outline">
                    Ответственный · {selected.assignedTo.name}
                  </Badge>
                ) : null}
                {onClaim && selected.canClaim ? (
                  <Button size="xs" variant="outline" onClick={onClaim}>
                    Взять себе
                  </Button>
                ) : null}
                <Badge variant="secondary">{selected.accountLabel}</Badge>
                {selected.routing?.state === "linked" &&
                selected.routing.mode === "auto" ? (
                  <Badge variant="outline">Связано автоматически</Badge>
                ) : selected.routing?.state === "pending" ? (
                  <Badge variant="outline">Подбираем клиента и сделку</Badge>
                ) : null}
                {selected.client ? (
                  onOpenClient ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => onOpenClient(selected.client!.id)}
                    >
                      <UserRound aria-hidden="true" />
                      Клиент
                      <ArrowUpRight aria-hidden="true" />
                    </Button>
                  ) : (
                    <Badge variant="outline">{selected.client.name}</Badge>
                  )
                ) : (
                  <Badge variant="outline">Клиент не связан</Badge>
                )}
                {selected.deal ? (
                  onOpenDeal ? (
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => onOpenDeal(selected.deal!.id)}
                      className="max-w-full"
                      title={selected.deal.name}
                    >
                      <span className="truncate">Сделка</span>
                      <ArrowUpRight aria-hidden="true" />
                    </Button>
                  ) : (
                    <Badge variant="outline">{selected.deal.name}</Badge>
                  )
                ) : onLink ? (
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => onLink(selected.id)}
                  >
                    <Link2 aria-hidden="true" />
                    {selected.client
                      ? "Связать со сделкой"
                      : "Связать с клиентом"}
                  </Button>
                ) : (
                  <Badge variant="outline">Без сделки</Badge>
                )}
              </div>
            </div>
            <Separator />
            {selected.routing &&
            ["manual_review", "needs_configuration"].includes(
              selected.routing.state,
            ) ? (
              <Alert>
                <AlertTitle>
                  {routingLabels[selected.routing.reason ?? ""] ??
                    "Не удалось подобрать автоматически — свяжите обращение"}
                </AlertTitle>
              </Alert>
            ) : null}
            {actionError ? (
              <Alert variant="destructive" aria-live="polite">
                <AlertTitle>{actionError}</AlertTitle>
              </Alert>
            ) : null}
            <div className="min-h-0 flex-1 bg-muted/15">
              <AmoHistory
                key={selected.id}
                messages={currentMessages}
                name={selected.client?.name ?? selected.participant}
                timeZone={timeZone}
                historyFrom={selected.historyFrom}
                state={history}
                onLoadOlder={onLoadOlder}
                onRead={onReadMessage}
              />
            </div>
            {people.length ? (
              <div className="px-4 pb-2 text-xs" aria-live="polite">
                {people
                  .map(
                    (person) =>
                      `${person.name}${person.typing ? " пишет…" : " смотрит чат"}`,
                  )
                  .join(" · ")}
              </div>
            ) : null}
            <Separator />
            <div className="flex shrink-0 flex-col gap-3 p-4">
              {sendState.status === "unknown" ||
              sendState.status === "failed" ? (
                <Alert
                  aria-live="polite"
                  variant={
                    sendState.status === "failed" ? "destructive" : "default"
                  }
                >
                  <AlertTitle>
                    {sendState.status === "unknown"
                      ? "Проверяем результат отправки"
                      : "Сообщение не отправлено"}
                  </AlertTitle>
                  {sendState.error ? (
                    <AlertDescription>{sendState.error}</AlertDescription>
                  ) : null}
                </Alert>
              ) : null}
              {!selected.canReply && !replyPending ? (
                <Alert>
                  <AlertTitle>
                    {selected.replyUnavailableReason ??
                      "Нет права отвечать в этот диалог"}
                  </AlertTitle>
                </Alert>
              ) : (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (canSubmit) onSend();
                  }}
                >
                  <Field>
                    <FieldLabel htmlFor={replyId} className="sr-only">
                      Ответ в {amoChannelLabels[selected.channel]}
                    </FieldLabel>
                    <InputGroup className="has-disabled:opacity-100">
                      <InputGroupTextarea
                        id={replyId}
                        name="reply"
                        autoComplete="off"
                        aria-label={`Ответ в ${amoChannelLabels[selected.channel]}`}
                        placeholder="Напишите сообщение…"
                        rows={2}
                        maxLength={5000}
                        value={draft}
                        readOnly={draftLocked}
                        onChange={(event) => onDraftChange(event.target.value)}
                        onKeyDown={(event) => {
                          if (
                            event.key === "Enter" &&
                            (event.ctrlKey || event.metaKey) &&
                            !event.nativeEvent.isComposing
                          ) {
                            event.preventDefault();
                            if (canSubmit) onSend();
                          }
                        }}
                      />
                      <InputGroupAddon
                        align="block-end"
                        className="justify-between"
                      >
                        <span className="text-xs text-muted-foreground">
                          {amoChannelLabels[selected.channel]} ·{" "}
                          {selected.participant}
                        </span>
                        <Button
                          type="submit"
                          size="sm"
                          disabled={!canSubmit}
                          aria-keyshortcuts="Control+Enter Meta+Enter"
                        >
                          <Send aria-hidden="true" />
                          {sending
                            ? "Отправляем…"
                            : replyPending
                              ? "Ждём подтверждения…"
                              : "Отправить"}
                        </Button>
                      </InputGroupAddon>
                    </InputGroup>
                  </Field>
                </form>
              )}
            </div>
          </>
        ) : (
          <InboxEmpty
            title={threads.length ? "Выберите диалог" : "Диалогов пока нет"}
          />
        )}
      </div>
    </section>
  );
}
