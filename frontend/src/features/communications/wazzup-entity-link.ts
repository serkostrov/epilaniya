import type { IntentStorage } from "@/features/commands/intent";

// Only our projected CRM IDs may become navigation targets; provider URLs are never followed.
export function wazzupEntityPath(
  payload: unknown,
  networkId: string,
  userId: string,
): string | undefined {
  if (typeof payload === "string") {
    if (payload.length > 10000) return;
    try {
      payload = JSON.parse(payload);
    } catch {
      return;
    }
  }
  if (!payload || typeof payload !== "object") return;
  const message = payload as {
    type?: unknown;
    data?: { userId?: unknown; entity?: { id?: unknown } };
  };
  if (
    message.type !== "WZ_OPEN_ENTITY" ||
    !message.data ||
    typeof message.data !== "object"
  )
    return;
  // IDs from Corteza exceed 2^53: an already rounded JS number cannot identify a user.
  if (typeof message.data.userId !== "string" || message.data.userId !== userId)
    return;
  const id = message.data.entity?.id;
  if (typeof id !== "string") return;
  const match = /^epilaniya:(\d+):(lead|client):(\d+)$/.exec(id);
  if (!match || match[1] !== networkId) return;
  return match[2] === "lead"
    ? `/leads?leadId=${match[3]}`
    : `/clients/${match[3]}`;
}

export function wazzupIframeOrigin(url: string): string | undefined {
  try {
    const target = new URL(url);
    if (
      target.protocol === "https:" &&
      !target.username &&
      !target.password &&
      (target.hostname === "app.wazzup24.com" ||
        target.hostname.endsWith(".wazzup24.com"))
    )
      return target.origin;
  } catch {}
}

export function wazzupMessagePath(
  event: Pick<MessageEvent, "data" | "origin" | "source">,
  scope: WazzupFrameScope,
): string | undefined {
  if (!currentWazzupFrame(event, scope)) return;
  return wazzupEntityPath(event.data, scope.networkId, scope.userId);
}

