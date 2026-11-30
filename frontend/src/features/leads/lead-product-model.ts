import { api, executeAction, recordPath } from "@/lib/api";
import type { ActionOutcome, CursorRecordPage, RecordData } from "@/lib/types";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";
import { unknownOutcome } from "@/features/commands/intent";

export type ProductSelectionContext = {
  userId: string;
  networkId: string;
  leadId: string;
  clientId: string;
  branchId: string;
  workspaceBranchId: string;
  accessKey: string;
};
export type ProductSelectionRequest = {
  networkId: string;
  mode: "select_product";
  leadId: string;
  expectedRevision: number;
  clientProductId: string | null;
};
export type SelectionPlan = {
  version: 1;
  context: ProductSelectionContext;
  request: ProductSelectionRequest;
  key: string;
  state: "unknown" | "rejected";
};
export type ProductOption = { record: RecordData; label: string };
type Reader = <T>(path: string) => Promise<T>;
type Sender = (
  code: string,
  request: ProductSelectionRequest,
  key: string,
  actorId: string,
) => Promise<ActionOutcome>;
type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d*$/.test(value);
export const selectionContextKey = (c: ProductSelectionContext) =>
  JSON.stringify([
    c.userId,
    c.networkId,
    c.leadId,
    c.clientId,
    c.branchId,
    c.workspaceBranchId,
    c.accessKey,
  ]);
// One outstanding selection per actor/network. Opening another lead cannot reuse it.
const selectionTargetKey = (c: ProductSelectionContext) =>
  JSON.stringify([
    c.userId,
    c.networkId,
    c.leadId,
    c.clientId,
    c.branchId,
    c.workspaceBranchId,
  ]);
export const selectionStorageKey = (c: ProductSelectionContext) =>
  `epilaniya:lead-product:v1:${c.userId}:${c.networkId}`;
