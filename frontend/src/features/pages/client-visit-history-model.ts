import { ApiError } from "@/lib/api";
import type { RecordData } from "@/lib/types";

export type ClientVisitContext = {
  networkId: string;
  branchId: string;
  clientId: string;
};
export type ClientVisitQuery = {
  from: string;
  to: string;
  page: number;
  limit: number;
};
export type ClientVisitRow = RecordData & {
  kind: "visit";
  reference: { module: "visits"; recordID: string };
  dateLocal: string | null;
  startsAt: string | null;
  startsAtLocal: string | null;
  endsAt: string | null;
  branchId: string;
  branchName: string | null;
  employeeName: string | null;
  serviceNames: string[];
  statusLabel: string | null;
  attendance: boolean | null;
  paymentState: string | null;
};
export type ClientVisitPage = {
  clientId: string;
  networkId: string;
  branchId: string | null;
  page: number;
  limit: number;
  total: number;
  records: ClientVisitRow[];
};
export class HistoryScopeError extends Error {}

/** Access loss or a mismatched server response invalidates the cached view. */
export function blocksCachedHistory(error: unknown): boolean {
  return error instanceof HistoryScopeError ||
    error instanceof ApiError && [401, 403, 404].includes(error.status);
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,18}$/.test(value);
const nullableText = (value: unknown) =>
  value === null || typeof value === "string";
export function validHistoryDate(value: string) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
  );
}
export function historyDateError(from: string, to: string) {
  if ((from && !validHistoryDate(from)) || (to && !validHistoryDate(to)))
    return "Укажите дату полностью";
  if (from && to && from > to)
    return "Начало периода должно быть не позже окончания";
  return "";
}
export function clientVisitHistoryPath(
  context: ClientVisitContext,
  query: ClientVisitQuery,
) {
  const params = new URLSearchParams({
    networkId: context.networkId,
    page: String(query.page),
    limit: String(query.limit),
    projection: "visit_records",
  });
  if (context.branchId) params.set("branchId", context.branchId);
  if (query.from) params.set("from", query.from);
  if (query.to) params.set("to", query.to);
  return `/v1/clients/${encodeURIComponent(context.clientId)}/visit-history?${params}`;
}
export function validateClientVisitPage(
  value: unknown,
  context: ClientVisitContext,
  query: ClientVisitQuery,
): ClientVisitPage {
  const fail = () => {
    throw new HistoryScopeError(
      "Сервер вернул историю другого клиента, филиала или некорректную страницу",
    );
  };
  if (
    !object(value) ||
    value.clientId !== context.clientId ||
    value.networkId !== context.networkId ||
    value.branchId !== (context.branchId || null) ||
    value.page !== query.page ||
    value.limit !== query.limit ||
    !Number.isSafeInteger(value.total) ||
    Number(value.total) < 0 ||
    !Array.isArray(value.records) ||
    value.records.length > query.limit
  )
    return fail();
  const seen = new Set<string>();
  const records = value.records.map((row: unknown) => {
    if (
      !object(row) ||
      row.kind !== "visit" ||
      !object(row.reference) ||
      !id(row.reference.recordID) ||
      row.reference.module !== "visits" ||
      row.recordID !== `${row.kind}:${row.reference.recordID}` ||
      seen.has(String(row.recordID)) ||
      !Number.isSafeInteger(row.revision) ||
      Number(row.revision) < 1 ||
      !id(row.branchId) ||
      (context.branchId && row.branchId !== context.branchId) ||
      ![
        "dateLocal",
        "startsAt",
        "startsAtLocal",
        "endsAt",
        "branchName",
        "employeeName",
        "statusLabel",
        "paymentState",
      ].every((key) => nullableText(row[key])) ||
      !Array.isArray(row.serviceNames) ||
      !row.serviceNames.every((name) => typeof name === "string") ||
      ![true, false, null].includes(row.attendance as boolean | null)
    )
      return fail();
    if (row.dateLocal !== null && !validHistoryDate(String(row.dateLocal)))
      return fail();
    seen.add(String(row.recordID));
    const validated = row as unknown as ClientVisitRow;
    return {
      ...validated,
      module: validated.reference.module,
      title: `Визит ${clientVisitDate(validated)}`,
    };
  });
  const expected = Math.min(
    query.limit,
    Math.max(0, Number(value.total) - (query.page - 1) * query.limit),
  );
  if (records.length !== expected) return fail();
  return {
    clientId: context.clientId,
    networkId: context.networkId,
    branchId: context.branchId || null,
    page: query.page,
    limit: query.limit,
    total: Number(value.total),
    records,
  };
}
/** Branch wall-clock values stay local; a missing time never becomes midnight. */
export function clientVisitDate(
  row: Pick<ClientVisitRow, "dateLocal" | "startsAtLocal">,
) {
  const local = row.startsAtLocal;
  const day =
    row.dateLocal ||
    (local && /^\d{4}-\d{2}-\d{2}[T ]/.test(local) ? local.slice(0, 10) : "");
  if (!day || !validHistoryDate(day)) return "Не указана";
  const label = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(new Date(`${day}T00:00:00Z`));
  return local && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(local)
    ? `${label}, ${local.slice(11, 16)}`
    : label;
}
export const clientVisitAttendance = (value: boolean | null) =>
  value === true ? "Пришёл" : value === false ? "Не пришёл" : "Нет данных";
export function validateHistoryDetail(
  value: unknown,
  row: ClientVisitRow,
  context: ClientVisitContext,
): RecordData {
  if (
    !object(value) ||
    value.module !== row.reference.module ||
    value.recordID !== row.reference.recordID ||
    String(value.network_id) !== context.networkId ||
    String(value.branch_id) !== row.branchId ||
    !Number.isSafeInteger(value.revision) ||
    Number(value.revision) < row.revision ||
    value.client_id !== context.clientId
  )
    throw new HistoryScopeError("Карточка визита изменилась. Обновите историю.");
  return value as RecordData;
}
