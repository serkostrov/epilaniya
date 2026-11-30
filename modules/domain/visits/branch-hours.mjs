// A branch's civil opening hours are separate from dated employee/resource shifts.
export function parseOpeningHours(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { weekdays, from, to } = value;
  if (
    !Array.isArray(weekdays) || weekdays.length === 0 ||
    !weekdays.every((day) => Number.isInteger(day) && day >= 1 && day <= 7) ||
    new Set(weekdays).size !== weekdays.length ||
    typeof from !== "string" || typeof to !== "string" ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(from) ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(to) ||
    from >= to
  ) return null;
  return { weekdays, from, to };
}

function civilMoment(instant, timezone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(instant)).map((part) => [part.type, part.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day))).getUTCDay() || 7,
    time: `${parts.hour}:${parts.minute}`,
  };
}

export function withinOpeningHours(hours, timezone, start, end) {
  if (!hours || Date.parse(start) >= Date.parse(end)) return false;
  const first = civilMoment(start, timezone);
  const last = civilMoment(end, timezone);
  return first.date === last.date && hours.weekdays.includes(first.weekday) &&
    first.time >= hours.from && last.time <= hours.to;
}
