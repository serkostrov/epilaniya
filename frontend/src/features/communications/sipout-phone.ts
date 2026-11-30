import type { RecordData } from "@/lib/types";

export type DialablePhone = {
  recordID: string;
  number: string;
  label: string;
  primary: boolean;
};

const E164_PHONE = /^\+[1-9]\d{7,14}$/;

export function dialablePhones(
  contacts: RecordData[],
  clientId: string,
  networkId: string,
): DialablePhone[] {
  const seen = new Set<string>();
  const phones: DialablePhone[] = [];

  for (const contact of contacts) {
    if (
      String(contact.client_id ?? "") !== clientId ||
      (contact.network_id && String(contact.network_id) !== networkId) ||
      contact.kind !== "phone" ||
      contact.active === false ||
      String(contact.active) === "false" ||
      String(contact.active) === "0"
    ) {
      continue;
    }
    const number = String(contact.normalized_value ?? "").trim();
    if (!E164_PHONE.test(number) || seen.has(number)) continue;
    seen.add(number);
    const raw = String(contact.raw_value ?? "").trim();
    phones.push({
      recordID: contact.recordID,
      number,
      label: raw || number,
      primary:
        contact.is_primary === true ||
        String(contact.is_primary) === "true" ||
        String(contact.is_primary) === "1",
    });
  }

  return phones.sort((a, b) => Number(b.primary) - Number(a.primary));
}
