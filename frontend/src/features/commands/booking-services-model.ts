import type { RecordData } from "@/lib/types";
import type { Draft } from "./schema-model";

export type BookingService = {
  id: string;
  name: string;
  category: string;
  priceMinor: string | null;
  durationMinutes: number | null;
  requiresResource: boolean;
};

const active = (value: unknown) => value === true || value === "true";
const id = (value: unknown) =>
  typeof value === "string" && /^\d+$/.test(value) ? value : "";

/** A branch offer and an employee assignment are the same gates used by WF-04. */
export function bookingServiceCatalog(
  services: RecordData[],
  offers: RecordData[],
  assignments: RecordData[] | null,
): BookingService[] {
  const byService = new Map<string, RecordData[]>();
  for (const offer of offers) {
    if (!active(offer.active)) continue;
    const serviceId = id(offer.service_id);
    if (serviceId)
      byService.set(serviceId, [...(byService.get(serviceId) ?? []), offer]);
  }
  const allowed = assignments
    ? new Set(
        assignments
          .filter((assignment) => active(assignment.active))
          .map((assignment) => id(assignment.service_id)),
      )
    : null;
  return services
    .flatMap((service) => {
      const branchOffers = byService.get(service.recordID);
      if (
        !active(service.active) ||
        branchOffers?.length !== 1 ||
        (allowed && !allowed.has(service.recordID))
      )
        return [];
      const offer = branchOffers[0];
      const price = String(offer.price_minor ?? service.base_price_minor ?? "");
      const minutes = Number(
        offer.duration_minutes ?? service.duration_minutes,
      );
      return [
        {
          id: service.recordID,
          name: String(service.name ?? service.code ?? service.recordID),
          category: String(service.category ?? "").trim() || "Без категории",
          priceMinor: /^(0|[1-9]\d{0,14})$/.test(price) ? price : null,
          durationMinutes:
            Number.isSafeInteger(minutes) && minutes > 0 ? minutes : null,
          requiresResource: active(service.requires_resource),
        },
      ];
    })
    .sort((a, b) => a.name.localeCompare(b.name, "ru"));
}

/** Count completed service facts once per visit; a quantity is not a visit count. */
export function popularBookingServices(
  services: BookingService[],
  deliveries: RecordData[],
  limit = 3,
) {
  const visits = new Map<string, Set<string>>();
  const reversed = new Set(
    deliveries.map((delivery) => id(delivery.reverses_id)).filter(Boolean),
  );
  for (const delivery of deliveries) {
    if (delivery.reverses_id || reversed.has(delivery.recordID)) continue;
    const serviceId = id(delivery.service_id),
      visitId = id(delivery.visit_id);
    if (!serviceId || !visitId) continue;
    const serviceVisits = visits.get(serviceId) ?? new Set<string>();
    serviceVisits.add(visitId);
    visits.set(serviceId, serviceVisits);
  }
  return services
    .filter((service) => visits.has(service.id))
    .sort(
      (a, b) =>
        visits.get(b.id)!.size - visits.get(a.id)!.size ||
        a.name.localeCompare(b.name, "ru"),
    )
    .slice(0, limit);
}

export function filterBookingServices(
  services: BookingService[],
  query: string,
) {
  const words = query
    .trim()
    .toLocaleLowerCase("ru")
    .split(/\s+/)
    .filter(Boolean);
  return services.filter((service) => {
    const text = `${service.name} ${service.category}`.toLocaleLowerCase("ru");
    return words.every((word) => text.includes(word));
  });
}

/** A deliberate toggle preserves every other item's parameters and IDs. */
export function toggleBookingService(
  items: Draft[],
  serviceId: string,
  maxItems: number,
) {
  if (items.some((item) => item.serviceId === serviceId))
    return items.filter((item) => item.serviceId !== serviceId);
  const blank = items.findIndex((item) => !item.serviceId);
  if (blank >= 0)
    return items.map((item, index) =>
      index === blank
        ? { ...item, serviceId, quantity: item.quantity ?? "1" }
        : item,
    );
  if (items.length >= maxItems) return items;
  return [...items, { serviceId, quantity: "1" }];
}

export function currentBookingCatalog<T extends { scope: string }>(
  result: T | undefined,
  scope: string,
) {
  return result?.scope === scope ? result : undefined;
}
