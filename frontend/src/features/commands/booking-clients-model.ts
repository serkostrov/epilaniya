import { api, recordPath } from "@/lib/api";
import type { CursorRecordPage, RecordData, RecordPage } from "@/lib/types";
import { validateCursorRecordPage } from "@/features/records/record-list-cursor";
import type { Draft } from "./schema-model";

export const bookingClientFields = [
  { name: "lastName", label: "Фамилия" },
  { name: "firstName", label: "Имя" },
  { name: "middleName", label: "Отчество" },
  { name: "phone", label: "Телефон" },
  { name: "email", label: "Email" },
] as const;
export type BookingClientField = (typeof bookingClientFields)[number]["name"];
export type ClientReader = <T>(path: string) => Promise<T>;
export const bookingClientSearchScope = (context: {
  userId: string;
  actorId?: string;
  networkId: string;
  branchId: string;
  contextKey?: string;
}) =>
  JSON.stringify([
    context.userId,
    context.actorId ?? null,
    context.networkId,
    context.branchId,
    context.contextKey ?? null,
  ]);

/** A read may apply only to the same form/query and selection generation. */
export function bookingClientReadCurrent(
  started: { request: string; generation: number },
  current: {
    request: string;
    generation: number;
    mounted: boolean;
    disabled?: boolean;
  },
) {
  return (
    current.mounted &&
    !current.disabled &&
    started.request === current.request &&
    started.generation === current.generation
  );
}

export function bookingClientFieldValue(
  draft: Draft,
  field: BookingClientField,
) {
  if (field !== "phone" && field !== "email") return String(draft[field] ?? "");
  const contacts = Array.isArray(draft.contacts)
    ? (draft.contacts as Draft[])
    : [];
  return String(
    contacts.find((contact) => contact.kind === field)?.value ?? "",
  );
}

export function editBookingClientField(
  draft: Draft,
  field: BookingClientField,
  text: string,
): Draft {
  if (field !== "phone" && field !== "email") {
    const next: Draft = { ...draft, [field]: text };
    delete next.fullName;
    return next;
  }
  const contacts = Array.isArray(draft.contacts)
    ? (draft.contacts as Draft[])
    : [];
  const index = contacts.findIndex((contact) => contact.kind === field);
  const updated =
    index < 0
      ? text
        ? [
            ...contacts,
            {
              kind: field,
              value: text,
              ...(field === "phone" ? { primary: true } : {}),
            },
          ]
        : contacts
      : text
        ? contacts.map((contact, position) =>
            position === index ? { ...contact, value: text } : contact,
          )
        : contacts.filter((_, position) => position !== index);
  return { ...draft, contacts: updated };
}

function checkedClient(record: RecordData, networkId: string) {
  if (
    record.module !== "clients" ||
    record.network_id !== networkId ||
    !/^[1-9]\d*$/.test(record.recordID)
  )
    throw new Error("Не удалось проверить найденного клиента");
  return record;
}

/** Names and phones use the server's person search; email uses its public contact search. */
export async function searchBookingClients(
  networkId: string,
  field: BookingClientField,
  raw: string,
  read: ClientReader = api,
): Promise<RecordData[]> {
  const query = raw.trim();
  if (!query || query.length > 200) return [];
  if (field !== "email") {
    const page = await read<RecordPage>(
      recordPath("clients", networkId, {
        q: query,
        limit: 20,
        "filter.active": "true",
      }),
    );
    return page.records.map((record) => checkedClient(record, networkId));
  }
  const contacts = await read<RecordPage>(
    recordPath("client_contacts", networkId, {
      q: query,
      limit: 40,
      "filter.kind": "email",
      "filter.active": "true",
    }),
  );
  const ids = [
    ...new Set(
      contacts.records.map((contact) => {
        if (
          contact.module !== "client_contacts" ||
          contact.network_id !== networkId ||
          contact.kind !== "email" ||
          contact.active !== true ||
          typeof contact.client_id !== "string" ||
          !/^[1-9]\d*$/.test(contact.client_id)
        )
          throw new Error("Не удалось проверить найденные контакты");
        return contact.client_id;
      }),
    ),
  ];
  if (!ids.length) return [];
  const page = await read<RecordPage>(
    recordPath("clients", networkId, {
      ids: ids.join(","),
      limit: 40,
      "filter.active": "true",
    }),
  );
  return page.records.map((record) => {
    checkedClient(record, networkId);
    if (!ids.includes(record.recordID))
      throw new Error("Не удалось проверить найденного клиента");
    return record;
  });
}

export async function loadBookingClient(
  networkId: string,
  clientId: string,
  read: ClientReader = api,
) {
  if (!/^[1-9]\d*$/.test(clientId)) throw new Error("Клиент недоступен");
  const contacts: RecordData[] = [];
  const clientPromise = read<RecordData>(
    `/v1/records/clients/${encodeURIComponent(clientId)}?networkId=${encodeURIComponent(networkId)}`,
  );
  // Attach rejection handling immediately while the contact pages are being read.
  const clientResult = clientPromise.then(
    (client) => ({ client }),
    () => ({ client: undefined }),
  );
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = validateCursorRecordPage(
      await read<CursorRecordPage>(
        recordPath("client_contacts", networkId, {
          "filter.client_id": clientId,
          "filter.active": "true",
          pagination: "cursor",
          limit: 100,
          cursor,
        }),
      ),
      100,
    );
    for (const contact of page.records) {
      if (
        contact.module !== "client_contacts" ||
        contact.network_id !== networkId ||
        contact.client_id !== clientId ||
        contact.active !== true ||
        contacts.some((row) => row.recordID === contact.recordID)
      )
        throw new Error("Не удалось проверить контакты клиента");
      contacts.push(contact);
    }
    if (!page.hasMore) break;
    if (
      !page.nextCursor ||
      cursors.has(page.nextCursor) ||
      contacts.length >= 1000
    )
      throw new Error("Не удалось полностью прочитать контакты клиента");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  const { client } = await clientResult;
  if (
    !client ||
    checkedClient(client, networkId).recordID !== clientId ||
    client.active !== true
  )
    throw new Error("Клиент недоступен");
  return { client, contacts };
}

/** Preserve a stored combined name only when the record has no structured parts. */
export function bookingClientStoredName(client: RecordData): string {
  if (
    [client.last_name, client.first_name, client.middle_name].some(
      (value) => typeof value === "string" && value.trim(),
    )
  )
    return "";
  for (const value of [client.name_original, client.full_name])
    if (typeof value === "string" && value.trim()) return value;
  return "";
}

export function bookingClientSelectionDraft(
  draft: Draft,
  client: RecordData,
  contacts: RecordData[],
): Draft {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const storedName = bookingClientStoredName(client);
  const ordered = [...contacts].sort(
    (a, b) => Number(b.is_primary === true) - Number(a.is_primary === true),
  );
  const next: Draft = {
    ...draft,
    lastName: text(client.last_name),
    firstName: text(client.first_name),
    middleName: text(client.middle_name),
    contacts: ordered.map((contact) => ({
      kind: contact.kind,
      value: String(contact.raw_value ?? contact.normalized_value ?? ""),
      primary: contact.is_primary === true,
    })),
  };
  delete next.fullName;
  if (storedName) next.fullName = storedName;
  return next;
}

/** Clear only identity/contact draft values when switching existing-client bindings. */
export function clearBookingClientIdentityDraft(draft: Draft): Draft {
  const next: Draft = {
    ...draft,
    lastName: "",
    firstName: "",
    middleName: "",
    contacts: [],
  };
  delete next.fullName;
  return next;
}
