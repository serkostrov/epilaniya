import type { RecordData } from "@/lib/types";

type Context = {
  networkId: string;
  branchId: string;
  canReadArchive: boolean;
  canReadVisits: boolean;
};
type Resolution =
  | { kind: "legacy" | "visit"; record: RecordData }
  | { kind: "ignored" }
  | { kind: "error"; message: string };

const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d*$/.test(value);

function matchesRecord(
  record: RecordData,
  module: string,
  id: string,
  context: Context,
): boolean {
  return Boolean(
    record &&
    record.module === module &&
    record.recordID === id &&
    record.network_id === context.networkId &&
    record.branch_id === context.branchId &&
    Number.isSafeInteger(record.revision) &&
    record.revision > 0,
  );
}

/** One instance belongs to one committed UI scope; a new click supersedes the old one. */
export class CalendarLegacyResolver {
  private generation = 0;
  private active = true;

  constructor(
    private context: Context,
    private read: (path: string) => Promise<RecordData>,
  ) {}

  cancel() {
    this.generation += 1;
  }

  stop() {
    this.active = false;
    this.cancel();
  }

  async resolve(id: string, minimumRevision: number): Promise<Resolution> {
    const generation = ++this.generation;
    const current = () => this.active && generation === this.generation;
    if (!this.active) return { kind: "ignored" };
    try {
      if (
        !this.context.canReadArchive ||
        !validId(id) ||
        !validId(this.context.networkId) ||
        !validId(this.context.branchId) ||
        !Number.isSafeInteger(minimumRevision) ||
        minimumRevision < 1
      )
        throw new Error("Запись недоступна в выбранном контексте");
      const search = new URLSearchParams({ networkId: this.context.networkId });
      const legacy = await this.read(
        `/v1/records/legacy_visits/${id}?${search}`,
      );
      if (!current()) return { kind: "ignored" };
      if (
        !matchesRecord(legacy, "legacy_visits", id, this.context) ||
        legacy.revision < minimumRevision
      )
        throw new Error("Не удалось подтвердить актуальную запись");
      if (legacy.visit_id == null || legacy.visit_id === "")
        return { kind: "legacy", record: legacy };
      if (!validId(legacy.visit_id) || !this.context.canReadVisits)
        throw new Error("Связанная запись недоступна в выбранном контексте");
      const visit = await this.read(
        `/v1/records/visits/${legacy.visit_id}?${search}`,
      );
      if (!current()) return { kind: "ignored" };
      if (
        !matchesRecord(visit, "visits", legacy.visit_id, this.context) ||
        visit.source_legacy_visit_id !== id
      )
        throw new Error("Не удалось подтвердить связанную запись");
      return { kind: "visit", record: visit };
    } catch (error) {
      if (!current()) return { kind: "ignored" };
      return {
        kind: "error",
        message:
          error instanceof Error ? error.message : "Не удалось открыть запись",
      };
    }
  }
}
