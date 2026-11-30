"use client";

import { DatePicker, TimePicker } from "@/components/shared/date-time-picker";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import useSWR from "swr";
import { Temporal } from "@js-temporal/polyfill";
import { ArrowLeft, CalendarClock, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { RecordValue } from "@/features/records/record-value";
import type { RecordData } from "@/lib/types";
import { dateLabel } from "@/lib/format";
import {
  CalendarRescheduleSession,
  confirmedRescheduleDuration,
  loadRescheduleItems,
  rescheduleDestination,
  type RescheduleContext,
  type RescheduleDestination,
} from "./calendar-reschedule-model";
import type { CalendarEmployee, CalendarSlot } from "./calendar-board";

export function CalendarRescheduleBar({
  client,
  services,
  sourceEmployee,
  sourceTime,
  duration,
  locked,
  onReturn,
  onCancel,
  children,
}: {
  client: string;
  services: ReactNode;
  sourceEmployee: string;
  sourceTime: string;
  duration: number;
  locked: boolean;
  onReturn: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  return (
    <Card
      data-calendar-reschedule-bar
      className="sticky bottom-0 min-w-0 shrink-0 shadow-lg"
      size="sm"
    >
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle>Перенос записи</CardTitle>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Отменить режим переноса"
          disabled={locked}
          onClick={onCancel}
        >
          <X aria-hidden="true" />
        </Button>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-3">
        <dl className="grid min-w-0 gap-2 text-sm sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <div className="min-w-0">
            <dt className="text-muted-foreground">Клиент и услуги</dt>
            <dd className="wrap-anywhere">
              <strong>{client}</strong>
              <div>{services}</div>
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">Из записи</dt>
            <dd className="wrap-anywhere">
              {sourceEmployee} · {sourceTime}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Длительность</dt>
            <dd className="tabular-nums">{duration} мин</dd>
          </div>
        </dl>
        {children}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={locked}
            onClick={onReturn}
          >
            <ArrowLeft aria-hidden="true" data-icon="inline-start" />
            Вернуться к записи
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
type Props = {
  context: RescheduleContext;
  scope: string;
  destination?: RescheduleDestination;
  previewError?: string | null;
  client: string;
  sourceEmployee: string;
  employees: CalendarEmployee[];
  canReadItems: boolean;
  onChoose: (slot: CalendarSlot) => void;
  onDestinationChange: (destination: RescheduleDestination | undefined) => void;
  onLockChange: (locked: boolean) => void;
  onResources: (ids: string[]) => void;
  onLatest: (record: RecordData) => void;
  onServiceSummary: (summary: string) => void;
  onSaved: (record: RecordData) => void;
  onReturn: () => void;
  onCancel: () => void;
};
export function CalendarRescheduleMode(props: Props) {
  const { context, scope, destination } = props;
  const id = useId();
  const session = useRef<CalendarRescheduleSession | undefined>(undefined);
  const [record, setRecord] = useState(context.record),
    [error, setError] = useState(""),
    [pending, setPending] = useState(false),
    [unknown, setUnknown] = useState(false),
    [broken, setBroken] = useState(false),
    [needsRefresh, setNeedsRefresh] = useState(false);
  const [manual, setManual] = useState({
    date: Temporal.Instant.from(String(record.starts_at))
      .toZonedDateTimeISO(context.timeZone)
      .toPlainDate()
      .toString(),
    time: "",
    employeeId: String(record.employee_id ?? ""),
  });
  const [confirmOpen, setConfirmOpen] = useState(false);
  const callbacks = useRef(props);
  callbacks.current = props;
  const publish = () => {
    const current = session.current;
    setPending(Boolean(current?.pending));
    setUnknown(current?.intent?.state === "unknown");
    setBroken(Boolean(current?.storageBroken));
    setNeedsRefresh(Boolean(current?.needsRefresh));
    callbacks.current.onLockChange(Boolean(!current || current.locked));
  };
  useLayoutEffect(() => {
    try {
      const current = new CalendarRescheduleSession(context, sessionStorage);
      session.current = current;
      if (current.intent?.state === "unknown") {
        const local = Temporal.Instant.from(
          String(current.intent.request.startsAt),
        ).toZonedDateTimeISO(context.timeZone);
        callbacks.current.onDestinationChange(
          rescheduleDestination(
            {
              date: local.toPlainDate().toString(),
              time: local.toPlainTime().toString(),
              employeeId: String(current.intent.request.employeeId),
            },
            context.timeZone,
            confirmedRescheduleDuration(record)!,
          ),
        );
        setConfirmOpen(true);
      }
      publish();
      return () => {
        current.stop();
        if (session.current === current) session.current = undefined;
      };
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось подготовить перенос",
      );
      setBroken(true);
      callbacks.current.onLockChange(true);
    }
    // scope includes live actor, permissions, network, branch and visit ID.
    // Revision refresh updates this same session after an explicit reread.
  }, [scope]);
  const items = useSWR(
    props.canReadItems
      ? ["calendar-reschedule-items", scope, record.revision]
      : null,
    () => loadRescheduleItems(context.networkId, record.recordID),
    { keepPreviousData: false },
  );
  useLayoutEffect(() => {
    // WF05 availability preserves resources of serviced items; standalone visit.resource_id is metadata.
    const ids = [
      ...new Set(
        [
          ...(items.data ?? [])
            .filter((item) => item.service_id)
            .map((item) => item.resource_id),
        ].filter(
          (value): value is string =>
            typeof value === "string" && /^[1-9]\d*$/.test(value),
        ),
      ),
    ];
    callbacks.current.onResources(ids);
    callbacks.current.onServiceSummary(
      items.data
        ?.map((item) => String(item.name_snapshot ?? "Услуга"))
        .join(", ") ?? "",
    );
  }, [record.resource_id, items.data]);
  useLayoutEffect(() => {
    if (destination && !session.current?.locked) setConfirmOpen(true);
  }, [destination]);
  const locked = pending || unknown || broken;
  const previewError =
    props.previewError ||
    (props.canReadItems
      ? items.error
        ? "Не удалось подтвердить услуги записи"
        : !items.data
          ? "Проверяем услуги записи…"
          : null
      : null);
  const submit = async () => {
    const current = session.current;
    if (!current || !destination) return;
    const resultPromise = current.submit(destination);
    publish();
    setError("");
    const result = await resultPromise;
    if (session.current !== current) return;
    publish();
    if (result.kind === "saved") callbacks.current.onSaved(result.record);
    else if (result.kind === "error") setError(result.message);
  };
  const reload = async () => {
    const current = session.current;
    if (!current) return;
    setError("");
    const promise = current.refresh();
    publish();
    try {
      const latest = await promise;
      if (session.current !== current) return;
      if (latest) {
        setRecord(latest);
        callbacks.current.onLatest(latest);
        setConfirmOpen(false);
      }
    } catch (failure) {
      if (session.current === current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось перечитать запись",
        );
    } finally {
      if (session.current === current) publish();
    }
  };
  const services = !props.canReadItems ? (
    "Услуги недоступны"
  ) : items.error ? (
    <Button
      type="button"
      variant="link"
      size="sm"
      onClick={() => void items.mutate()}
    >
      Повторить загрузку услуг
    </Button>
  ) : !items.data ? (
    "Услуги загружаются…"
  ) : items.data.length ? (
    <ul className="flex min-w-0 flex-col gap-1">
      {items.data.map((item) => (
        <li key={item.recordID} className="wrap-anywhere">
          {item.name_snapshot ? (
            String(item.name_snapshot)
          ) : item.service_id ? (
            <RecordValue
              field={{
                name: "service_id",
                label: "Услуга",
                logical_type: "R",
                reference: "services",
              }}
              value={item.service_id}
            />
          ) : (
            "Услуга не указана"
          )}
        </li>
      ))}
    </ul>
  ) : (
    "Услуги не указаны"
  );
  return (
    <>
      <CalendarRescheduleBar
        client={props.client}
        services={services}
        sourceEmployee={props.sourceEmployee}
        sourceTime={`${dateLabel(record.starts_at, context.timeZone, true)}–${dateLabel(record.ends_at, context.timeZone, true)}`}
        duration={confirmedRescheduleDuration(record)!}
        locked={pending || unknown}
        onReturn={props.onReturn}
        onCancel={props.onCancel}
      >
        {error ? (
          <Alert variant="destructive">
            <AlertTitle>Запись не перенесена</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {unknown && !pending ? (
          <Alert>
            <AlertTitle>Результат переноса неизвестен</AlertTitle>
            <AlertDescription>
              Повтор отправит исходное время и сотрудника с прежним ключом.
            </AlertDescription>
            <Button
              type="button"
              variant="outline"
              disabled={pending || broken}
              onClick={() => void submit()}
            >
              Повторить исходный перенос
            </Button>
          </Alert>
        ) : null}
        {needsRefresh ? (
          <Button
            type="button"
            variant="outline"
            disabled={locked}
            onClick={() => void reload()}
          >
            Перечитать запись перед подтверждением
          </Button>
        ) : null}
        {!unknown ? (
          <details>
            <summary className="cursor-pointer font-medium">
              Выбрать время
            </summary>
            <form
              className="mt-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (!locked && !needsRefresh) props.onChoose(manual);
              }}
            >
              <FieldGroup className="sm:grid sm:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
                <Field>
                  <FieldLabel htmlFor={`${id}-employee`}>Сотрудник</FieldLabel>
                  <Select
                    value={manual.employeeId}
                    disabled={locked}
                    onValueChange={(employeeId) =>
                      setManual((old) => ({ ...old, employeeId }))
                    }
                  >
                    <SelectTrigger id={`${id}-employee`} className="w-full">
                      <SelectValue placeholder="Выберите сотрудника" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {props.employees.map((employee) => (
                          <SelectItem key={employee.id} value={employee.id}>
                            {employee.name}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${id}-date`}>Дата</FieldLabel>
                  <DatePicker
                    timeZone={context.timeZone}
                    id={`${id}-date`}
                    required
                    value={manual.date}
                    disabled={locked}
                    onChange={(value) =>
                      setManual((old) => ({ ...old, date: value }))
                    }
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${id}-time`}>Время</FieldLabel>
                  <TimePicker
                    id={`${id}-time`}
                    required
                    value={manual.time}
                    disabled={locked}
                    onChange={(value) =>
                      setManual((old) => ({ ...old, time: value }))
                    }
                  />
                </Field>
                <Button
                  type="submit"
                  variant="outline"
                  className="self-end"
                  disabled={locked || needsRefresh}
                >
                  Выбрать интервал
                </Button>
              </FieldGroup>
            </form>
          </details>
        ) : null}
        {destination && !confirmOpen && !unknown ? (
          <Button
            type="button"
            variant="outline"
            disabled={locked || needsRefresh}
            onClick={() => setConfirmOpen(true)}
          >
            Подтвердить выбранное время
          </Button>
        ) : null}
      </CalendarRescheduleBar>
      <Dialog
        open={Boolean(destination && confirmOpen)}
        onOpenChange={(open) => {
          if (!pending && !unknown) setConfirmOpen(open);
        }}
      >
        <DialogContent
          aria-describedby={undefined}
          showCloseButton={!pending && !unknown}
          onEscapeKeyDown={(event) => {
            if (pending || unknown) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (pending || unknown) event.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle>Перенести запись?</DialogTitle>
          </DialogHeader>
          <dl className="flex min-w-0 flex-col gap-2">
            <div>
              <dt className="text-muted-foreground">Клиент</dt>
              <dd className="wrap-anywhere">{props.client}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Сотрудник</dt>
              <dd>
                {props.employees.find(
                  (employee) => employee.id === destination?.employeeId,
                )?.name ?? "Сотрудник"}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Новое время</dt>
              <dd className="tabular-nums">
                {dateLabel(destination?.startsAt, context.timeZone, true)}–
                {dateLabel(destination?.endsAt, context.timeZone, true)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Длительность</dt>
              <dd>{confirmedRescheduleDuration(record)} мин</dd>
            </div>
          </dl>
          {error ? (
            <Alert variant="destructive">
              <AlertTitle>Перенос не подтверждён</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          {previewError && !unknown ? (
            <Alert variant="destructive">
              <AlertTitle>Интервал недоступен</AlertTitle>
              <AlertDescription>{previewError}</AlertDescription>
            </Alert>
          ) : null}
          {unknown && !pending ? (
            <Alert>
              <AlertTitle>Результат запроса неизвестен</AlertTitle>
              <AlertDescription>
                Повторите сохранённый перенос без изменений.
              </AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter className="sm:flex-wrap [&>button]:min-w-0 [&>button]:max-w-full [&>button]:h-auto [&>button]:whitespace-normal [&>button]:py-2">
            {needsRefresh ? (
              <Button
                type="button"
                variant="outline"
                disabled={locked}
                onClick={() => void reload()}
              >
                Перечитать запись
              </Button>
            ) : null}
            {!unknown ? (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => setConfirmOpen(false)}
              >
                Выбрать другое время
              </Button>
            ) : null}
            <Button
              type="button"
              disabled={
                pending ||
                broken ||
                needsRefresh ||
                (!unknown && Boolean(previewError))
              }
              onClick={() => void submit()}
            >
              <CalendarClock aria-hidden="true" data-icon="inline-start" />
              {pending
                ? "Переносим…"
                : unknown
                  ? "Повторить исходный перенос"
                  : "Перенести запись"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
