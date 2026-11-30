// Picker values stay local strings; callers own timezone conversion and null handling.
export function pickerDateValue(
  value: string,
  date: string,
  mode: "date" | "time" | "datetime",
) {
  if (mode === "date") return date;
  return `${date}T${value.split("T")[1] || "09:00"}`;
}
export function pickerTimeValue(
  value: string,
  time: string,
  today: string,
  mode: "date" | "time" | "datetime",
) {
  if (mode === "time") return time;
  return `${value.split("T")[0] || today}T${time}`;
}
export function validPickerTime(value: string, allowEndOfDay = false) {
  return (
    /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/.test(value) ||
    (allowEndOfDay && value === "24:00")
  );
}
