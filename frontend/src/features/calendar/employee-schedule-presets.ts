import type { ScheduleBreak } from "./employee-schedule-model";

export type SchedulePreset = {
  name: string;
  startTime: string;
  endTime: string;
  pause?: ScheduleBreak;
};
const time = (value: unknown) =>
  typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
export function validSchedulePreset(value: unknown): value is SchedulePreset {
  if (!value || typeof value !== "object") return false;
  const item = value as SchedulePreset;
  return (
    typeof item.name === "string" &&
    item.name.trim().length > 0 &&
    item.name.length <= 80 &&
    time(item.startTime) &&
    (time(item.endTime) || item.endTime === "24:00") &&
    item.startTime < item.endTime &&
    (!item.pause ||
      (time(item.pause.startTime) &&
        time(item.pause.endTime) &&
        item.pause.startTime < item.pause.endTime &&
        item.pause.startTime >= item.startTime &&
        item.pause.endTime <= item.endTime))
  );
}
export function schedulePresetsKey(userId: string, networkId: string) {
  return `epilaniya:schedule-presets:v1:${userId}:${networkId}`;
}
export function readSchedulePresets(
  storage: Pick<Storage, "getItem">,
  key: string,
) {
  const raw = storage.getItem(key);
  if (!raw) return [];
  const values: unknown = JSON.parse(raw);
  if (
    !Array.isArray(values) ||
    values.length > 30 ||
    !values.every(validSchedulePreset)
  )
    throw Error("Не удалось прочитать шаблоны рабочего времени.");
  return values;
}
