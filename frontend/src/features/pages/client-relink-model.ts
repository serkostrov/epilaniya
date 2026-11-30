import type { ActionOutcome } from "@/lib/types";
import type { ClientProfileContext } from "./client-profile-model";
export type RelinkContext = ClientProfileContext & { leadId?: string };
export type PhoneMatch = {
  normalizedPhone: string;
  match: null | { clientId: string; name: string; phone: string };
  deals: {
    leadId: string;
    label: string;
    revision: number;
    branchId: string;
  }[];
};
export type RelinkPreview = {
  previewHash: string;
  sourceClientId: string;
  targetClientId: string;
  targetClientName: string;
  leadId: string;
  leadLabel: string;
  expectedRevision: number;
  counts: Record<string, number>;
};
export type RelinkResult = {
  mode: "relink_client";
  state: "linked";
  sourceClientId: string;
  targetClientId: string;
  clientId: string;
  leadId: string;
  threadIds: string[];
};
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d*$/.test(value);
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
export function normalizedLookupPhone(value: string) {
  const digits = value.replace(/[\s()+.\-]/g, "");
  if (/^[78]\d{10}$/.test(digits)) return `+7${digits.slice(1)}`;
  if (/^9\d{9}$/.test(digits)) return `+7${digits}`;
  if (/^[1-9]\d{10,14}$/.test(digits)) return `+${digits}`;
  return null;
}
export function humanPhone(phone: string) {
  const normalized = normalizedLookupPhone(phone);
  return normalized && /^\+7\d{10}$/.test(normalized)
    ? `+7 (${normalized.slice(2, 5)}) ${normalized.slice(5, 8)}-${normalized.slice(8, 10)}-${normalized.slice(10)}`
    : phone;
}
export const relinkScope = (context: RelinkContext) => ({
  userId: context.userId,
  networkId: context.networkId,
  code: `WF-03:client-relink:${context.branchId || "network"}:${context.clientId}:${context.leadId || "choose"}`,
});
export function phoneMatchPath(context: RelinkContext, phone: string) {
  const normalized = normalizedLookupPhone(phone);
  if (!normalized) return null;
  return `/v1/client-phone-match?${new URLSearchParams({ networkId: context.networkId, clientId: context.clientId, phone: normalized, ...(context.leadId ? { leadId: context.leadId } : {}) })}`;
}
export function parsePhoneMatch(
  value: unknown,
  phone: string,
  sourceClientId: string,
): PhoneMatch {
  if (
    object(value) &&
    value.normalizedPhone === phone &&
    Array.isArray(value.deals) &&
    value.deals.every(
      (deal) =>
        object(deal) &&
        id(deal.leadId) &&
        typeof deal.label === "string" &&
        Number.isSafeInteger(deal.revision) &&
        Number(deal.revision) > 0 &&
        id(deal.branchId),
    ) &&
    (value.match === null ||
      (object(value.match) &&
        id(value.match.clientId) &&
        value.match.clientId !== sourceClientId &&
        typeof value.match.name === "string" &&
        typeof value.match.phone === "string" &&
        normalizedLookupPhone(value.match.phone) === phone))
  )
    return value as PhoneMatch;
  throw new Error("Не удалось подтвердить клиента по номеру телефона.");
}
export function relinkLead(match: PhoneMatch, currentLeadId?: string) {
  if (currentLeadId)
    return match.deals.some((deal) => deal.leadId === currentLeadId)
      ? currentLeadId
      : "";
  return match.deals.length === 1 ? match.deals[0].leadId : "";
}
export function relinkPreviewPath(
  context: RelinkContext,
  targetClientId: string,
  leadId: string,
  phone: string,
) {
  return `/v1/client-relink-preview?${new URLSearchParams({ networkId: context.networkId, sourceClientId: context.clientId, targetClientId, leadId, phone })}`;
}
export function parseRelinkPreview(
  value: unknown,
  context: RelinkContext,
  targetClientId: string,
  leadId: string,
): RelinkPreview {
  if (
    object(value) &&
    value.sourceClientId === context.clientId &&
    value.targetClientId === targetClientId &&
    value.leadId === leadId &&
    (!context.leadId || value.leadId === context.leadId) &&
    typeof value.previewHash === "string" &&
    value.previewHash.length > 0 &&
    typeof value.targetClientName === "string" &&
    typeof value.leadLabel === "string" &&
    Number.isSafeInteger(value.expectedRevision) &&
    Number(value.expectedRevision) > 0 &&
    object(value.counts) &&
    Object.values(value.counts).every(
      (count) => Number.isSafeInteger(count) && Number(count) >= 0,
    )
  )
    return value as RelinkPreview;
  throw new Error(
    "Предпросмотр не соответствует выбранной сделке. Повторите проверку.",
  );
}
export function relinkRequest(
  context: RelinkContext,
  preview: RelinkPreview,
  phone: string,
) {
  return {
    networkId: context.networkId,
    mode: "relink_client",
    expectedActorId: context.userId,
    sourceClientId: context.clientId,
    targetClientId: preview.targetClientId,
    leadId: preview.leadId,
    phone,
    expectedRevision: preview.expectedRevision,
    previewHash: preview.previewHash,
    confirm: true,
  };
}
export function validRelinkRequest(
  request: Record<string, unknown>,
  context: RelinkContext,
) {
  return (
    Object.keys(request).every((key) =>
      [
        "networkId",
        "mode",
        "expectedActorId",
        "sourceClientId",
        "targetClientId",
        "leadId",
        "phone",
        "expectedRevision",
        "previewHash",
        "confirm",
      ].includes(key),
    ) &&
    request.networkId === context.networkId &&
    request.expectedActorId === context.userId &&
    request.sourceClientId === context.clientId &&
    request.mode === "relink_client" &&
    id(request.targetClientId) &&
    request.targetClientId !== context.clientId &&
    id(request.leadId) &&
    (!context.leadId || request.leadId === context.leadId) &&
    typeof request.phone === "string" &&
    normalizedLookupPhone(request.phone) === request.phone &&
    Number.isSafeInteger(request.expectedRevision) &&
    Number(request.expectedRevision) > 0 &&
    typeof request.previewHash === "string" &&
    request.previewHash.length > 0 &&
    request.confirm === true
  );
}
export function confirmedRelink(
  outcome: ActionOutcome,
  request: Record<string, unknown>,
): RelinkResult | null {
  const result = outcome.result;
  return outcome.ok === true &&
    result?.mode === "relink_client" &&
    result.state === "linked" &&
    result.sourceClientId === request.sourceClientId &&
    result.targetClientId === request.targetClientId &&
    result.clientId === request.targetClientId &&
    result.leadId === request.leadId &&
    Array.isArray(result.threadIds) &&
    result.threadIds.every(id)
    ? (result as RelinkResult)
    : null;
}
/** Each read generation rejects a late provider even when AbortSignal is ignored. */
export class RelinkReadSession {
  private active = true;
  private generation = 0;
  private controller?: AbortController;
  stop() {
    this.active = false;
    this.cancel();
  }
  cancel() {
    this.generation++;
    this.controller?.abort();
  }
  async read<T>(
    path: string,
    fetch: (path: string, signal: AbortSignal) => Promise<T>,
  ) {
    this.cancel();
    const generation = this.generation;
    const controller = new AbortController();
    this.controller = controller;
    try {
      const value = await fetch(path, controller.signal);
      return this.active &&
        generation === this.generation &&
        !controller.signal.aborted
        ? value
        : undefined;
    } catch (error) {
      if (
        !this.active ||
        generation !== this.generation ||
        controller.signal.aborted
      )
        return undefined;
      throw error;
    }
  }
}
