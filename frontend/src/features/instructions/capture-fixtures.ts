import type { CalendarAppointment } from "@/features/calendar/calendar-board";
import type { RecordData } from "@/lib/types";
import type { Draft } from "@/features/commands/schema-model";

// Hand-written fictional people. No source exports, production records or
// real contact details belong to public instruction assets.
export const referenceChoices: Record<
  string,
  { value: string; label: string }[]
> = {
  clients: [{ value: "101", label: "Анна Соколова" }],
  branches: [{ value: "102", label: "Центральный" }],
  employees: [{ value: "103", label: "Ольга Миронова" }],
  resources: [{ value: "104", label: "Кабинет 1" }],
  services: [{ value: "105", label: "Лазерная эпиляция · голени" }],
  channels: [{ value: "106", label: "Сайт" }],
};

export const captureDrafts: Record<string, Draft> = {
  "WF-01": {
    networkId: "100",
    fullName: "Анна Соколова",
    birthDate: "1995-04-17",
    contacts: [
      { kind: "email", value: "anna.sokolova@example.invalid", primary: true },
    ],
    note: "Предпочитает запись после 18:00",
  },
  "WF-04": {
    networkId: "100",
    clientId: "101",
    branchId: "102",
    employeeId: "103",
    resourceId: "104",
    sourceId: "106",
    startsAt: "2026-09-30T15:00:00Z",
    endsAt: "2026-09-30T15:30:00Z",
    items: [{ serviceId: "105", quantity: "1" }],
  },
};

export const captureAppointments: CalendarAppointment[] = [
  {
    id: "201",
    title: "Анна Соколова",
    subtitle: "Лазерная эпиляция · голени · 30 мин",
    startsAt: "2026-09-30T09:00:00Z",
    endsAt: "2026-09-30T09:30:00Z",
    employeeId: "103",
    resourceId: "104",
    statusLabel: "Подтверждён",
    tone: "success",
  },
  {
    id: "202",
    title: "Мария Белова",
    subtitle: "Консультация · 30 мин",
    startsAt: "2026-09-30T10:00:00Z",
    endsAt: "2026-09-30T10:30:00Z",
    employeeId: "107",
    resourceId: "108",
    statusLabel: "Запланирован",
    tone: "info",
  },
];

export const captureMessages: RecordData[] = [
  {
    recordID: "301",
    module: "messages",
    revision: 1,
    direction: "in",
    state: "delivered",
    occurred_at: "2026-09-30T08:00:00Z",
    text: "Здравствуйте! Можно перенести запись на вечер?",
  },
  {
    recordID: "302",
    module: "messages",
    revision: 1,
    direction: "out",
    state: "read",
    occurred_at: "2026-09-30T08:02:00Z",
    text: "Анна, добрый день. Есть свободное время в 18:00. Вам удобно?",
  },
  {
    recordID: "303",
    module: "messages",
    revision: 1,
    direction: "in",
    state: "delivered",
    occurred_at: "2026-09-30T08:03:00Z",
    text: "В 18:00 удобно, спасибо!",
  },
];
