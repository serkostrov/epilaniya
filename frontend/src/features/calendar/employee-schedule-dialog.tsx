"use client";

import { DatePicker, TimePicker } from "@/components/shared/date-time-picker";

import { readScheduleIntent } from "./employee-schedule-intent";

import { useEffect, useId, useRef, useState } from "react";
import { Temporal } from "@js-temporal/polyfill";
import { ApiError, executeAction } from "@/lib/api";
import type { RecordData } from "@/lib/types";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Checkbox } from "@/components/ui/checkbox";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { EmployeeScheduleDays } from "./employee-schedule-days";
import {
  readSchedulePresets,
  schedulePresetsKey,
  validSchedulePreset,
  type SchedulePreset,
} from "./employee-schedule-presets";
import { ErrorState } from "@/components/shared/async-state";
import {
  persistIntent,
  prepareIntent,
  canonical,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
} from "@/features/commands/intent";
import {
  confirmedScheduleInterval,
  intervalKindLabels,
  sameScheduleTarget,
  scheduleRequests,
  scheduleBatchRequests,
  type ScheduleContext,
  type ScheduleIntervalRequest,
  type ScheduleKind,
} from "./employee-schedule-model";

type Props = {
  context: ScheduleContext;
  days: string[];
  existing?: RecordData;
  restoreRequest?: ScheduleIntervalRequest;
  initialTime?: { startTime: string; endTime: string };
  initialKind?: "work" | "break";
  fixedKind?: "online_block";
  daySelection?: { date: string; availableDays?: string[] };
  onClose: () => void;
  onSaved: (request: ScheduleIntervalRequest) => void;
  onRefresh: () => void;
  onRemoveBreak?: (record: RecordData) => void;
};
function canRestoreScheduleRequest(
  saved: Record<string, unknown>,
  context: ScheduleContext,
  days: string[],
  existing?: RecordData,
  restoreRequest?: ScheduleIntervalRequest,
) {
  if (!sameScheduleTarget(saved, context)) return false;
  try {
    const day = Temporal.Instant.from(String(saved.startsAt))
      .toZonedDateTimeISO(context.timeZone)
      .toPlainDate()
      .toString();
    Temporal.Instant.from(String(saved.endsAt)).toZonedDateTimeISO(
      context.timeZone,
    );
    if (restoreRequest) return canonical(saved) === canonical(restoreRequest);
    if ((saved.intervalId ?? "") !== (existing?.recordID ?? "")) return false;
    return saved.intervalId ? true : days.includes(day);
  } catch {
    return false;
  }
}