export function eligibleProduct(p: RecordData, c: ProductSelectionContext) {
  return (
    p.module === "client_products" &&
    p.network_id === c.networkId &&
    p.client_id === c.clientId &&
    id(p.recordID) &&
    p.kind === "package" &&
    ["active", "exhausted", "expired"].includes(String(p.state)) &&
    (p.allowed_branch_ids == null ||
      (Array.isArray(p.allowed_branch_ids) &&
        p.allowed_branch_ids.every(id) &&
        (!p.allowed_branch_ids.length ||
          p.allowed_branch_ids.includes(c.branchId))))
  );
}
export function remainingLabel(
  units: RecordData[],
  productId: string,
  networkId: string,
) {
  let total = 0n;
  for (const unit of units) {
    if (
      unit.module !== "client_product_units" ||
      unit.network_id !== networkId ||
      unit.client_product_id !== productId
    )
      throw new Error("Состав абонемента не соответствует выбранному клиенту");
    if (unit.unit_kind !== "procedure") continue;
    const raw = unit.remaining_quantity;
    if (typeof raw !== "string" || !/^\d+(\.\d{1,4})?$/.test(raw))
      throw new Error("Остаток абонемента требует проверки");
    const [whole, fraction = ""] = raw.split(".");
    total += BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, "0"));
  }
  const decimals = String(total % 10000n)
    .padStart(4, "0")
    .replace(/0+$/, "");
  return `${total / 10000n}${decimals ? `,${decimals}` : ""}`;
}
export function readSelectionPlan(
  storage: StorageLike,
  c: ProductSelectionContext,
): SelectionPlan | null {
  const raw = storage.getItem(selectionStorageKey(c));
  if (!raw) return null;
  const p = JSON.parse(raw) as SelectionPlan;
  if (
    p.version !== 1 ||
    !p.context ||
    p.request?.networkId !== p.context.networkId ||
    p.request.leadId !== p.context.leadId ||
    p.request.mode !== "select_product" ||
    !Number.isSafeInteger(p.request.expectedRevision) ||
    p.request.expectedRevision < 1 ||
    !(p.request.clientProductId === null || id(p.request.clientProductId)) ||
    typeof p.key !== "string" ||
    p.key.length < 8 ||
    !["unknown", "rejected"].includes(p.state) ||
    Object.keys(p.request).some(
      (k) =>
        ![
          "networkId",
          "mode",
          "leadId",
          "expectedRevision",
          "clientProductId",
        ].includes(k),
    )
  )
    throw new Error(
      "Незавершённый выбор относится к исходной сделке, клиенту и филиалу. Откройте их для повтора.",
    );
  if (selectionTargetKey(p.context) !== selectionTargetKey(c)) {
    if (p.state === "rejected") return null;
    throw new Error(
      "Незавершённый выбор относится к исходной сделке, клиенту и филиалу. Откройте их для повтора.",
    );
  }
  return p;
}
export class LeadProductSession {
  private active = true;
  private pending = false;
  private loading = false;
  private seen = new Set<string>();
  private cursors = new Set<string>();
  private cursor?: string;
  private started = false;
  private hasMore = true;
  public plan: SelectionPlan | null;
  constructor(
    public readonly context: ProductSelectionContext,
    private storage: StorageLike,
    private read: Reader = api,
    private send: Sender = executeAction,
  ) {
    if (
      ![
        context.userId,
        context.networkId,
        context.leadId,
        context.clientId,
        context.branchId,
      ].every(id)
    )
      throw new Error("Сделка требует подтверждённого клиента и филиала");
    this.plan = readSelectionPlan(storage, context);
  }
  stop() {
    this.active = false;
  }
  async page(
    canReadUnits: boolean,
  ): Promise<{ options: ProductOption[]; hasMore: boolean } | null> {
    if (!this.active || this.loading || (this.started && !this.hasMore))
      return null;
    this.loading = true;
    try {
      const page = validateCursorRecordPage(
        await this.read<CursorRecordPage>(
          recordPath("client_products", this.context.networkId, {
            "filter.client_id": this.context.clientId,
            "filter.kind": "package",
            pagination: "cursor",
            limit: 20,
            cursor: this.cursor,
          }),
        ),
        20,
      );
      if (!this.active) return null;
      if (
        page.records.some(
          (p) =>
            p.module !== "client_products" ||
            p.network_id !== this.context.networkId ||
            p.client_id !== this.context.clientId ||
            !id(p.recordID) ||
            this.seen.has(p.recordID),
        ) ||
        new Set(page.records.map((p) => p.recordID)).size !==
          page.records.length ||
        (page.nextCursor && this.cursors.has(page.nextCursor))
      )
        throw new Error("Список абонементов изменился; откройте сделку заново");
      const candidates = page.records.filter((p) =>
        eligibleProduct(p, this.context),
      );
      const options = await Promise.all(
        candidates.map(async (p) => {
          let suffix = "";
          if (canReadUnits) {
            const units: RecordData[] = [];
            const ids = new Set<string>();
            const cursors = new Set<string>();
            let cursor: string | undefined;
            do {
              const values = validateCursorRecordPage(
                await this.read<CursorRecordPage>(
                  recordPath("client_product_units", this.context.networkId, {
                    "filter.client_product_id": p.recordID,
                    pagination: "cursor",
                    limit: 100,
                    cursor,
                  }),
                ),
                100,
              );
              if (!this.active) return null;
              for (const unit of values.records) {
                if (!id(unit.recordID) || ids.has(unit.recordID))
                  throw new Error(
                    "Состав абонемента изменился; обновите список",
                  );
                ids.add(unit.recordID);
                units.push(unit);
              }
              if (values.nextCursor) {
                if (cursors.has(values.nextCursor))
                  throw new Error("Состав абонемента прочитан неполностью");
                cursors.add(values.nextCursor);
              }
              cursor = values.hasMore ? values.nextCursor! : undefined;
              if (units.length > 10000)
                throw new Error("Состав абонемента требует проверки");
            } while (cursor);
            suffix = ` · Остаток ${remainingLabel(units, p.recordID, this.context.networkId)}`;
          }
          const state =
            p.state === "expired"
              ? " · Истёк"
              : p.state === "exhausted"
                ? " · Исчерпан"
                : "";
          return {
            record: p,
            label: `${String(p.name_snapshot || p.code || "Абонемент")}${suffix}${state}`,
          };
        }),
      );
      if (!this.active) return null;
      page.records.forEach((p) => this.seen.add(p.recordID));
      if (page.nextCursor) this.cursors.add(page.nextCursor);
      this.cursor = page.nextCursor ?? undefined;
      this.started = true;
      this.hasMore = page.hasMore;
      return {
        options: options.filter((p): p is ProductOption => p !== null),
        hasMore: page.hasMore,
      };
    } finally {
      this.loading = false;
    }
  }
  async save(lead: RecordData, productId: string | null) {
    if (!this.active || this.pending) return null;
    this.plan = readSelectionPlan(this.storage, this.context);
    if (this.plan?.state === "unknown")
      throw new Error("Сначала повторите исходный выбор без изменений");
    if (
      lead.module !== "leads" ||
      lead.network_id !== this.context.networkId ||
      lead.recordID !== this.context.leadId ||
      lead.client_id !== this.context.clientId ||
      lead.branch_id !== this.context.branchId ||
      !Number.isSafeInteger(lead.revision) ||
      lead.revision < 1 ||
      !(productId === null || id(productId))
    )
      throw new Error("Контекст сделки изменился; обновите данные");
    return this.submit({
      version: 1,
      context: { ...this.context },
      request: {
        networkId: this.context.networkId,
        mode: "select_product",
        leadId: this.context.leadId,
        expectedRevision: lead.revision,
        clientProductId: productId,
      },
      key: crypto.randomUUID(),
      state: "unknown",
    });
  }
  async retry() {
    if (!this.active || this.pending || this.plan?.state !== "unknown")
      return null;
    return this.submit(this.plan);
  }
  private async submit(plan: SelectionPlan) {
    this.pending = true;
    try {
      // Persist before dispatch. Storage failure must prevent the write.
      this.storage.setItem(
        selectionStorageKey(this.context),
        JSON.stringify(plan),
      );
      this.plan = plan;
      try {
        const outcome = await this.send(
          "WF-03",
          { ...plan.request },
          plan.key,
          plan.context.userId,
        );
        const lead = outcome.result?.lead as RecordData | undefined;
        if (
          outcome.ok !== true ||
          !lead ||
          lead.module !== "leads" ||
          lead.network_id !== plan.context.networkId ||
          lead.recordID !== plan.context.leadId ||
          lead.client_id !== plan.context.clientId ||
          lead.branch_id !== plan.context.branchId ||
          (lead.selected_product_id ?? null) !== plan.request.clientProductId ||
          !Number.isSafeInteger(lead.revision) ||
          lead.revision < plan.request.expectedRevision
        )
          throw new Error("Ответ не подтвердил исходный выбор абонемента");
        this.storage.removeItem(selectionStorageKey(plan.context));
        this.plan = null;
        return this.active
          ? { lead, attention: outcome.result?.automation }
          : null;
      } catch (error) {
        const status = (error as { status?: number }).status;
        // Re-login must not erase a possibly committed operation.
        const unknown =
          unknownOutcome(error) ||
          status === 401 ||
          status === 403 ||
          ["ACTOR_CHANGED", "CONCURRENT_UPDATE"].includes(
            (error as { code?: string }).code ?? "",
          );
        this.plan = { ...plan, state: unknown ? "unknown" : "rejected" };
        this.storage.setItem(
          selectionStorageKey(plan.context),
          JSON.stringify(this.plan),
        );
        if (!this.active) return null;
        throw error;
      }
    } finally {
      this.pending = false;
    }
  }
}
