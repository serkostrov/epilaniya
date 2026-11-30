import type { Draft } from "./schema-model";
import type { BookingService } from "./booking-services-model";
import { bookingDurationMinutes } from "./booking-duration-model";

/** New bookings may use only a fresh scoped catalogue and a complete integer duration. */
export function bookingCreationReady({ items, services, loading, error, notice, draftEnd, displayedEnd }: {
  items: Draft[];
  services: BookingService[] | undefined;
  loading: boolean;
  error?: unknown;
  notice?: string;
  draftEnd: string;
  displayedEnd: string;
}) {
  return !loading && !error && !notice && services !== undefined &&
    draftEnd === displayedEnd && bookingDurationMinutes(items, services) !== undefined;
}
