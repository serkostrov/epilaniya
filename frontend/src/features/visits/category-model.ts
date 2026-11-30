import { api, recordPath } from "@/lib/api";
import type { RecordData, RecordPage, Schema } from "@/lib/types";
import { referenceIds } from "@/features/records/reference-options";

export function canReadVisitCategories(schema: Schema) {
  return (
    schema.modules.some((module) => module.handle === "visit_categories") &&
    Boolean(schema.permissions.readableModules?.includes("visit_categories"))
  );
}

export function visitCategoryIds(value: unknown): string[] {
  if (value == null) return [];
  if (
    !Array.isArray(value) ||
    value.length > 50 ||
    value.some((id) => typeof id !== "string")
  )
    throw new Error("Укажите не более 50 категорий записи");
  const ids = referenceIds(value as string[]);
  if (ids.length !== value.length)
    throw new Error("Категории записи повторяются");
  return ids;
}
export function sameVisitCategories(left: unknown, right: unknown) {
  try {
    return (
      JSON.stringify(visitCategoryIds(left)) ===
      JSON.stringify(visitCategoryIds(right))
    );
  } catch {
    return false;
  }
}
export async function loadVisitCategoryLabels(
  networkId: string,
  branchId: string,
  input: readonly string[],
  read: (path: string) => Promise<RecordPage> = api,
) {
  const ids = referenceIds(input);
  if (ids.length > 100) throw new Error("Слишком много категорий для проверки");
  if (!ids.length) return [];
  const page = await read(
    recordPath("visit_categories", networkId, {
      ids: ids.join(","),
      limit: 100,
      "filter.branch_id": branchId,
    }),
  );
  if (
    !Array.isArray(page.records) ||
    page.total !== page.records.length ||
    new Set(page.records.map((row) => row.recordID)).size !==
      page.records.length ||
    page.records.some(
      (row) =>
        !ids.includes(row.recordID) ||
        row.module !== "visit_categories" ||
        row.network_id !== networkId ||
        row.branch_id !== branchId ||
        typeof row.name !== "string" ||
        !row.name.trim() ||
        typeof row.active !== "boolean",
    )
  )
    throw new Error("Не удалось проверить категории записи");
  // A missing current category remains selected until an explicit removal.
  return page.records;
}
export async function selectableVisitCategory(
  networkId: string,
  branchId: string,
  id: string,
  existing: readonly string[],
  read?: (path: string) => Promise<RecordPage>,
): Promise<RecordData> {
  const [record] = await loadVisitCategoryLabels(
    networkId,
    branchId,
    [id],
    read,
  );
  if (!record || (!record.active && !existing.includes(id)))
    throw new Error("Категория недоступна для выбора");
  return record;
}

export class VisitCategorySelection {
  private active = true;
  private pending = false;
  constructor(
    private networkId: string,
    private branchId: string,
    private existing: readonly string[],
    private read?: (path: string) => Promise<RecordPage>,
  ) {}
  stop() {
    this.active = false;
  }
  async choose(
    id: string,
  ): Promise<{ record: RecordData } | { ignored: true }> {
    if (!this.active || this.pending) return { ignored: true };
    this.pending = true;
    try {
      const record = await selectableVisitCategory(
        this.networkId,
        this.branchId,
        id,
        this.existing,
        this.read,
      );
      return this.active ? { record } : { ignored: true };
    } catch (failure) {
      if (!this.active) return { ignored: true };
      throw failure;
    } finally {
      this.pending = false;
    }
  }
}
