import { Temporal } from "@js-temporal/polyfill";
import { localToInstant } from "./schema-model";

export function bookingDisplayMinutes(
  start: string,
  end: string,
  timeZone: string,
) {
  try {
    const minutes =
      (Date.parse(localToInstant(end, timeZone)) -
        Date.parse(localToInstant(start, timeZone))) /
      60000;
    return Number.isSafeInteger(minutes) && minutes > 0 && minutes <= 1440
      ? minutes
      : undefined;
  } catch {
    return undefined;
  }
}

/** A time earlier than the start belongs to the following calendar day. */
export function bookingEndFromTime(start: string, time: string) {
  if (!start || !time) return "";
  try {
    const value = Temporal.PlainDateTime.from(start);
    const chosen = Temporal.PlainTime.from(time);
    const date =
      Temporal.PlainTime.compare(chosen, value.toPlainTime()) <= 0
        ? value.toPlainDate().add({ days: 1 })
        : value.toPlainDate();
    return `${date}T${time}`;
  } catch {
    return "";
  }
}
