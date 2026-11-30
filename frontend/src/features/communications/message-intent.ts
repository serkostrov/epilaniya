import {
  canonical,
  persistIntent,
  readIntent,
  settleIntent,
  type Intent,
  type IntentScope,
  type IntentStorage,
} from "@/features/commands/intent";

type Target = Record<string, unknown>;

export function messageIntentScope(
  base: IntentScope,
  target: Target,
): IntentScope {
  const client = String(target.clientId ?? "");
  const connection = String(target.connectionId ?? "");
  const thread = String(target.threadId ?? "");
  const channel = String(target.channelCode ?? "");
  const contact = String(target.contactId ?? "");
  if (!client || !connection || (!thread && (!channel || !contact)))
    throw new Error("Не определён диалог для сохранения сообщения.");
  return {
    userId: base.userId,
    networkId: base.networkId,
    code: `WF-18:message:${encodeURIComponent(
      canonical([
        client,
        connection,
        thread ? ["thread", thread] : ["new", channel, contact],
      ]),
    )}`,
  };
}

export function sameMessageConversation(
  request: Target,
  target: Target,
  networkId: string,
  conversationChannel?: string,
) {
  if (
    request.mode !== "message" ||
    request.networkId !== networkId ||
    String(request.clientId) !== String(target.clientId) ||
    String(request.connectionId) !== String(target.connectionId)
  )
    return false;
  if (request.threadId)
    return String(request.threadId) === String(target.threadId ?? "");
  // A lost response to opening a chat can leave an existing thread on reload.
  // Retrying still uses the original contact, branch, request and operation key.
  return (
    String(request.contactId) === String(target.contactId) &&
    String(request.channelCode ?? "") ===
      String(conversationChannel ?? target.channelCode ?? "")
  );
}

function migrateLegacyMessage(storage: IntentStorage, base: IntentScope) {
  const legacy = readIntent(storage, { ...base, code: "WF-18" });
  if (!legacy || legacy.request.mode !== "message") return;
  const scope = messageIntentScope(base, legacy.request);
  const existing = readIntent(storage, scope);
  // Never overwrite a second saved operation or discard the legacy copy.
  if (
    existing &&
    (existing.key !== legacy.key ||
      canonical(existing.request) !== canonical(legacy.request))
  )
    return;
  const migrated: Intent = { ...legacy, ...scope };
  persistIntent(storage, migrated);
  // Clear only after the exact copy has been persisted and read back.
  const copy = readIntent(storage, scope);
  if (
    copy?.key === legacy.key &&
    canonical(copy.request) === canonical(legacy.request)
  )
    settleIntent(storage, legacy, "clear", true);
}

export function readMessageIntent(
  storage: IntentStorage,
  base: IntentScope,
  target: Target,
  conversationChannel?: string,
): Intent | null {
  migrateLegacyMessage(storage, base);
  const valid = (request: Target) =>
    sameMessageConversation(
      request,
      target,
      base.networkId,
      conversationChannel,
    );
  const current = readIntent(storage, messageIntentScope(base, target), valid);
  if (current?.state === "unknown" || !target.threadId || !conversationChannel)
    return current;
  const openedChat = readIntent(
    storage,
    messageIntentScope(base, {
      ...target,
      threadId: undefined,
      channelCode: conversationChannel,
    }),
    valid,
  );
  return openedChat?.state === "unknown" ? openedChat : current;
}
