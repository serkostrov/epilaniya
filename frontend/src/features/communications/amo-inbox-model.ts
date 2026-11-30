export type AmoChannel = "avito" | "telegram" | "instagram" | "vk" | "wazzup";

export const amoChannelLabels: Record<AmoChannel, string> = {
  avito: "Avito",
  telegram: "Telegram",
  instagram: "Instagram",
  vk: "ВКонтакте",
  wazzup: "Wazzup",
};

export type AmoThread = {
  id: string;
  revision?: number;
  branchId?: string;
  connectionId: string;
  sourceId: string;
  channel: AmoChannel;
  accountLabel: string;
  avatarRevision?: string | null;
  participant: string;
  client: { id: string; name: string } | null;
  deal: { id: string; name: string } | null;
  lastMessage: string;
  lastMessageAt: string;
  unreadCount: number;
  pendingSyncCount?: number;
  canReply: boolean;
  replyPending?: boolean;
  canLink?: boolean;
  routing?: {
    state: "pending" | "linked" | "manual_review" | "needs_configuration";
    mode?: "auto" | "manual";
    reason?: string;
  };
  assignedTo?: { id: string; name: string } | null;
  canClaim?: boolean;
  replyUnavailableReason?: string;
  historyFrom?: string;
};

export type AmoMessage = {
  id: string;
  revision?: number;
  operationKey?: string;
  threadId: string;
  /** Explicit association, never inferred from the client or chat alone. */
  dealId: string | null;
  direction: "in" | "out";
  authorName: string;
  authorOrigin?: "crm" | "amocrm";
  providerUserId?: string;
  text: string;
  createdAt: string;
  delivery?:
    | "queued"
    | "accepted"
    | "sent"
    | "delivered"
    | "read"
    | "failed"
    | "unknown";
  error?: string;
  attachments?: AmoAttachment[];
};

export type AmoAttachment = {
  id: string;
  name: string;
  kind?: "image" | "file" | "voice" | "audio" | "sticker" | "unsupported";
  size?: number;
  /** Same-origin authenticated endpoint; never the provider's private URL. */
  url?: string;
  unavailable?: "too_large" | "missing_source";
};

export type AmoInboxFilters = {
  query: string;
  channel: "all" | AmoChannel;
  status: "all" | "unread" | "unlinked";
};

export type AmoReplyScope = {
  userId: string;
  networkId: string;
  branchId: string;
};
export type AmoReplyIntent = Readonly<
  AmoReplyScope & {
    operationKey: string;
    threadId: string;
    connectionId: string;
    sourceId: string;
    channel: AmoChannel;
    clientId: string | null;
    dealId: string | null;
    text: string;
  }
>;

export function filterAmoThreads(
  threads: AmoThread[],
  filters: AmoInboxFilters,
) {
  const query = filters.query.trim().toLocaleLowerCase("ru");
  return threads.filter(
    (thread) =>
      (filters.channel === "all" || thread.channel === filters.channel) &&
      (filters.status !== "unread" || thread.unreadCount > 0) &&
      (filters.status !== "unlinked" || !thread.client || !thread.deal) &&
      (!query ||
        [
          thread.participant,
          thread.client?.name,
          thread.deal?.name,
          thread.accountLabel,
        ].some((value) => value?.toLocaleLowerCase("ru").includes(query))),
  );
}

export function amoMessagesForDeal(messages: AmoMessage[], dealId: string) {
  if (!dealId.trim()) return [];
  return messages.filter((message) => message.dealId === dealId);
}

export function createAmoReplyIntent(
  scope: AmoReplyScope,
  thread: AmoThread,
  text: string,
  operationKey: string,
): AmoReplyIntent {
  if (!thread.canReply) throw new Error("Отправка в этот диалог недоступна");
  if (
    ![
      scope.userId,
      scope.networkId,
      scope.branchId,
      thread.id,
      thread.connectionId,
      thread.sourceId,
      operationKey,
    ].every((value) => value.trim())
  )
    throw new Error("Не определён контекст отправки");
  if (!text.trim() || text.length > 5000)
    throw new Error("Введите сообщение до 5000 символов");
  // The queue must persist this exact recipient, body and key through an unknown
  // outcome. A later UI selection must never retarget the existing operation.
  return Object.freeze({
    ...scope,
    operationKey,
    threadId: thread.id,
    connectionId: thread.connectionId,
    sourceId: thread.sourceId,
    channel: thread.channel,
    clientId: thread.client?.id ?? null,
    dealId: thread.deal?.id ?? null,
    text,
  });
}
