/** Exact decimal conversions: never round a financial amount through Number. */
export function decimalToMinor(value: string): string {
  const normalized = value.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized))
    throw new Error("Введите сумму с точностью до копеек");
  const [whole, fraction = ""] = normalized.split(".");
  const minor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (minor > 999999999999999n)
    throw new Error("Сумма превышает допустимый предел");
  return minor.toString();
}
export function minorToDecimal(value: unknown): string {
  if (!/^-?\d+$/.test(String(value ?? ""))) return "";
  const n = BigInt(String(value)),
    absolute = n < 0n ? -n : n;
  return `${n < 0n ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
}
export function money(value: unknown): string {
  const decimal = minorToDecimal(value);
  if (!decimal) return "—";
  const [integer, fraction] = decimal.split(".");
  return `${integer.replace(/\B(?=(\d{3})+(?!\d))/g, " ")},${fraction} ₽`;
}
export function recordLabel(record: Record<string, unknown> | undefined) {
  if (!record) return "—";
  for (const field of [
    "full_name",
    "name",
    "title",
    "number",
    "code",
    "recordID",
  ]) {
    const value = record[field];
    if (value === null || value === undefined) continue;
    const label = String(value);
    if (label.trim()) return label;
  }
  return "—";
}
export function dateLabel(value: unknown, timeZone = "UTC", withTime = false) {
  if (!value || Number.isNaN(Date.parse(String(value)))) return "—";
  return new Intl.DateTimeFormat("ru-RU", {
    // A calendar date (birthday/period) has no time zone and must not shift a day.
    timeZone: /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? "UTC" : timeZone,
    day: "numeric",
    month: "short",
    year: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  }).format(new Date(String(value)));
}
