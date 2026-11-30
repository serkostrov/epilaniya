import { visitAttendanceStatuses } from "@/features/visits/visit-status";
import type { RecordData, Schema } from "@/lib/types";

const sourceLabels: Record<string, string> = {
  booked: "Ожидание клиента",
  arrived: "Клиент пришёл",
  no_show: "Клиент не пришёл",
  confirmed: "Клиент подтвердил",
};
const normalized = (value: string) => value.trim().toLocaleLowerCase("ru").replaceAll("ё", "е");
export const sourceStatusChoices = visitAttendanceStatuses.map((choice) => ({ ...choice, sourceValue: sourceLabels[choice.code] }));
export function selectedSourceStatus(value: string) {
  return sourceStatusChoices.find((choice) => normalized(choice.sourceValue) === normalized(value));
}
export function validSourceStatusScope(record: RecordData, networkId: string, branchId: string, allowed: string[], schema: Schema) {
  return record.module === "legacy_visits" && record.network_id === networkId && typeof record.branch_id === "string" && allowed.includes(record.branch_id) && (!branchId || record.branch_id === branchId) && schema.modules.some((module) => module.handle === "legacy_visits") && (!schema.permissions.readableModules || schema.permissions.readableModules.includes("legacy_visits"));
}

/** Only the selected status can change; other operator corrections remain byte-for-byte untouched. */
export function buildSourceStatusRequest(record: RecordData, networkId: string, status: string, reason: string) {
  if (!sourceStatusChoices.some((choice) => choice.sourceValue === status)) return { errors: { form: "Выберите статус" } };
  const trimmedReason = reason.trim();
  if (!trimmedReason || trimmedReason.length > 1000) return { errors: { reason: "Укажите причину длиной до 1000 символов" } };
  return { errors: {}, request: { networkId, legacyVisitId: record.recordID, expectedRevision: record.revision, reason: trimmedReason, patch: { status } } };
}
