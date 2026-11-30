import type { Draft } from "./schema-model";

export const defaultClientCreateFields = [
  "lastName",
  "firstName",
  "middleName",
  "contacts",
  "birthDate",
  "personalDiscountBps",
  "responsibleEmployeeId",
  "note",
] as const;

export function clientCreateName(value: Draft) {
  const parts = [value.lastName, value.firstName, value.middleName]
    .filter((part) => typeof part === "string" && part.trim())
    .map((part) => String(part).trim());
  return (
    parts.join(" ") || String(value.fullName ?? "").trim() || "Новый клиент"
  );
}

export function clientCreateContacts(value: Draft): Draft[] {
  return Array.isArray(value.contacts) ? (value.contacts as Draft[]) : [];
}

/** Changing one compact contact preserves all other contacts and their metadata. */
export function changeClientCreateContact(
  value: Draft,
  kind: "phone" | "email",
  text: string,
): Draft {
  const contacts = clientCreateContacts(value);
  const index = contacts.findIndex((contact) => contact.kind === kind);
  const next =
    index >= 0
      ? text
        ? contacts.map((contact, position) =>
            position === index ? { ...contact, value: text } : contact,
          )
        : contacts.filter((_, position) => position !== index)
      : text
        ? [
            ...contacts,
            {
              kind,
              value: text,
              ...(kind === "phone" ? { primary: true } : {}),
            },
          ]
        : contacts;
  return { ...value, contacts: next };
}

export function needsFullClientContacts(value: Draft) {
  const contacts = clientCreateContacts(value);
  return contacts.some(
    (contact, index) =>
      !["phone", "email"].includes(String(contact.kind)) ||
      contacts.findIndex((other) => other.kind === contact.kind) !== index,
  );
}
