import { api } from "@/lib/api";
import type { ActionOutcome, JsonSchema, RecordData } from "@/lib/types";
import type { IntentStorage } from "@/features/commands/intent";
import { validVisitEditRequest, type VisitEditContext } from "./edit-model";
import { VisitEditSession } from "./edit-session";

export function isNoteOnlyRequest(request: Record<string, unknown>) {
  const patch = request.patch;
  return Boolean(
    patch &&
    typeof patch === "object" &&
    !Array.isArray(patch) &&
    Object.keys(patch).length === 1 &&
    typeof (patch as Record<string, unknown>).note === "string",
  );
}
export function visitCommentRequest(
  context: VisitEditContext,
  note: string,
  schema: JsonSchema,
) {
  const request = {
    networkId: context.networkId,
    mode: "edit",
    visitId: context.record.recordID,
    expectedRevision: context.record.revision,
    reason: "Изменение комментария к записи",
    patch: { note },
  };
  if (!validVisitEditRequest(request, context, schema))
    throw new Error("Не удалось подтвердить параметры комментария");
  return request;
}
export class VisitCommentSession {
  session: VisitEditSession;
  conflict = false;
  refreshing = false;
  private active = true;
  constructor(
    private context: VisitEditContext,
    private schema: JsonSchema,
    private storage: IntentStorage,
    private execute?: (
      code: string,
      request: Record<string, unknown>,
      key: string,
    ) => Promise<ActionOutcome>,
    private read: (path: string) => Promise<RecordData> = api,
  ) {
    this.session = this.create();
  }
  private create() {
    return new VisitEditSession(
      this.context,
      this.schema,
      this.storage,
      this.execute,
      this.read,
    );
  }
  get intent() {
    return this.session.intent;
  }
  get pending() {
    return this.session.pending || this.refreshing;
  }
  get foreignUnknown() {
    return (
      this.intent?.state === "unknown" &&
      !isNoteOnlyRequest(this.intent.request)
    );
  }
  get note() {
    return String(this.context.record.note ?? "");
  }
  stop() {
    this.active = false;
    this.session.stop();
  }
  async save(note: string) {
    if (this.conflict || this.foreignUnknown)
      return {
        error: "Сначала проверьте предыдущую операцию",
        conflict: this.conflict,
      };
    const request =
      this.intent?.state === "unknown"
        ? this.intent.request
        : visitCommentRequest(this.context, note, this.schema);
    const result = await this.session.submit(request);
    if ("error" in result) this.conflict = result.conflict;
    if ("record" in result) {
      this.context = { ...this.context, record: result.record };
      this.session.stop();
      this.session = this.create();
    }
    return result;
  }
  acceptFresh(record: RecordData) {
    if (
      !this.active ||
      this.pending ||
      this.conflict ||
      record.revision <= this.context.record.revision
    )
      return;
    if (this.intent?.state === "unknown") {
      const persisted = this.create();
      if (persisted.intent?.state === "unknown") {
        persisted.stop();
        return;
      }
      persisted.stop();
    }
    this.validate(record);
    this.context = { ...this.context, record };
    this.session.stop();
    this.session = this.create();
  }
  private validate(record: RecordData) {
    if (
      record.module !== "visits" ||
      record.recordID !== this.context.record.recordID ||
      record.network_id !== this.context.networkId ||
      record.branch_id !== this.context.branchId ||
      !Number.isSafeInteger(record.revision) ||
      record.revision < this.context.record.revision
    )
      throw new Error(
        "Принадлежность или версия записи изменилась. Обновите журнал.",
      );
  }
  async refreshForRetry() {
    if (!this.conflict || this.pending || this.intent?.state === "unknown")
      return null;
    this.refreshing = true;
    try {
      const fresh = await this.read(
        `/v1/records/visits/${this.context.record.recordID}?networkId=${this.context.networkId}`,
      );
      if (!this.active) return null;
      this.validate(fresh);
      this.context = { ...this.context, record: fresh };
      this.session.stop();
      this.session = this.create();
      this.conflict = false;
      return fresh;
    } finally {
      this.refreshing = false;
    }
  }
}
