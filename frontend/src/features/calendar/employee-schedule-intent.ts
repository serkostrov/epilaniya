import {
  readIntent,
  type IntentScope,
  type IntentStorage,
} from "../commands/intent";
import { validStoredScheduleRequest } from "./employee-schedule-model";

/** Keep the shared WF-04 slot: an unknown booking must never be overwritten. */
export function readScheduleIntent(storage: IntentStorage, scope: IntentScope) {
  const saved = readIntent(storage, scope);
  // A terminal rejection has no unknown commit to recover in this form.
  if (!saved || saved.state === "rejected") return null;
  if (
    !["work_interval", "work_interval_delete"].includes(
      String(saved.request.mode),
    )
  )
    throw new Error(
      "Есть незавершённая запись в другом окне. Сначала подтвердите результат этого действия в исходной форме.",
    );
  if (!validStoredScheduleRequest(saved.request)) {
    if (
      saved.request.mode === "work_interval" &&
      saved.request.intervalId &&
      saved.request.expectedRevision === undefined
    )
      throw new Error(
        "Незавершённое изменение интервала создано предыдущей версией формы. Подтвердите его результат в журнале; сохранённый запрос оставлен без изменений.",
      );
    throw new Error(
      "Не удалось прочитать сохранённую операцию. Проверьте результат в журнале перед созданием нового действия.",
    );
  }
  return saved;
}
