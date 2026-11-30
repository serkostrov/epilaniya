import { api } from "@/lib/api";
import type { CursorRecordPage, Schema } from "@/lib/types";
import {
  canReadClientSummaryModule,
  loadSummaryContacts,
  summaryContacts,
} from "@/features/visits/visit-client-summary-model";
import { referenceIds } from "@/features/records/reference-options";
import {
  calendarReferenceScope,
  type CalendarReferenceRequest,
} from "./calendar-clients-loader";

export type CalendarClientPhoneSnapshot = {
  scope: string;
  phones: Record<string, string>;
};

export function canReadCalendarClientPhones(schema: Schema) {
  return ["clients", "client_contacts"].every((module) =>
    canReadClientSummaryModule(schema, module),
  );
}

export function calendarClientPhonesForScope(
  snapshot: CalendarClientPhoneSnapshot | undefined,
  request: CalendarReferenceRequest,
) {
  return canReadCalendarClientPhones(request.schema) &&
    snapshot?.scope === calendarReferenceScope(request)
    ? snapshot.phones
    : {};
}

/** Caller supplies only IDs from the current validated client reference snapshot. */
export async function loadCalendarClientPhones(
  request: CalendarReferenceRequest,
  read = api<CursorRecordPage>,
): Promise<CalendarClientPhoneSnapshot> {
  if (
    request.module !== "clients" ||
    !request.userId ||
    !/^[1-9]\d*$/.test(request.networkId) ||
    !/^[1-9]\d*$/.test(request.branchId) ||
    request.schema.actor.networkId !== request.networkId
  )
    throw new Error("Некорректная область загрузки телефонов календаря.");
  const scope = calendarReferenceScope(request);
  const phones: Record<string, string> = {};
  if (!canReadCalendarClientPhones(request.schema)) return { scope, phones };
  const ids = referenceIds(request.ids);
  // Bound per-client reads; never scan all contacts in the network.
  let index = 0;
  await Promise.all(
    Array.from({ length: Math.min(8, ids.length) }, async () => {
      while (index < ids.length) {
        const clientId = ids[index++];
        try {
          const records = await loadSummaryContacts(
            request.networkId,
            clientId,
            read,
          );
          const phone = summaryContacts(records, request.networkId, clientId)
            .phones[0];
          if (phone) phones[clientId] = phone.value;
        } catch {
          // An optional contact must not hide an otherwise accessible visit.
        }
      }
    }),
  );
  return { scope, phones };
}
