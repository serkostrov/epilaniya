import type { RecordData } from "@/lib/types";
import { canonical, intentStorageKey, type Intent, type IntentStorage } from "@/features/commands/intent";

export function phoneRequest(networkId: string, client: RecordData, contact: RecordData, value: string, branchId = "") {
  return {
    networkId,
    ...(branchId ? { branchId } : {}),
    clientId: client.recordID,
    expectedRevision: client.revision,
    phoneChange: { contactId: contact.recordID, expectedRevision: contact.revision, value: value.trim() },
  };
}
export function phoneIntentStorage(storage: IntentStorage): IntentStorage {
  const key = (value: string) => `epilaniya:client-phone:${value}`;
  return {
    getItem: (value) => storage.getItem(key(value)),
    setItem: (value, body) => storage.setItem(key(value), body),
    removeItem: (value) => storage.removeItem(key(value)),
  };
}
export function validPhoneRequest(request: Record<string, unknown>) {
  const change = request.phoneChange as Record<string, unknown> | undefined;
  return /^\d+$/.test(String(request.clientId ?? "")) && Number.isInteger(request.expectedRevision) && Number(request.expectedRevision) > 0 &&
    Boolean(change && /^\d+$/.test(String(change.contactId ?? "")) && Number.isInteger(change.expectedRevision) && Number(change.expectedRevision) > 0 && typeof change.value === "string" && change.value.trim());
}
// A late response must not erase or overwrite a newer saved operation.
export function settlePhoneIntent(storage: IntentStorage, intent: Intent, rejected?: Intent) {
  const key = intentStorageKey(intent);
  const saved = storage.getItem(key);
  if (!saved || canonical(JSON.parse(saved)) !== canonical(intent)) return;
  if (rejected) storage.setItem(key, JSON.stringify(rejected));
  else storage.removeItem(key);
}