export function EmployeeScheduleDialog({
  context,
  days,
  existing,
  restoreRequest,
  initialTime,
  initialKind,
  fixedKind,
  daySelection,
  onClose,
  onRemoveBreak,
  onSaved,
  onRefresh,
}: Props) {
  const id = useId();
  const [selectedDays, setSelectedDays] = useState(days);
  const scope = {
    userId: context.userId,
    networkId: context.networkId,
    code: "WF-04",
  };
  const contextIdentity = canonical([
    context,
    days,
    existing?.recordID,
    existing?.revision,
    restoreRequest,
    initialTime,
    fixedKind,
  ]);
  const contextRef = useRef(contextIdentity);
  const contextGeneration = useRef(0);
  if (contextRef.current !== contextIdentity) {
    contextRef.current = contextIdentity;
    contextGeneration.current += 1;
  }
  const [restored] = useState(() => {
    try {
      const saved = readScheduleIntent(sessionStorage, scope);
      if (
        saved?.state === "unknown" &&
        !canRestoreScheduleRequest(
          saved.request,
          context,
          days,
          existing,
          restoreRequest,
        )
      )
        return {
          intent: null,
          error:
            "Есть незавершённая запись или изменение расписания в другом контексте. Сначала подтвердите результат этого действия в исходной форме.",
        };
      return { intent: saved?.state === "unknown" ? saved : null, error: "" };
    } catch (error) {
      return { intent: null, error: (error as Error).message };
    }
  });
  const [intent, setIntent] = useState<Intent | null>(restored.intent);
  const local = (field: string) => {
    if (existing && field === "ends_at") {
      const from = Temporal.Instant.from(
        String(existing.starts_at),
      ).toZonedDateTimeISO(context.timeZone);
      const to = Temporal.Instant.from(
        String(existing.ends_at),
      ).toZonedDateTimeISO(context.timeZone);
      if (
        to.toPlainDate().equals(from.toPlainDate().add({ days: 1 })) &&
        to.hour === 0 &&
        to.minute === 0
      )
        return "24:00";
    }
    return existing
      ? Temporal.Instant.from(String(existing[field]))
          .toZonedDateTimeISO(context.timeZone)
          .toPlainTime()
          .toString({ smallestUnit: "minute" })
      : "";
  };
  const [startTime, setStartTime] = useState(
    () => local("starts_at") || initialTime?.startTime || "",
  );
  const [endTime, setEndTime] = useState(
    () => local("ends_at") || initialTime?.endTime || "",
  );
  const [kind, setKind] = useState<ScheduleKind>(
    () =>
      fixedKind ??
      (existing?.kind === "break" ? "break" : (initialKind ?? "work")),
  );
  const [note, setNote] = useState(String(existing?.note ?? ""));
  const [withBreak, setWithBreak] = useState(false);
  const [breakStart, setBreakStart] = useState("");
  const [breakEnd, setBreakEnd] = useState("");
  const [presets, setPresets] = useState<SchedulePreset[]>([]);
  const [presetName, setPresetName] = useState("");
  const [presetError, setPresetError] = useState("");
  const presetsKey = schedulePresetsKey(context.userId, context.networkId);
  useEffect(() => {
    try {
      setPresets(readSchedulePresets(localStorage, presetsKey));
    } catch {
      setPresetError("Не удалось прочитать шаблоны рабочего времени.");
    }
  }, [presetsKey]);
  const [queue, setQueue] = useState<ScheduleIntervalRequest[] | null>(null);
  const [done, setDone] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const busy = useRef(false),
    alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const unknown = intent?.state === "unknown";
  const unknownContextError =
    unknown &&
    intent &&
    (intent.userId !== scope.userId ||
      intent.networkId !== scope.networkId ||
      intent.code !== scope.code ||
      !canRestoreScheduleRequest(
        intent.request,
        context,
        selectedDays,
        existing,
        restoreRequest,
      ))
      ? "Есть незавершённая запись или изменение расписания в другом контексте. Сначала подтвердите результат этого действия в исходной форме."
      : "";
  const restoreError = restored.error || unknownContextError;
  async function send(
    request: ScheduleIntervalRequest,
    remaining: ScheduleIntervalRequest[],
  ) {
    if (busy.current || restoreError) return;
    busy.current = true;
    setPending(true);
    setError("");
    let wasUnknown = intent?.state === "unknown";
    const requestGeneration = contextGeneration.current;
    const isCurrentRequest = () =>
      alive.current &&
      contextGeneration.current === requestGeneration &&
      contextRef.current === contextIdentity;
    let operation: Intent | null = null;
    try {
      let previous = intent;
      const requests = [request, ...remaining];
      while (requests.length) {
        if (!isCurrentRequest()) return;
        wasUnknown = previous?.state === "unknown";
        operation = prepareIntent(scope, requests[0], previous);
        persistIntent(sessionStorage, operation);
        setIntent(operation);
        const response = await executeAction(
          "WF-04",
          operation.request,
          operation.key,
          operation.userId,
        );
        if (
          !confirmedScheduleInterval(
            response,
            operation.request as ScheduleIntervalRequest,
          )
        )
          throw new ApiError(
            502,
            "INVALID_RESPONSE",
            "Результат не подтверждён. Повторите сохранённый запрос.",
          );
        if (!isCurrentRequest()) return;
        if (!settleIntent(sessionStorage, operation, "clear", true)) return;
        setIntent(null);
        setDone((count) => count + 1);
        requests.shift();
        setQueue([...requests]);
        onSaved(operation.request as ScheduleIntervalRequest);
        previous = null;
      }
      onClose();
    } catch (failure) {
      if (!isCurrentRequest()) return;
      if (operation && !retainsUnresolvedIntent(failure, wasUnknown)) {
        const rejected: Intent = { ...operation, state: "rejected" };
        try {
          if (!settleIntent(sessionStorage, operation, "rejected", true))
            return;
          if (alive.current) {
            setIntent(rejected);
          }
        } catch {
          if (alive.current) setIntent(operation);
        }
      }
      if (alive.current) {
        let message =
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить интервал.";
        if (
          failure instanceof ApiError &&
          failure.code === "INTERVAL_HAS_BOOKINGS"
        ) {
          const range = failure.details?.range as
            { startsAt?: string; endsAt?: string } | undefined;
          if (range?.startsAt && range.endsAt) {
            try {
              const from = Temporal.Instant.from(
                range.startsAt,
              ).toZonedDateTimeISO(context.timeZone);
              const to = Temporal.Instant.from(range.endsAt).toZonedDateTimeISO(
                context.timeZone,
              );
              message += ` Затронутое время: ${from.toPlainDate().toLocaleString("ru-RU")}, ${from.toPlainTime().toString({ smallestUnit: "minute" })}–${to.toPlainDate().equals(from.toPlainDate()) ? "" : to.toPlainDate().toLocaleString("ru-RU") + ", "}${to.toPlainTime().toString({ smallestUnit: "minute" })}.`;
            } catch {
              /* Keep the server explanation if details are malformed. */
            }
          }
        }
        setError(message);
        setConflict(
          failure instanceof ApiError && failure.code === "REVISION_CONFLICT",
        );
      }
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }
  function submit() {
    if (restoreError) return;
    if (unknown && intent) {
      void send(
        intent.request as ScheduleIntervalRequest,
        queue?.slice(1) ?? [],
      );
      return;
    }
    try {
      const requests =
        queue ??
        (existing
          ? scheduleRequests(
              context,
              selectedDays,
              startTime,
              endTime,
              kind,
              note,
              existing,
            )
          : scheduleBatchRequests(
              context,
              selectedDays,
              startTime,
              endTime,
              kind,
              note,
              withBreak && kind === "work"
                ? { startTime: breakStart, endTime: breakEnd }
                : undefined,
            ));
      if (!requests.length) return;
      setQueue(requests);
      void send(requests[0], requests.slice(1));
    } catch (failure) {
      setError((failure as Error).message);
    }
  }
  const locked = pending || unknown || queue !== null || !!restoreError;
  const remainingCount =
    queue?.length ??
    selectedDays.length * (withBreak && kind === "work" && !existing ? 2 : 1);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto"
        aria-describedby={undefined}
        showCloseButton={!pending}
        onEscapeKeyDown={(event) => {
          if (pending) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (pending) event.preventDefault();
        }}
      >
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (!conflict) submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {unknown
                ? "Повторить сохранённый интервал"
                : existing
                  ? existing.kind === "break"
                    ? "Изменить перерыв"
                    : existing.kind === "online_block"
                      ? "Изменить время онлайн-записи"
                      : "Изменить рабочее время"
                  : fixedKind === "online_block"
                    ? "Закрыть время для онлайн-записи"
                    : kind === "break"
                      ? "Добавить перерыв"
                      : "Добавить рабочее время"}
            </DialogTitle>
          </DialogHeader>
          {restoreError || error ? (
            <ErrorState
              title="Интервал не сохранён"
              error={restoreError || error}
            />
          ) : null}
          {unknown && intent && !restoreError ? (
            <dl className="grid grid-cols-[auto_1fr] gap-2 text-sm">
              <dt>Начало</dt>
              <dd>
                {Temporal.Instant.from(String(intent.request.startsAt))
                  .toZonedDateTimeISO(context.timeZone)
                  .toLocaleString("ru-RU")}
              </dd>
              <dt>Окончание</dt>
              <dd>
                {Temporal.Instant.from(String(intent.request.endsAt))
                  .toZonedDateTimeISO(context.timeZone)
                  .toLocaleString("ru-RU")}
              </dd>
              <dt>Вид</dt>
              <dd>{intervalKindLabels[String(intent.request.kind)]}</dd>
            </dl>
          ) : null}
          <FieldGroup>
            {fixedKind && !existing && !unknown ? (
              <Field>
                <FieldLabel htmlFor={`${id}-day`}>День</FieldLabel>
                <DatePicker
                  id={`${id}-day`}
                  value={selectedDays[0] ?? ""}
                  onChange={(day) => setSelectedDays(day ? [day] : [])}
                  required
                  disabled={locked}
                  timeZone={context.timeZone}
                />
              </Field>
            ) : daySelection && !existing && !unknown ? (
              <EmployeeScheduleDays
                value={selectedDays}
                onChange={setSelectedDays}
                date={daySelection.date}
                timeZone={context.timeZone}
                availableDays={daySelection.availableDays}
                disabled={locked}
              />
            ) : (
              <Field>
                <FieldLabel>Дни</FieldLabel>
                <span className="text-sm">
                  {unknown && intent && !restoreError
                    ? Temporal.Instant.from(String(intent.request.startsAt))
                        .toZonedDateTimeISO(context.timeZone)
                        .toPlainDate()
                        .toString()
                    : selectedDays
                        .map((day) =>
                          Temporal.PlainDate.from(day).toLocaleString("ru-RU", {
                            day: "numeric",
                            month: "short",
                          }),
                        )
                        .join(", ")}
                </span>
              </Field>
            )}
            {fixedKind ? null : (
              <Field>
                <FieldLabel>Вид интервала</FieldLabel>
                <ToggleGroup
                  type="single"
                  value={kind}
                  onValueChange={(value) => {
                    if (value) setKind(value as ScheduleKind);
                  }}
                  disabled={locked}
                  aria-label="Вид интервала"
                >
                  <ToggleGroupItem value="work">Работа</ToggleGroupItem>
                  <ToggleGroupItem value="break">Перерыв</ToggleGroupItem>
                </ToggleGroup>
              </Field>
            )}
            {kind === "work" && !existing ? (
              <Field>
                <FieldLabel htmlFor={`${id}-preset`}>Шаблон времени</FieldLabel>
                <NativeSelect
                  id={`${id}-preset`}
                  value=""
                  disabled={locked}
                  onChange={(event) => {
                    const preset = presets.find(
                      (item) => item.name === event.target.value,
                    );
                    if (!preset) return;
                    setStartTime(preset.startTime);
                    setEndTime(preset.endTime);
                    setWithBreak(!!preset.pause);
                    setBreakStart(preset.pause?.startTime ?? "");
                    setBreakEnd(preset.pause?.endTime ?? "");
                  }}
                >
                  <NativeSelectOption value="">
                    Выберите шаблон
                  </NativeSelectOption>
                  {presets.map((item) => (
                    <NativeSelectOption key={item.name} value={item.name}>
                      {item.name} · {item.startTime}–{item.endTime}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
            ) : null}
            <Field>
              <FieldLabel htmlFor={`${id}-start`}>Начало</FieldLabel>
              <TimePicker
                id={`${id}-start`}
                name="startTime"
                required
                value={startTime}
                onChange={(value) => setStartTime(value)}
                disabled={locked}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-end`}>Окончание</FieldLabel>
              <TimePicker
                id={`${id}-end`}
                name="endTime"
                allowEndOfDay
                required
                value={endTime}
                onChange={setEndTime}
                disabled={locked}
              />
            </Field>
            {kind === "work" && !existing ? (
              <>
                <Field orientation="horizontal" data-disabled={locked}>
                  <Checkbox
                    id={`${id}-with-break`}
                    checked={withBreak}
                    disabled={locked}
                    onCheckedChange={(checked) =>
                      setWithBreak(checked === true)
                    }
                  />
                  <FieldLabel htmlFor={`${id}-with-break`}>
                    Добавить перерыв
                  </FieldLabel>
                </Field>
                {withBreak ? (
                  <FieldGroup className="grid grid-cols-2">
                    <Field>
                      <FieldLabel htmlFor={`${id}-break-start`}>
                        Перерыв с
                      </FieldLabel>
                      <TimePicker
                        id={`${id}-break-start`}
                        value={breakStart}
                        onChange={setBreakStart}
                        required
                        disabled={locked}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor={`${id}-break-end`}>
                        Перерыв до
                      </FieldLabel>
                      <TimePicker
                        id={`${id}-break-end`}
                        value={breakEnd}
                        onChange={setBreakEnd}
                        required
                        disabled={locked}
                      />
                    </Field>
                  </FieldGroup>
                ) : null}
                <Field>
                  <FieldLabel htmlFor={`${id}-preset-name`}>
                    Название шаблона
                  </FieldLabel>
                  <div className="flex gap-2">
                    <Input
                      id={`${id}-preset-name`}
                      value={presetName}
                      onChange={(event) => setPresetName(event.target.value)}
                      disabled={locked}
                      maxLength={80}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      disabled={locked || !presetName.trim()}
                      onClick={() => {
                        const preset: SchedulePreset = {
                          name: presetName.trim(),
                          startTime,
                          endTime,
                          ...(withBreak
                            ? {
                                pause: {
                                  startTime: breakStart,
                                  endTime: breakEnd,
                                },
                              }
                            : {}),
                        };
                        if (!validSchedulePreset(preset)) {
                          setPresetError(
                            "Укажите корректное рабочее время и перерыв перед сохранением шаблона.",
                          );
                          return;
                        }
                        try {
                          const next = [
                            ...presets.filter(
                              (item) => item.name !== preset.name,
                            ),
                            preset,
                          ].slice(-30);
                          localStorage.setItem(
                            presetsKey,
                            JSON.stringify(next),
                          );
                          setPresets(next);
                          setPresetError("");
                          setPresetName("");
                        } catch {
                          setPresetError(
                            "Браузер не смог сохранить шаблон времени.",
                          );
                        }
                      }}
                    >
                      Сохранить шаблон
                    </Button>
                  </div>
                </Field>
                {presetError ? <ErrorState error={presetError} /> : null}
              </>
            ) : null}
            <Field>
              <FieldLabel htmlFor={`${id}-note`}>Комментарий</FieldLabel>
              <Input
                id={`${id}-note`}
                name="note"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                disabled={locked}
              />
            </Field>
          </FieldGroup>
          <span role="status" aria-live="polite" className="text-sm">
            {done
              ? `Сохранено: ${done}. Осталось: ${remainingCount}.`
              : `Интервалов: ${remainingCount}`}
          </span>
          <DialogFooter>
            {existing?.kind === "break" && onRemoveBreak ? (
              <Button
                type="button"
                variant="destructive"
                disabled={locked || conflict}
                onClick={() => onRemoveBreak(existing)}
              >
                Удалить перерыв
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={onClose}
            >
              Закрыть
            </Button>
            {conflict ? (
              <Button
                type="button"
                onClick={() => {
                  onRefresh();
                  onClose();
                }}
              >
                Перечитать расписание
              </Button>
            ) : (
              <Button type="submit" disabled={pending || !!restoreError}>
                {pending
                  ? "Сохраняем…"
                  : unknown
                    ? "Повторить тот же запрос"
                    : queue?.length
                      ? "Продолжить сохранение"
                      : remainingCount > 1
                        ? "Сохранить дни"
                        : "Сохранить"}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
