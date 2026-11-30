"use client";

import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import type { RecordData } from "@/lib/types";
import type { Draft } from "./schema-model";
import { loadBookingCatalog } from "./booking-services-loader";
import {
  currentBookingCatalog,
  type BookingService,
} from "./booking-services-model";
import {
  bookingAutomaticEnd,
  bookingDurationEnd,
  bookingDurationKey,
  bookingDurationMinutes,
} from "./booking-duration-model";

export function useBookingCatalog(branchId: string, employeeId: string) {
  const { identity, networkId, schema } = useWorkspace();
  const readable = (module: string) =>
    schema.modules.some((item) => item.handle === module) &&
    (!schema.permissions.readableModules ||
      schema.permissions.readableModules.includes(module));
  const canRead = [
    "services",
    "service_offers",
    ...(employeeId ? ["employee_services"] : []),
  ].every(readable);
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    employeeId,
    schema.actor,
    schema.permissions,
  ]);
  const result = useSWR(
    branchId && canRead ? ["booking-services", scope] : null,
    () =>
      loadBookingCatalog({
        scope,
        networkId,
        branchId,
        employeeId,
        canReadPopularity: readable("service_deliveries"),
      }),
    {
      keepPreviousData: false,
      revalidateOnMount: true,
      revalidateOnFocus: true,
    },
  );
  // Do not apply a cached catalogue while fresh authorization/employee data is being checked.
  const catalog = result.isValidating || result.error
    ? undefined
    : currentBookingCatalog(result.data, scope);
  const notice = !branchId
    ? "Выберите филиал"
    : !canRead
      ? "Нет доступа к каталогу услуг"
      : undefined;
  return {
    ...result,
    scope,
    catalog,
    notice,
    loading: Boolean(branchId && canRead && !catalog && !result.error),
  };
}

export function useBookingDuration({
  scopeKey,
  startsAt,
  endsAt,
  items,
  services,
  baselineItems = [],
  timeZone,
  onEndChange,
  disabled,
  initialAuto = true,
}: {
  scopeKey: string;
  startsAt: string;
  endsAt: string;
  items: Draft[];
  services: BookingService[] | undefined;
  baselineItems?: RecordData[];
  timeZone: string;
  onEndChange: (value: string) => void;
  disabled?: boolean;
  initialAuto?: boolean;
}) {
  const key = bookingDurationKey(scopeKey, startsAt, items);
  const previous = useRef(key);
  const initialStart = useRef(startsAt);
  const initialScope = useRef(scopeKey);
  const initialLinesAccepted = useRef(initialAuto);
  const [automatic, setAutomatic] = useState(initialAuto);
  const acceptingInitialLines =
    !initialLinesAccepted.current &&
    startsAt === initialStart.current &&
    scopeKey === initialScope.current &&
    items.length > 0 &&
    items.every((item) =>
      baselineItems.some(
        (row) =>
          row.recordID === item.visitItemId &&
          row.service_id === item.serviceId &&
          String(row.quantity) === String(item.quantity),
      ),
    );
  const reset = key !== previous.current && !acceptingInitialLines;
  const minutes = bookingDurationMinutes(items, services, baselineItems);
  const derived = bookingAutomaticEnd(startsAt, timeZone, minutes);
  const value = bookingDurationEnd(endsAt, derived, reset, automatic, disabled);
  useEffect(() => {
    if (disabled) return;
    if (acceptingInitialLines) {
      initialLinesAccepted.current = true;
      previous.current = key;
    }
    if (reset) {
      previous.current = key;
      setAutomatic(true);
    }
    if ((reset || automatic) && value !== endsAt) onEndChange(value);
  }, [
    key,
    reset,
    automatic,
    value,
    endsAt,
    disabled,
    onEndChange,
    acceptingInitialLines,
  ]);
  return {
    endsAt: value,
    minutes,
    automatic: reset || automatic,
    changeEnd: (next: string) => {
      previous.current = key;
      setAutomatic(false);
      onEndChange(next);
    },
  };
}
