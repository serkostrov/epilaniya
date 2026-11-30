import type {
  FieldDefinition,
  ModuleDefinition,
  RecordData,
} from "@/lib/types";
import { dealLabel } from "@/lib/deal-labels";

export type RecordPresentation = "record" | "settings";

export function presentationFieldAvailable(
  module: Pick<ModuleDefinition, "handle">,
  field: Pick<FieldDefinition, "name">,
  record: RecordData,
) {
  return (
    record[field.name] !== undefined ||
    (module.handle === "visits" &&
      ["client_id", "employee_id", "ends_at", "duration_minutes"].includes(
        field.name,
      ))
  );
}

const importTrackingFields = new Set([
  "user_id",
  "operation_id",
  "provider_payment_id",
  "provider_connection_id",
  "payment_intent_id",
  "source_system",
  "source_tenant",
  "source_record_id",
  "source_pipeline",
  "source_stage",
  "source_channel_raw",
  "source_company_yclients_id",
  "source_created_at_local",
  "source_updated_at_local",
  "source_file_sha256",
  "source_csv_record_ordinal",
  "source_key",
  "source_legacy_visit_id",
  "source_content_hash",
  "source_visit_json",
  "source_snapshot_json",
  "affects_client_balance",
  "source_category_tenant",
  "source_category_id",
  "source_category_name",
  "logical_candidate_key",
  "client_source_key",
  "review_state",
  "operator_correction_json",
  "import_run_id",
  "source_files",
  "source_checksums_json",
]);

// These references identify financial facts, rather than imported rows.
const financialFactModules = new Set([
  "accounting_entries",
  "attribution_entries",
  "payroll_lines",
]);
const integrationModules = new Set([
  "source_aliases",
  "integration_connections",
  "integration_events",
  "providers",
]);

/** Presentation only: backend authorization and stored values remain unchanged. */
export function presentationFieldVisibility(
  module: Pick<ModuleDefinition, "handle">,
  field: Pick<FieldDefinition, "name" | "read_only">,
  presentation: RecordPresentation = "record",
) {
  if (presentation === "settings" && !field.read_only) return true;
  if (integrationModules.has(module.handle)) return true;
  if (
    financialFactModules.has(module.handle) &&
    ["source_record_id", "source_entity"].includes(field.name)
  )
    return true;
  return (
    field.name !== "content_hash" &&
    !importTrackingFields.has(field.name) &&
    !field.name.startsWith("source_row_")
  );
}

export function presentationModuleLabel(
  module: Pick<ModuleDefinition, "handle" | "label">,
) {
  if (module.handle === "work_intervals") return "Аппараты и отсутствия";
  return module.handle === "legacy_visits" ? "Записи" : dealLabel(module.label);
}

export function presentationSourceLabel(field: string, value: unknown) {
  return field === "source_system" &&
    typeof value === "string" &&
    value.trim().toLowerCase() === "yclients"
    ? "Импорт"
    : value;
}

export const presentationFieldValueVisibility = (
  field: string,
  value: unknown,
) => !(field === "origin" && value === "import");

const technicalActionLabels: Record<string, string> = {
  "WF-27": "Перенести данные",
  "WF-34": "Изменить запись",
  "WF-35": "Дополнить плановый бюджет сделки",
  "WF-36": "Дополнить реквизиты товаров",
  "WF-37": "Перенести записи",
  "WF-38": "Перенести денежные операции",
};
export const presentationActionLabel = (action: {
  code: string;
  label: string;
}) => technicalActionLabels[action.code] ?? action.label;

/** Trim domain-record display only; action receipts and continuation requests use the original object. */
export function presentationResultValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(presentationResultValue);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const module =
    typeof record.module === "string" && typeof record.recordID === "string"
      ? { handle: record.module }
      : undefined;
  return Object.fromEntries(
    Object.entries(record)
      .filter(
        ([name, item]) =>
          !module ||
          (presentationFieldVisibility(module, { name, read_only: true }) &&
            presentationFieldValueVisibility(name, item)),
      )
      .map(([name, item]) => [
        name,
        presentationResultValue(
          module ? presentationSourceLabel(name, item) : item,
        ),
      ]),
  );
}

const internalActions = new Set([
  "WF-27",
  "WF-34",
  "WF-35",
  "WF-36",
  "WF-37",
  "WF-38",
]);
export const presentationActionVisibility = (code: string) =>
  !internalActions.has(code);
