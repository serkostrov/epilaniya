import { api, ApiError, recordPath } from "@/lib/api";
import type { RecordData, RecordPage, Schema } from "@/lib/types";
import {
  defaultIncomeCategory,
  incomeCategoryDefinition,
  type IncomeCategoryPurpose,
} from "@/features/finance/income-category-default";
import { canonical } from "./intent";
import type { Draft } from "./schema-model";

const object = (value: unknown): Draft | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Draft)
    : null;
const reference = (value: unknown) =>
  typeof value === "string" && /^[1-9]\d*$/.test(value);

const salePurposes = {
  service: "services",
  retail: "goods",
  package: "packages",
  certificate: "certificates",
} as const;

export function commandIncomeCategoryPurpose(
  code: string,
  draft: Draft,
): IncomeCategoryPurpose | null {
  if (code === "WF-09") {
    if (draft.mode !== undefined && draft.mode !== "cash") return null;
    // A generic receipt may repay debt automatically. It is not an explicit top-up.
    return reference(draft.visitId) ? "services" : null;
  }
  if (code !== "WF-08" || !object(draft.payment)) return null;
  if (!Array.isArray(draft.items) || !draft.items.length) return null;
  const purposes = draft.items.map((item) => {
    const kind = object(item)?.kind;
    return typeof kind === "string" && Object.hasOwn(salePurposes, kind)
      ? salePurposes[kind as keyof typeof salePurposes]
      : undefined;
  });
  const purpose = purposes[0];
  if (!purpose || purposes.some((item) => item !== purpose)) return null;
  return reference(draft.visitId) && purpose !== "services" ? null : purpose;
}

export type CommandDefaultContext = {
  userId: string;
  networkId: string;
  branchId: string;
  code: string;
  actor: Schema["actor"];
  permissions: Schema["permissions"];
  contextKey?: string;
};
export function commandIncomeCategoryScope(
  context: CommandDefaultContext,
  draft: Draft,
): string {
  return canonical({
    ...context,
    request: {
      clientId: draft.clientId,
      branchId: draft.branchId,
      visitId: draft.visitId,
      saleId: draft.saleId,
      mode: draft.mode,
      purpose: commandIncomeCategoryPurpose(context.code, draft),
    },
  });
}

export type IncomeCategorySnapshot = {
  scope: string;
  networkId: string;
  purpose: IncomeCategoryPurpose;
  records: RecordData[];
};
/** Exact lookups return at most two rows, enough to reject ambiguity without truncation. */
export async function loadIncomeCategoryDefault(
  scope: string,
  networkId: string,
  purpose: IncomeCategoryPurpose,
  read: (path: string) => Promise<RecordPage> = api<RecordPage>,
): Promise<IncomeCategorySnapshot> {
  const definition = incomeCategoryDefinition[purpose];
  async function matching(field: "code" | "name", value: string) {
    const page = await read(
      recordPath("finance_categories", networkId, {
        "filter.kind": "income",
        "filter.active": "true",
        [`filter.${field}`]: value,
        limit: 2,
      }),
    );
    if (
      !page ||
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      page.offset !== 0 ||
      page.limit !== 2 ||
      !Array.isArray(page.records) ||
      page.records.length !== Math.min(2, page.total) ||
      page.records.some(
        (record) =>
          record.module !== "finance_categories" ||
          record.network_id !== networkId ||
          record.kind !== "income" ||
          record.active !== true ||
          !reference(record.recordID) ||
          record[field] !== value,
      )
    )
      throw new ApiError(
        502,
        "INVALID_RESPONSE",
        "Не удалось подтвердить статьи прихода текущей сети",
      );
    return page;
  }
  const coded = await matching("code", definition.code);
  const records = coded.total
    ? coded.records
    : (await matching("name", definition.name)).records;
  return { scope, networkId, purpose, records };
}

export type IncomeCategorySelection = {
  manual: boolean;
  automatic?: { value: string; scope: string; purpose: IncomeCategoryPurpose };
};
function categoryField(code: string, draft: Draft) {
  return code === "WF-09"
    ? draft
    : code === "WF-08"
      ? object(draft.payment)
      : null;
}
export function initialIncomeCategorySelection(
  code: string,
  draft: Draft,
): IncomeCategorySelection {
  return { manual: Boolean(categoryField(code, draft)?.categoryId) };
}
export function incomeCategoryDraftEdit(
  code: string,
  previous: Draft,
  next: Draft,
  selection: IncomeCategorySelection,
): IncomeCategorySelection {
  const before = categoryField(code, previous),
    after = categoryField(code, next);
  if (!after) return { manual: false };
  if (!before) return initialIncomeCategorySelection(code, next);
  return before.categoryId !== after.categoryId ||
    Object.hasOwn(before, "categoryId") !== Object.hasOwn(after, "categoryId")
    ? { manual: true }
    : selection;
}
function withCategory(code: string, draft: Draft, value: string | null): Draft {
  const field = { ...categoryField(code, draft) };
  if (value === null) delete field.categoryId;
  else field.categoryId = value;
  return code === "WF-09" ? field : { ...draft, payment: field };
}

/** Apply only to the current editable draft; submitted/reviewed bodies stay fixed. */
export function applyIncomeCategoryDefault(
  code: string,
  draft: Draft,
  selection: IncomeCategorySelection,
  context: { scope: string; networkId: string },
  snapshot: IncomeCategorySnapshot | undefined,
  editable: boolean,
): { draft: Draft; selection: IncomeCategorySelection } {
  const unchanged = { draft, selection };
  if (!editable || selection.manual) return unchanged;
  const field = categoryField(code, draft);
  if (!field) return unchanged;
  if (field.categoryId && field.categoryId !== selection.automatic?.value)
    return unchanged;
  const purpose = commandIncomeCategoryPurpose(code, draft);
  const matches = Boolean(
    snapshot &&
    snapshot.scope === context.scope &&
    snapshot.networkId === context.networkId &&
    snapshot.purpose === purpose,
  );
  const candidate =
    matches && purpose
      ? defaultIncomeCategory(snapshot!.records, context.networkId, purpose)
      : "";
  if (!purpose || !matches || !candidate) {
    if (
      selection.automatic &&
      (!purpose ||
        selection.automatic.scope !== context.scope ||
        selection.automatic.purpose !== purpose ||
        (matches && !candidate))
    )
      return {
        draft: withCategory(code, draft, null),
        selection: { manual: false },
      };
    return unchanged;
  }
  return {
    draft:
      field.categoryId === candidate
        ? draft
        : withCategory(code, draft, candidate),
    selection: {
      manual: false,
      automatic: { value: candidate, scope: context.scope, purpose: purpose! },
    },
  };
}

/** The configured unknown source is a real network record, never a synthetic ID. */
export async function loadUnknownBookingSource(
  networkId: string,
  read: (path: string) => Promise<RecordPage> = api<RecordPage>,
): Promise<string | null> {
  const page = await read(
    recordPath("channels", networkId, {
      "filter.is_unknown": "true",
      "filter.active": "true",
      limit: 2,
    }),
  );
  if (page.total !== 1 || page.records.length !== 1) return null;
  const row = page.records[0];
  return row.module === "channels" &&
    row.network_id === networkId &&
    row.is_unknown === true &&
    row.active === true &&
    reference(row.recordID)
    ? row.recordID
    : null;
}