const numericId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,19}$/.test(value);
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const revision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export type WazzupFrameScope = {
  frameWindow: Window | null;
  frameOrigin: string;
  networkId: string;
  userId: string;
  context?: string;
  currentContext?: string;
};
function currentWazzupFrame(
  event: Pick<MessageEvent, "origin" | "source">,
  scope: WazzupFrameScope,
) {
  return Boolean(
    scope.frameWindow &&
    event.source === scope.frameWindow &&
    event.origin === scope.frameOrigin &&
    (scope.context === undefined || scope.context === scope.currentContext),
  );
}
export type WazzupChatAddress = {
  channelId: string;
  chatType: "telegram";
  chatId: string;
  integrationId?: string;
};
export function wazzupCreateEntityAddress(
  payload: unknown,
  userId: string,
): WazzupChatAddress | undefined {
  if (!numericId(userId)) return;
  if (typeof payload === "string") {
    if (payload.length > 10000) return;
    try {
      payload = JSON.parse(payload);
    } catch {
      return;
    }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const message = payload as { type?: unknown; data?: Record<string, unknown> };
  const data = message.data;
  if (
    message.type !== "WZ_CREATE_ENTITY" ||
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    typeof data.userId !== "string" ||
    data.userId !== userId ||
    data.chatType !== "telegram" ||
    !numericId(data.chatId) ||
    !uuid(data.channelId) ||
    (data.integrationId !== undefined && !uuid(data.integrationId))
  )
    return;
  return {
    channelId: data.channelId.toLowerCase(),
    chatType: "telegram",
    chatId: data.chatId,
    ...(data.integrationId !== undefined
      ? { integrationId: data.integrationId.toLowerCase() }
      : {}),
  };
}
export function wazzupCreateEntityMessage(
  event: Pick<MessageEvent, "data" | "origin" | "source">,
  scope: WazzupFrameScope,
) {
  if (!numericId(scope.networkId) || !currentWazzupFrame(event, scope)) return;
  return wazzupCreateEntityAddress(event.data, scope.userId);
}
export function wazzupLinkContextPath(
  networkId: string,
  address: WazzupChatAddress,
  clientId?: string,
) {
  if (
    !numericId(networkId) ||
    !uuid(address.channelId) ||
    address.chatType !== "telegram" ||
    !numericId(address.chatId) ||
    (clientId && !numericId(clientId))
  )
    throw new Error("Не удалось проверить адрес чата");
  const params = new URLSearchParams({
    networkId,
    channelId: address.channelId,
    chatType: address.chatType,
    chatId: address.chatId,
  });
  if (clientId) params.set("clientId", clientId);
  return `/v1/wazzup-link-context?${params}`;
}
export type WazzupLinkContext = {
  connectionId: string;
  branches: { recordID: string; name: string }[];
  existingClientId?: string;
  client: {
    recordID: string;
    label: string;
    revision: number;
    phones?: string[];
  } | null;
  deals: {
    recordID: string;
    label: string;
    revision: number;
    branchId: string;
  }[];
};
export function checkedWazzupLinkContext(
  value: unknown,
  selectedClientId?: string,
): WazzupLinkContext {
  if (!value || typeof value !== "object")
    throw new Error("Не удалось проверить связь чата");
  const context = value as WazzupLinkContext;
  if (
    !numericId(context.connectionId) ||
    !Array.isArray(context.branches) ||
    !context.branches.length ||
    context.branches.some(
      (branch) =>
        !branch ||
        !numericId(branch.recordID) ||
        typeof branch.name !== "string",
    ) ||
    new Set(context.branches.map((branch) => branch.recordID)).size !==
      context.branches.length ||
    (context.existingClientId !== undefined &&
      !numericId(context.existingClientId)) ||
    !Array.isArray(context.deals) ||
    context.deals.some(
      (deal) =>
        !deal ||
        !numericId(deal.recordID) ||
        !numericId(deal.branchId) ||
        !revision(deal.revision) ||
        typeof deal.label !== "string",
    ) ||
    new Set(context.deals.map((deal) => deal.recordID)).size !==
      context.deals.length ||
    (context.client !== null &&
      (!context.client ||
        !numericId(context.client.recordID) ||
        !revision(context.client.revision) ||
        typeof context.client.label !== "string" ||
        (context.client.phones !== undefined &&
          (!Array.isArray(context.client.phones) ||
            context.client.phones.some(
              (phone) => typeof phone !== "string",
            ))))) ||
    (selectedClientId && context.client?.recordID !== selectedClientId) ||
    (context.existingClientId &&
      context.client?.recordID !== context.existingClientId) ||
    (!context.client && context.deals.length > 0)
  )
    throw new Error("Не удалось проверить связь чата");
  return context;
}
export function wazzupLinkDefaultBranch(
  context: WazzupLinkContext,
  workspaceBranchId: string,
) {
  return context.branches.some(
    (branch) => branch.recordID === workspaceBranchId,
  )
    ? workspaceBranchId
    : context.branches.length === 1
      ? context.branches[0].recordID
      : "";
}
export function wazzupLinkReadCurrent(
  started: string,
  current: { scope: string; mounted: boolean; aborted?: boolean },
) {
  return current.mounted && !current.aborted && started === current.scope;
}
export function wazzupLinkRequest(
  networkId: string,
  address: WazzupChatAddress,
  context: WazzupLinkContext,
  branchId: string,
  dealIds: readonly string[],
  canLinkDeals: boolean,
) {
  const client = context.client;
  if (
    !client ||
    !context.branches.some((branch) => branch.recordID === branchId)
  )
    throw new Error("Выберите клиента и филиал");
  if (context.existingClientId && context.existingClientId !== client.recordID)
    throw new Error("Чат уже связан с другим клиентом");
  if (
    (!canLinkDeals && dealIds.length) ||
    new Set(dealIds).size !== dealIds.length
  )
    throw new Error("Нет права связывать выбранные сделки");
  const leads = [...dealIds].sort().map((leadId) => {
    const lead = context.deals.find(
      (deal) => deal.recordID === leadId && deal.branchId === branchId,
    );
    if (!lead) throw new Error("Выбранная сделка недоступна в этом филиале");
    return { leadId, expectedRevision: lead.revision };
  });
  return {
    networkId,
    mode: "wazzup_link_existing",
    branchId,
    connectionId: context.connectionId,
    channelId: address.channelId,
    chatType: "telegram",
    chatId: address.chatId,
    clientId: client.recordID,
    expectedClientRevision: client.revision,
    leads,
    confirm: true,
  };
}
export function validWazzupLinkRequest(
  request: Record<string, unknown>,
  networkId: string,
  address: WazzupChatAddress,
) {
  const leads = request.leads;
  return (
    request.networkId === networkId &&
    request.mode === "wazzup_link_existing" &&
    request.channelId === address.channelId &&
    request.chatType === "telegram" &&
    request.chatId === address.chatId &&
    numericId(request.branchId) &&
    numericId(request.connectionId) &&
    numericId(request.clientId) &&
    revision(request.expectedClientRevision) &&
    request.confirm === true &&
    Array.isArray(leads) &&
    leads.every(
      (lead) =>
        lead &&
        typeof lead === "object" &&
        numericId(lead.leadId) &&
        revision(lead.expectedRevision),
    ) &&
    new Set(leads.map((lead) => lead.leadId)).size === leads.length
  );
}
/** Separate original intents for each chat; never overwrite them when the iframe or actor changes. */
export function wazzupLinkIntentStorage(
  storage: IntentStorage,
  address: WazzupChatAddress,
): IntentStorage {
  const prefix = `epilaniya:wazzup-link:${address.channelId}:${address.chatId}:`;
  return {
    getItem: (key) => storage.getItem(prefix + key),
    setItem: (key, body) => storage.setItem(prefix + key, body),
    removeItem: (key) => storage.removeItem(prefix + key),
  };
}
