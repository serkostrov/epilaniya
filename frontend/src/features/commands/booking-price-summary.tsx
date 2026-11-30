import {
  Card,
  CardAction,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { sumVisitAmounts } from "@/features/visits/visit-composition-price";
import { money } from "@/lib/format";
import { bookingPriceMinor } from "./booking-price-model";
import type { BookingService } from "./booking-services-model";
import type { Draft } from "./schema-model";

export type BookingPriceSummaryProps = {
  items: Draft[];
  services: BookingService[] | undefined;
  discountBps?: unknown;
  clientDiscountBps?: unknown;
  clientReady: boolean;
  loading?: boolean;
  clientSelected?: boolean;
  retailTotal?: string;
};

export function BookingPriceSummary({
  items,
  services,
  discountBps,
  clientDiscountBps,
  clientReady,
  loading,
  clientSelected = true,
  retailTotal,
}: BookingPriceSummaryProps) {
  const serviceTotal = loading
    ? undefined
    : bookingPriceMinor(
        items,
        services,
        discountBps,
        clientSelected ? clientDiscountBps : "0",
        clientReady || !clientSelected,
      );
  const total = sumVisitAmounts([
    items.length ? serviceTotal : "0",
    retailTotal,
  ]);
  return (
    <Card size="sm" aria-live="polite">
      <CardHeader>
        <CardTitle>Итого</CardTitle>
        <CardDescription>
          {clientSelected
            ? "Предварительный расчёт"
            : "Без личной скидки клиента"}
        </CardDescription>
        <CardAction>
          <strong className="text-xl font-semibold tabular-nums">
            {total === undefined ? "—" : money(total)}
          </strong>
        </CardAction>
      </CardHeader>
    </Card>
  );
}
