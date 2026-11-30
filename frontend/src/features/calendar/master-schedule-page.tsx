"use client";

import { useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Temporal } from "@js-temporal/polyfill";
import { ChevronLeft, ChevronRight } from "lucide-react";
import useSWR from "swr";
import { fetcher } from "@/lib/api";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { PageHeader } from "@/components/shared/page-header";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/shared/date-time-picker";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { CalendarBranchFilter } from "./calendar-branch-filter";

type Appointment = {
  id: string;
  branchId: string;
  startsAt: string;
  endsAt: string | null;
  clientName: string;
  services: string;
  source?: "yclients";
};
type Schedule = { appointments: Appointment[] };

function safeDate(value: string | null, fallback: string) {
  try {
    return value ? Temporal.PlainDate.from(value).toString() : fallback;
  } catch {
    return fallback;
  }
}

export function MasterSchedulePage() {
  const { networkId, branchId, setBranchId, branches, timeZone } = useWorkspace();
  const params = useSearchParams(), router = useRouter(), path = usePathname();
  const calendarBranchId = branches.some((branch) => branch.recordID === branchId)
    ? branchId
    : (branches[0]?.recordID ?? "");
  const zone = String(branches.find((branch) => branch.recordID === calendarBranchId)?.timezone ?? timeZone);
  const today = Temporal.Now.plainDateISO(zone).toString();
  const [date, setDate] = useState(() => safeDate(params.get("date"), today));
  const [view, setView] = useState<"day" | "week">(params.get("view") === "week" ? "week" : "day");
  const current = Temporal.PlainDate.from(date);
  const start = view === "week" ? current.subtract({ days: current.dayOfWeek - 1 }) : current;
  const end = start.add({ days: view === "week" ? 7 : 1 });
  const from = start.toZonedDateTime(zone).toInstant().toString();
  const to = end.toZonedDateTime(zone).toInstant().toString();
  const key = calendarBranchId
    ? `/v1/my-schedule?${new URLSearchParams({ networkId, branchId: calendarBranchId, from, to })}`
    : null;
  const schedule = useSWR<Schedule>(key, fetcher);
  const appointments = (schedule.data?.appointments ?? []).filter((item) => item.branchId === calendarBranchId);
  const days = Array.from({ length: view === "week" ? 7 : 1 }, (_, index) => start.add({ days: index }));
  const time = (item: Appointment, value: string) => item.source === "yclients" ? value.slice(11, 16) : new Intl.DateTimeFormat("ru-RU", { timeZone: zone, hour: "2-digit", minute: "2-digit" }).format(new Date(value));
  const dayOf = (item: Appointment) => item.source === "yclients" ? item.startsAt.slice(0, 10) : Temporal.Instant.from(item.startsAt).toZonedDateTimeISO(zone).toPlainDate().toString();
  const navigate = (next: string, nextView = view) => {
    const valid = safeDate(next, date);
    setDate(valid);
    setView(nextView);
    router.replace(`${path}?${new URLSearchParams({ date: valid, view: nextView })}`, { scroll: false });
  };

  return (
    <div className="calendar-page flex min-w-0 flex-col">
      <PageHeader title="Моё расписание">
        <Button variant="outline" size="icon-sm" aria-label="Предыдущий период" onClick={() => navigate(current.subtract({ days: view === "week" ? 7 : 1 }).toString())}><ChevronLeft /></Button>
        <Button variant="outline" size="sm" onClick={() => navigate(today)}>Сегодня</Button>
        <Button variant="outline" size="icon-sm" aria-label="Следующий период" onClick={() => navigate(current.add({ days: view === "week" ? 7 : 1 }).toString())}><ChevronRight /></Button>
        <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={view} onValueChange={(value) => { if (value === "day" || value === "week") navigate(date, value); }} aria-label="Вид расписания">
          <ToggleGroupItem value="day">День</ToggleGroupItem>
          <ToggleGroupItem value="week">Неделя</ToggleGroupItem>
        </ToggleGroup>
      </PageHeader>
      <div className="flex flex-wrap items-center gap-3 py-3">
        <label className="flex items-center gap-2 text-sm font-medium">
          <span>Дата</span>
          <DatePicker className="w-44" timeZone={zone} value={date} onChange={(value) => { if (value) navigate(value); }} />
        </label>
        <CalendarBranchFilter branches={branches} branchId={calendarBranchId} onChange={setBranchId} />
      </div>
      {schedule.error ? <ErrorState error={schedule.error.message} onRetry={() => void schedule.mutate()} /> : schedule.isLoading ? <LoadingState /> : (
        <div className="grid gap-4 pb-6">
          {days.map((day) => {
            const rows = appointments.filter((item) => dayOf(item) === day.toString()).sort((a, b) => time(a, a.startsAt).localeCompare(time(b, b.startsAt)));
            return <section key={day.toString()} className="rounded-xl border bg-card p-4" aria-label={day.toLocaleString("ru-RU", { month: "long", day: "numeric", weekday: "long" })}>
              <h2 className="mb-3 text-base font-semibold">{day.toLocaleString("ru-RU", { month: "long", day: "numeric", weekday: "long" })}</h2>
              {rows.length ? <ol className="grid gap-2">{rows.map((item) => <li key={item.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 rounded-lg border bg-background px-4 py-3">
                <time className="min-w-28 font-semibold">{time(item, item.startsAt)}{item.endsAt ? `–${time(item, item.endsAt)}` : ""}</time>
                <span>{item.clientName}</span>
                {item.services ? <span className="text-sm text-muted-foreground">{item.services}</span> : null}
                {item.source === "yclients" ? <span className="text-xs text-muted-foreground">YCLIENTS</span> : null}
              </li>)}</ol> : <p className="text-sm text-muted-foreground">Записей нет</p>}
            </section>;
          })}
        </div>
      )}
    </div>
  );
}
