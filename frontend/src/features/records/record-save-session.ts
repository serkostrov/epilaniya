import { api, ApiError, saveRecord } from "@/lib/api";
import type { RecordData } from "@/lib/types";
import { referenceIds } from "./reference-options";

export type RecordEditorContext = {
  userId: string;
  networkId: string;
  module: string;
  branchId: string;
  recordId?: string;
};
export function recordEditorBranch({
  module,
  current,
  workspaceBranchId,
  createBranchId,
  allowedBranchIds,
}: {
  module: string;
  current?: RecordData;
  workspaceBranchId: string;
  createBranchId?: string;
  allowedBranchIds: readonly string[];
}): string | null {
  if (
    createBranchId !== undefined &&
    (module !== "visit_categories" || current)
  )
    return null;
  if (module !== "visit_categories") return workspaceBranchId;
  const branchId = current
    ? current.branch_id
    : (createBranchId ?? workspaceBranchId);
  if (typeof branchId !== "string" || !allowedBranchIds.includes(branchId))
    return null;
  try {
    referenceIds([branchId]);
  } catch {
    return null;
  }
  return branchId;
}
export function recordEditorStorageKey(context: RecordEditorContext) {
  return `epilaniya:record-intent:v1:${context.userId}:${context.networkId}:${context.module}:${context.recordId ?? "new"}${context.module === "visit_categories" ? `:${context.branchId}` : ""}`;
}
export function recordCreateContext(context: RecordEditorContext) {
  return context.module === "visit_categories" && !context.recordId
    ? { branchId: context.branchId }
    : undefined;
}
export function validRecordCreateContext(
  saved: unknown,
  context: RecordEditorContext,
) {
  const expected = recordCreateContext(context);
  return (
    !expected ||
    Boolean(
      saved &&
      typeof saved === "object" &&
      Object.keys(saved).length === 1 &&
      (saved as { branchId?: unknown }).branchId === expected.branchId,
    )
  );
}

/** A disposed editor cannot apply its response to a new user, branch or record. */
export class RecordSaveSession {
  private active = true;
  private pending = false;
  constructor(
    private context: RecordEditorContext,
    private save: typeof saveRecord = saveRecord,
    private read: (path: string) => Promise<RecordData> = api,
  ) {}
  stop() {
    this.active = false;
  }
  isActive() {
    return this.active;
  }
  async submit(
    values: Record<string, unknown>,
    current?: RecordData,
  ): Promise<{ saved: RecordData } | { ignored: true }> {
    if (!this.active || this.pending) return { ignored: true };
    if ((current?.recordID ?? undefined) !== this.context.recordId)
      throw new Error("Открытая запись изменилась");
    if (
      this.context.module === "visit_categories" &&
      current &&
      (current.module !== this.context.module ||
        current.network_id !== this.context.networkId ||
        current.branch_id !== this.context.branchId)
    )
      throw new Error("Категория относится к другому филиалу");
    this.pending = true;
    let received = false;
    try {
      const saved = await this.save(
        this.context.module,
        this.context.networkId,
        values,
        current,
        recordCreateContext(this.context),
      );
      if (!this.active) return { ignored: true };
      if (!saved?.recordID)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил сохранение",
        );
      if (this.context.module !== "visit_categories") return { saved };
      received = true;
      if (typeof saved.recordID !== "string")
        throw new Error("Некорректный ID категории");
      referenceIds([saved.recordID]);
      const matches = (row: RecordData) =>
        row.module === this.context.module &&
        row.network_id === this.context.networkId &&
        row.branch_id === this.context.branchId &&
        (!current || row.recordID === current.recordID) &&
        Number.isSafeInteger(row.revision) &&
        row.revision >= (current ? current.revision + 1 : 1) &&
        Object.entries(values).every(
          ([name, value]) =>
            JSON.stringify(row[name] ?? null) === JSON.stringify(value ?? null),
        );
      if (!matches(saved))
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил категорию выбранного филиала",
        );
      const fresh = await this.read(
        `/v1/records/visit_categories/${saved.recordID}?networkId=${this.context.networkId}`,
      );
      if (!this.active) return { ignored: true };
      if (
        fresh.recordID !== saved.recordID ||
        fresh.revision < saved.revision ||
        !matches(fresh)
      )
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Не удалось подтвердить актуальную категорию",
        );
      return { saved: fresh };
    } catch (failure) {
      if (!this.active) return { ignored: true };
      if (received)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Не удалось подтвердить актуальную категорию. Проверьте сохранение.",
        );
      throw failure;
    } finally {
      this.pending = false;
    }
  }
}
