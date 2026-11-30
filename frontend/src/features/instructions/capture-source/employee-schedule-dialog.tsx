"use client";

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
import { ErrorState } from "@/components/shared/async-state";
import {
  clearIntent,
  persistIntent,
  prepareIntent,
  readIntent,
  unknownOutcome,
  type Intent,
} from "@/features/commands/intent";
import {
  validStoredScheduleRequest,
  confirmedScheduleInterval,
  intervalKindLabels,
  sameScheduleTarget,
  scheduleRequests,
  type ScheduleContext,
  type ScheduleIntervalRequest,
  type ScheduleKind,
} from "./employee-schedule-model";

type Props = {
  context: ScheduleContext;
  days: string[];
  existing?: RecordData;
  restoreRequest?: ScheduleIntervalRequest;
  onClose: () => void;
  onSaved: (request: ScheduleIntervalRequest) => void;
  onRefresh: () => void;
};
export function EmployeeScheduleDialog({
  context,
  days,
  existing,
  restoreRequest,
  onClose,
  onSaved,
  onRefresh,
}: Props) {
  const id = useId();
  const scope = {
    userId: context.userId,
    networkId: context.networkId,
    code: "WF-04",
  };
  const [restored] = useState(() => {
    try {
      const saved = readIntent(
        sessionStorage,
        scope,
        validStoredScheduleRequest,
      );
      if (
        saved?.state === "unknown" &&
        (!sameScheduleTarget(saved.request, context) ||
          (!restoreRequest &&
            (saved.request.intervalId ?? "") !== (existing?.recordID ?? "")))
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
  const local = (field: string) =>
    existing
      ? Temporal.Instant.from(String(existing[field]))
          .toZonedDateTimeISO(context.timeZone)
          .toPlainTime()
          .toString({ smallestUnit: "minute" })
      : "";
  const [startTime, setStartTime] = useState(() => local("starts_at"));
  const [endTime, setEndTime] = useState(() => local("ends_at"));
  const [kind, setKind] = useState<ScheduleKind>(() =>
    existing?.kind === "break" ||
    existing?.kind === "absence" ||
    existing?.kind === "maintenance"
      ? existing.kind
      : "work",
  );
  const [note, setNote] = useState(String(existing?.note ?? ""));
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
  async function send(
    request: ScheduleIntervalRequest,
    remaining: ScheduleIntervalRequest[],
  ) {
    if (busy.current || restored.error) return;
    busy.current = true;
    setPending(true);
    setError("");
    let operation: Intent | null = null;
    try {
      operation = prepareIntent(scope, request, intent);
      persistIntent(sessionStorage, operation);
      setIntent(operation);
      const response = await executeAction(
        "WF-04",
        operation.request,
        operation.key,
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
      clearIntent(sessionStorage, scope);
      if (!alive.current) return;
      setIntent(null);
      setDone((count) => count + 1);
      setQueue(remaining);
      onSaved(operation.request as ScheduleIntervalRequest);
      if (!remaining.length) onClose();
    } catch (failure) {
      if (operation && !unknownOutcome(failure)) {
        const rejected: Intent = { ...operation, state: "rejected" };
        try {
          persistIntent(sessionStorage, rejected);
          if (alive.current) setIntent(rejected);
        } catch {
          if (alive.current) setIntent(operation);
        }
      }
      if (alive.current) {
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить интервал.",
        );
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
        scheduleRequests(
          context,
          days,
          startTime,
          endTime,
          kind,
          note,
          existing,
        );
      if (!requests.length) return;
      setQueue(requests);
      void send(requests[0], requests.slice(1));
    } catch (failure) {
      setError((failure as Error).message);
    }
  }
  const locked = pending || unknown || queue !== null || !!restored.error;
  const remainingCount = queue?.length ?? days.length;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent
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
                  ? "Изменить интервал"
                  : "Добавить интервалы"}
            </DialogTitle>
          </DialogHeader>
          {restored.error || error ? (
            <ErrorState
              title="Интервал не сохранён"
              error={restored.error || error}
            />
          ) : null}
          {unknown && intent ? (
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
            <Field>
              <FieldLabel>Дни</FieldLabel>
              <span className="text-sm">
                {unknown && intent
                  ? Temporal.Instant.from(String(intent.request.startsAt))
                      .toZonedDateTimeISO(context.timeZone)
                      .toPlainDate()
                      .toString()
                  : days.join(", ")}
              </span>
            </Field>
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
                <ToggleGroupItem value="absence">Отсутствие</ToggleGroupItem>
                {existing?.kind === "maintenance" ? (
                  <ToggleGroupItem value="maintenance">
                    Обслуживание
                  </ToggleGroupItem>
                ) : null}
              </ToggleGroup>
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-start`}>Начало</FieldLabel>
              <Input
                id={`${id}-start`}
                name="startTime"
                type="time"
                required
                value={startTime}
                onChange={(event) => setStartTime(event.target.value)}
                disabled={locked}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-end`}>Окончание</FieldLabel>
              <Input
                id={`${id}-end`}
                name="endTime"
                type="time"
                required
                value={endTime}
                onChange={(event) => setEndTime(event.target.value)}
                disabled={locked}
              />
            </Field>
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
              <Button type="submit" disabled={pending || !!restored.error}>
                {pending
                  ? "Сохраняем…"
                  : unknown
                    ? "Повторить тот же запрос"
                    : queue
                      ? "Сохранить следующий интервал"
                      : "Сохранить интервал"}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
