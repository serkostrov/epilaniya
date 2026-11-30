"use client";
import { useEffect, useRef, useState } from "react";
import { LatestWidgetRead, futureSlots, SLOT_FRESHNESS_MS } from "./read-state";
import { type ReadSlotDay, readySlotPage, slotDayIsFresh, visibleSlotPages, mergeSlotPage } from "./slot-pages";
import { BookingRequestError, BookingSubmission, sameBookingContext } from "./booking-submission";
import { ArrowLeft, Check, ChevronRight, MapPin, Users, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldSet,
  FieldLegend,
} from "@/components/ui/field";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { type MapPoint } from "./map-urls";
import { BranchMap } from "./branch-map";
import { PhoneVerification } from "./phone-verification";
type Branch = {
  id: string;
  name: string;
  address: string;
  timezone: string;
  openingHours: { weekdays: number[]; from: string; to: string } | null;
  mapUrl: string | null;
  mapPoint?: MapPoint | null;
};
type Employee = {
  id: string;
  name: string;
  branchIds: string[];
  serviceIds: string[];
};
type Service = {
  id: string;
  branchId: string;
  name: string;
  category: string;
  priceMinor: string;
  durationMinutes: number;
};
type Config = {
  version: string;
  title: string;
  legalReady: boolean;
  testMode: boolean;
  phoneVerification?: { required: boolean; methods: ("vk" | "telegram" | "sms")[] };
  consents: { id: string; text: string; url?: string; required: boolean }[];
};
type Catalog = {
  branches: Branch[];
  employees: Employee[];
  services: Service[];
  config: Config;
};
type Attribution = Partial<
  Record<
    "utmSource" | "utmMedium" | "utmCampaign" | "utmContent" | "utmTerm",
    string
  >
>;
type Session = {
  widgetId: string;
  api: string;
  session: string;
  parentOrigin: string;
  attribution?: Attribution;
};
type BookingAppProps = {
  direct?: { widgetId: string; api: string; branchId?: string };
};
type Slot = { startsAt: string; label: string };
type SlotQuote = {
  totalMinor: string;
  durationMinutes: number;
  slotStepMinutes: number;
  openingHours: { weekdays: number[]; from: string; to: string };
};
type SlotDay = ReadSlotDay<Slot, SlotQuote>;
type Customer = {
  firstName: string;
  lastName: string;
  middleName: string;
  phone: string;
  email: string;
  comment: string;
};
const money = (minor: string) => {
  const value = BigInt(minor),
    fraction = value % 100n;
  return new Intl.NumberFormat("ru-RU", {
    style: "currency",
    currency: "RUB",
    minimumFractionDigits: fraction ? 2 : 0,
    maximumFractionDigits: 2,
  })
    .formatToParts(value / 100n)
    .map((part) =>
      part.type === "fraction"
        ? fraction.toString().padStart(2, "0")
        : part.value,
    )
    .join("");
};
const titles = [
  "Выберите филиал",
  "Выберите специалиста",
  "Выберите услуги",
  "Выберите дату и время",
  "Ваша запись",
  "Контактные данные",
];
const blank: Customer = {
  firstName: "",
  lastName: "",
  middleName: "",
  phone: "",
  email: "",
  comment: "",
};
const invalidResponse = "Сервис записи вернул некорректный ответ. Попробуйте снова.";
const DAYS_PER_PAGE = 7;
const MAX_SEARCH_DAYS = 367;
function addDays(date: string, count: number) {
  const day = new Date(`${date}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() + count);
  return day.toISOString().slice(0, 10);
}
function dateLabel(date: string) {
  const label = new Intl.DateTimeFormat("ru-RU", {
    weekday: "long", day: "numeric", month: "long",
    timeZone: "UTC",
  }).format(new Date(`${date}T12:00:00Z`));
  return label[0].toUpperCase() + label.slice(1);
}
function localDate(timezone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
export function BookingApp({ direct }: BookingAppProps) {
  const [session, setSession] = useState<Session | null>(null),
    [directMode, setDirectMode] = useState(false),
    [data, setData] = useState<Catalog | null>(null),
    [step, setStep] = useState(0),
    [branchId, setBranchId] = useState(""),
    [employeeId, setEmployeeId] = useState<string | null>(null),
    [serviceIds, setServiceIds] = useState<string[]>([]),
    [category, setCategory] = useState(""),
    [date, setDate] = useState(""),
    [slotDays, setSlotDays] = useState<SlotDay[]>([]),
    [loadingDays, setLoadingDays] = useState(false),
    [hasMoreDays, setHasMoreDays] = useState(true),
    [slot, setSlot] = useState<Slot | null>(null),
    [quote, setQuote] = useState<SlotQuote | null>(null),
    [customer, setCustomer] = useState(blank),
    [consents, setConsents] = useState<Record<string, boolean>>({}),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [submitting, setSubmitting] = useState(false),
    [unresolved, setUnresolved] = useState(false),
    [phoneProof, setPhoneProof] = useState<{ value: string; phone: string; session: Session; expiresAt: number } | null>(null),
    [map, setMap] = useState(false),
    [booking, setBooking] = useState<{
      reference: string;
      startsAt: string;
      endsAt: string;
      totalMinor: string;
      branchName: string;
      timezone: string;
    } | null>(null);
  const [submission] = useState(() => new BookingSubmission());
  const [slotRead] = useState(() => new LatestWidgetRead());
  const [readClock, setReadClock] = useState(Date.now);
  const formLocked = submitting || unresolved;
  const heading = useRef<HTMLHeadingElement>(null),
    sessionRef = useRef<Session | null>(null),
    slotRequest = useRef(0),
    verificationEpoch = useRef(0);
  const currentVerificationEpoch = verificationEpoch.current;
  function adoptSession(next: Session, branchHint?: string) {
    if (!submission.permitsContext(next)) {
      setError("Предыдущая отправка ещё не подтверждена. Откройте исходную ссылку записи и повторите отправку.");
      return;
    }
    if (sessionRef.current?.session !== next.session || (sessionRef.current && !sameBookingContext(sessionRef.current, next)))
      { verificationEpoch.current++; setPhoneProof(null); }
    if (sessionRef.current && !sameBookingContext(sessionRef.current, next))
      startAnother();
    if (submission.intent && sessionRef.current?.session !== next.session)
      setError("Подключение обновлено. Повторите отправку.");
    sessionRef.current = next;
    setSession(next);
    if (!submission.intent && branchHint && /^\d{1,30}$/.test(branchHint))
      setBranchId(branchHint);
  }
  useEffect(() => {
    submission.activate();
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!submission.intent) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      submission.stop();
      slotRead.invalidate();
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [submission]);
  async function request(
    action: string,
    payload: unknown,
    current = session,
    key?: string,
    signal?: AbortSignal,
  ) {
    if (!current) throw Error("Откройте запись с сайта");
    const response = await fetch(
      `${current.api}/public/booking/${current.widgetId}/${action}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-widget-session": current.session,
          ...(key ? { "idempotency-key": key } : {}),
        },
        body: action === "book" && typeof payload === "string" ? payload : JSON.stringify(payload),
        credentials: "omit",
        cache: "no-store",
        signal,
      },
    ).catch(() => { throw Error("Не удалось подключиться к сервису записи. Проверьте интернет и попробуйте снова."); });
    const body = await response.json().catch(() => null);
    if (!body || typeof body !== "object")
      throw new BookingRequestError(invalidResponse, response.status, "INVALID_RESPONSE");
    if (!response.ok || body.ok === false)
      throw new BookingRequestError(
        body.error?.message ?? "Не удалось загрузить данные",
        response.status,
        typeof body.error?.code === "string" ? body.error.code : "INVALID_RESPONSE",
      );
    if (
      (action === "catalog" &&
        (!body.config || !Array.isArray(body.branches) ||
          !Array.isArray(body.employees) || !Array.isArray(body.services))) ||
      (action === "slots" &&
        (!Array.isArray(body.slots) || typeof body.totalMinor !== "string" ||
          !Number.isFinite(body.durationMinutes) ||
          !Number.isSafeInteger(body.slotStepMinutes) || body.slotStepMinutes <= 0 ||
          !body.openingHours || !Array.isArray(body.openingHours.weekdays) ||
          typeof body.openingHours.from !== "string" || typeof body.openingHours.to !== "string")) ||
      (action === "slots-page" &&
        (!Array.isArray(body.days) || body.days.length > DAYS_PER_PAGE ||
          typeof body.hasMore !== "boolean" ||
          (body.hasMore && body.days.length !== DAYS_PER_PAGE) ||
          body.days.some((day: SlotDay & SlotQuote) =>
            typeof day.date !== "string" || !Array.isArray(day.slots) ||
            day.slots.some((slot) => typeof slot.startsAt !== "string" || typeof slot.label !== "string") ||
            typeof day.totalMinor !== "string" || !Number.isFinite(day.durationMinutes) ||
            !Number.isSafeInteger(day.slotStepMinutes) || day.slotStepMinutes <= 0 ||
            !day.openingHours || !Array.isArray(day.openingHours.weekdays) ||
            typeof day.openingHours.from !== "string" || typeof day.openingHours.to !== "string"))) ||
      (action === "book" &&
        (!body.booking || typeof body.booking.reference !== "string" ||
          typeof body.booking.startsAt !== "string" ||
          typeof body.booking.totalMinor !== "string"))
    ) throw new BookingRequestError(invalidResponse, response.status, "INVALID_RESPONSE");
    return body;
  }
  useEffect(() => {
    const parentOrigin = decodeURIComponent(location.hash.slice(1));
    const embedded = window.parent !== window && /^https?:\/\//.test(parentOrigin);
    setDirectMode(!!direct && !embedded);
    if (direct && !embedded) {
      const currentOrigin = location.origin;
      let apiOrigin: string;
      try {
        const parsed = new URL(direct.api);
        if (
          parsed.origin !== direct.api ||
          (parsed.protocol !== "https:" &&
            !(parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname))) ||
          !/^[\w-]{3,80}$/.test(direct.widgetId)
        ) throw Error("Настройки прямой ссылки некорректны.");
        apiOrigin = parsed.origin;
      } catch {
        setError("Настройки прямой ссылки некорректны.");
        return;
      }
      let active = true;
      const controller = new AbortController();
      fetch(`${apiOrigin}/public/booking/${direct.widgetId}/bootstrap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      })
        .then(async (response) => {
          const result = await response.json().catch(() => null);
          if (!response.ok || !result || typeof result.session !== "string")
            throw Error(result?.error?.message ?? "Прямая ссылка пока не разрешена для этого адреса.");
          if (
            result.config?.id !== direct.widgetId ||
            result.config?.frameOrigin !== currentOrigin
          ) throw Error("Прямая ссылка не совпадает с настройкой виджета.");
          if (active) {
            adoptSession({
              widgetId: direct.widgetId,
              api: apiOrigin,
              session: result.session,
              parentOrigin: currentOrigin,
            });
          }
        })
        .catch((reason) => {
          if (active) setError((reason as Error).message);
        });
      return () => { active = false; controller.abort(); };
    }
    if (!/^https?:\/\//.test(parentOrigin)) {
      setError("Откройте онлайн-запись с сайта филиала");
      return;
    }
    const receive = (event: MessageEvent) => {
      if (
        event.source !== parent ||
        event.origin !== parentOrigin ||
        event.data?.type !== "epilaniya:init"
      )
        return;
      const v = event.data;
      if (typeof v.api !== "string" || typeof v.session !== "string") return;
      adoptSession({
        widgetId: v.widgetId,
        api: v.api,
        session: v.session,
        parentOrigin,
        attribution: v.attribution,
      }, typeof v.branchId === "string" ? v.branchId : undefined);
    };
    window.addEventListener("message", receive);
    parent.postMessage({ type: "epilaniya:ready" }, parentOrigin);
    return () => window.removeEventListener("message", receive);
  }, [direct]);
  useEffect(() => {
    if (!session || submission.intent) return;
    let active = true;
    const controller = new AbortController();
    slotRead.invalidate();
    slotRequest.current++;
    setData(null);
    setSlotDays([]);
    setLoadingDays(false);
    setHasMoreDays(true);
    setQuote(null);
    setSlot(null);
    setStep((current) => Math.min(current, 2));
    setBusy(true);
    request("catalog", {}, session, undefined, controller.signal)
      .then((result) => {
        if (active) {
          setData(result);
          const requestedBranch = direct?.branchId;
          if (requestedBranch && result.branches.some((item: Branch) => item.id === requestedBranch))
            setBranchId(requestedBranch);
          setError("");
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
      controller.abort();
      slotRead.invalidate();
    };
  }, [session, direct?.branchId, slotRead]);
  useEffect(() => {
    if (!session) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submission.intent)
        parent.postMessage({ type: "epilaniya:close" }, session.parentOrigin);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [session]);
  useEffect(() => {
    heading.current?.focus();
  }, [step, booking]);
  const branch = data?.branches.find((b) => b.id === branchId),
    employee = data?.employees.find((e) => e.id === employeeId && e.branchIds.includes(branchId));
  function chooseBranch(id: string) {
    if (submission.intent) return;
    setBranchId(id);
    setEmployeeId(null);
    setServiceIds([]);
    setCategory("");
    resetTime();
  }
  const services =
    data?.services.filter(
      (s) =>
        s.branchId === branchId &&
        (!employeeId || employee?.serviceIds.includes(s.id)),
    ) ?? [];
  const selected = services.filter((s) => serviceIds.includes(s.id)),
    categories = [...new Set(services.map((s) => s.category))];
  const total = selected
    .reduce((n, s) => n + BigInt(s.priceMinor), 0n)
    .toString();
  function resetTime() {
    if (submission.intent) return;
    setDate("");
    setSlot(null);
    setQuote(null);
    setSlotDays([]);
    setLoadingDays(false);
    setHasMoreDays(true);
    slotRead.invalidate();
    slotRequest.current++;
  }
  function changeStep(next: number) {
    if (submission.intent) return;
    setStep(next);
    setError("");
  }
  async function loadSlotDays(firstDate: string, append = false) {
    if (submission.intent) return;
    const currentSession = sessionRef.current;
    if (!currentSession) return;
    const sequence = ++slotRequest.current;
    const read = slotRead.start(JSON.stringify([currentSession, branchId, employeeId, serviceIds]));
    const selection = { branchId, employeeId, serviceIds: [...serviceIds] };
    if (!append) {
      setDate("");
      setSlot(null);
      setQuote(null);
      setHasMoreDays(true);
    }
    if (!append) setSlotDays([]);
    setLoadingDays(true);
    setError("");
    const loadedDays: SlotDay[] = [];
    let scanned = 0;
    let hasMore = true;
    while (scanned < MAX_SEARCH_DAYS && sequence === slotRequest.current && slotRead.isCurrent(read)) {
      const pageDate = addDays(firstDate, scanned);
      try {
        const result = await request("slots-page", { ...selection, date: pageDate }, currentSession, undefined, read.signal);
        if (sequence !== slotRequest.current || !slotRead.isCurrent(read)) return;
        if (result.days.some((day: SlotDay, index: number) =>
          day.date !== addDays(pageDate, index))) throw Error(invalidResponse);
        loadedDays.push(...readySlotPage<Slot, SlotDay & SlotQuote>(result.days, pageDate));
        hasMore = result.hasMore;
      } catch (failure) {
        if (sequence !== slotRequest.current || !slotRead.isCurrent(read)) return;
        loadedDays.push({
          date: pageDate, slots: [], quote: null, status: "error", pageDate, refreshedAt: Date.now(),
          error: (failure as Error).message,
        });
        hasMore = false;
      }
      scanned += DAYS_PER_PAGE;
      if (!hasMore || loadedDays.some((day) => day.slots.length || day.status === "error")) break;
    }
    if (sequence === slotRequest.current && slotRead.isCurrent(read)) {
      setHasMoreDays(hasMore && scanned < MAX_SEARCH_DAYS);
      setSlotDays((current) => append ? [...current, ...loadedDays] : loadedDays);
      setLoadingDays(false);
      setReadClock(Date.now());
    }
  }
  async function refreshLoadedDays() {
    if (submission.intent || loadingDays || booking) return;
    const currentSession = sessionRef.current;
    if (!currentSession) return;
    const pages = visibleSlotPages(slotDays, date);
    if (!pages.length) return;
    const sequence = ++slotRequest.current;
    const read = slotRead.start(JSON.stringify([currentSession, branchId, employeeId, serviceIds]));
    const selection = { branchId, employeeId, serviceIds: [...serviceIds] };
    setReadClock(Date.now());
    setLoadingDays(true);
    let refreshed = slotDays;
    for (const pageDate of pages) {
      try {
        const result = await request("slots-page", { ...selection, date: pageDate }, currentSession, undefined, read.signal);
        if (sequence !== slotRequest.current || !slotRead.isCurrent(read)) return;
        if (result.days.some((day: SlotDay, index: number) => day.date !== addDays(pageDate, index))) throw Error(invalidResponse);
        refreshed = mergeSlotPage(refreshed, pageDate, readySlotPage<Slot, SlotDay & SlotQuote>(result.days, pageDate));
      } catch (failure) {
        if (sequence !== slotRequest.current || !slotRead.isCurrent(read)) return;
        refreshed = mergeSlotPage(refreshed, pageDate, [{ date: pageDate, pageDate, slots: [], quote: null,
          refreshedAt: Date.now(), status: "error", error: (failure as Error).message }]);
      }
    }
    if (sequence !== slotRequest.current || !slotRead.isCurrent(read)) return;
    setSlotDays(refreshed);
    setReadClock(Date.now());
    setLoadingDays(false);
    if (slot) {
      const updated = refreshed.find(day => day.date === date);
      if (!updated || !slotDayIsFresh(updated) || !updated.slots.some(item => item.startsAt === slot.startsAt)) {
        setSlot(null); setQuote(null); setStep(3);
        setError("Время недоступно. Выберите другое время.");
      } else setQuote(updated.quote);
    }
  }
  useEffect(() => {
    if (step < 3 || !session || booking || submission.intent || loadingDays || !slotDays.length) return;
    const pages = visibleSlotPages(slotDays, date);
    const visible = slotDays.filter(day => pages.includes(day.pageDate));
    const expiry = Math.min(...visible.map(day => day.refreshedAt + SLOT_FRESHNESS_MS),
      ...visible.flatMap(day => day.slots.map(item => Date.parse(item.startsAt))));
    const refresh = () => { if (!document.hidden) void refreshLoadedDays(); };
    const timer = window.setTimeout(refresh, Math.max(1, expiry - Date.now()));
    window.addEventListener("focus", refresh);
    const visibility = () => { if (!document.hidden) refresh(); };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [step, session, booking, loadingDays, slotDays, date, branchId, employeeId, serviceIds, submission, unresolved, submitting]);
  const selectedSlotFresh = !!slot && slotDayIsFresh(slotDays.find(day => day.date === date), readClock) && Date.parse(slot.startsAt) > readClock;
  async function next(event: React.MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    if (step >= 3 && (loadingDays || !selectedSlotFresh || !slotDayIsFresh(slotDays.find(day => day.date === date)) || !slot || Date.parse(slot.startsAt) <= Date.now())) { await refreshLoadedDays(); return; }
    if (step === 2) {
      changeStep(3);
      await loadSlotDays(localDate(branch?.timezone ?? "Europe/Moscow"));
    } else changeStep(step + 1);
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const currentSession = sessionRef.current;
    if (
      submission.pending || !currentSession ||
      (!submission.intent && (!slot || !data || !branch ||
        selected.length === 0 || selected.length !== serviceIds.length))
    ) return;
    const verificationRequired = data?.config.phoneVerification?.required === true;
    const validProof = phoneProof && phoneProof.phone === customer.phone && phoneProof.session.session === currentSession.session && sameBookingContext(phoneProof.session, currentSession) && phoneProof.expiresAt > Date.now();
    if (!submission.intent && verificationRequired && !validProof) {
      setError("Подтвердите телефон перед записью.");
      return;
    }
    if (!submission.intent && (!selectedSlotFresh || !slotDayIsFresh(slotDays.find(day => day.date === date)) || Date.parse(slot!.startsAt) <= Date.now())) {
      setError("Обновляем доступное время. Повторите отправку после проверки.");
      await refreshLoadedDays();
      return;
    }
    slotRead.invalidate();
    slotRequest.current++;
    setLoadingDays(false);
    setSubmitting(true);
    setBusy(true);
    setError("");
    const payload = submission.intent ? JSON.parse(submission.intent.body) : {
      branchId,
      employeeId,
      serviceIds,
      startsAt: slot!.startsAt,
      customer,
      consents,
      configVersion: data!.config.version,
      ...(verificationRequired && validProof ? { phoneVerification: phoneProof.value } : {}),
      ...(currentSession.attribution ? { attribution: currentSession.attribution } : {}),
    };
    const result = await submission.submit(
      currentSession,
      payload,
      { branchName: branch?.name ?? "", timezone: branch?.timezone ?? "Europe/Moscow" },
      (intent) => request("book", intent.body, currentSession, intent.key),
    );
    if ("ignored" in result) return;
    setSubmitting(false);
    setBusy(false);
    setUnresolved(submission.intent !== null);
    if ("booking" in result) setBooking(result.booking);
    else {
      setError(result.error);
      if (result.code === "EMBED_SESSION_EXPIRED") {
        if (directMode) {
          setBusy(true);
          try {
            const token = await submission.refreshSession(
              currentSession,
              location.origin,
              () => request("bootstrap", {}, currentSession),
            );
            if (token && sessionRef.current && sameBookingContext(sessionRef.current, currentSession)) {
              adoptSession({ ...currentSession, session: token });
              setError("Подключение обновлено. Повторите отправку.");
            }
          } catch (failure) {
            if (sessionRef.current === currentSession) setError((failure as Error).message);
          } finally {
            if (sessionRef.current && sameBookingContext(sessionRef.current, currentSession)) setBusy(false);
          }
        } else parent.postMessage({
          type: "epilaniya:ready",
          refreshSession: true,
          widgetId: currentSession.widgetId,
          api: currentSession.api,
          parentOrigin: currentSession.parentOrigin,
        }, currentSession.parentOrigin);
      }
      if (
        !result.unknown &&
        ["SLOT_TAKEN", "SLOT_CONFLICT", "CONCURRENT_UPDATE"].includes(
          result.code ?? "",
        )
      ) {
        setSlot(null);
        setStep(3);
        await loadSlotDays(date);
        setError("Время уже занято. Выберите другое время.");
      }
    }
  }
  const canNext =
    step === 0
      ? !!branch
      : step === 1
        ? !employeeId || !!employee?.branchIds.includes(branchId)
        : step === 2
          ? selected.length > 0 && selected.length === serviceIds.length
          : step === 3
            ? selectedSlotFresh
            : true;
  const close = () => {
    if (session && !submission.intent)
      parent.postMessage({ type: "epilaniya:close" }, session.parentOrigin);
  };
  function startAnother() {
    if (submission.intent) return;
    setBooking(null);
    setStep(0);
    setBranchId(directMode ? direct?.branchId ?? "" : "");
    setEmployeeId(null);
    setServiceIds([]);
    setCategory("");
    setDate("");
    setSlotDays([]);
    setLoadingDays(false);
    setHasMoreDays(true);
    slotRead.invalidate();
    slotRequest.current++;
    setSlot(null);
    setQuote(null);
    setCustomer(blank);
    setPhoneProof(null);
    setConsents({});
    setError("");
  }
  return (
    <div className="app">
      <header className="top">
        {step > 0 && !booking ? (
          <Button
            variant="ghost"
            size="icon"
            aria-label="Назад"
            disabled={formLocked}
            onClick={() => changeStep(step - 1)}
          >
            <ArrowLeft />
          </Button>
        ) : null}
        <span className="brand">ЭПИЛАНИЯ</span>
        {!directMode ? <Button
          variant="ghost"
          size="icon"
          aria-label="Закрыть запись"
          disabled={formLocked}
          onClick={close}
        >
          <X />
        </Button> : null}
      </header>
      {booking ? (
        <main className="content success">
          <div className="success-mark">
            <Check size={32} />
          </div>
          <h1 tabIndex={-1} ref={heading}>
            Вы записаны
          </h1>
          <p>{booking.branchName}</p>
          <p>
            {new Intl.DateTimeFormat("ru-RU", {
              timeZone: booking.timezone,
              dateStyle: "long",
              timeStyle: "short",
            }).format(new Date(booking.startsAt))}
          </p>
          <p className="price">{money(booking.totalMinor)}</p>
          <p className="meta">Номер записи: {booking.reference}</p>
          <Button onClick={directMode ? startAnother : close}>
            {directMode ? "Новая запись" : "Готово"}
          </Button>
        </main>
      ) : (
        <>
          <main className="content">
            <div className="steps" aria-label={`Шаг ${step + 1} из 6`}>
              {titles.map((_, i) => (
                <span key={i} className={i <= step ? "done" : ""} />
              ))}
            </div>
            <h1 tabIndex={-1} ref={heading}>
              {titles[step]}
            </h1>
            {error ? (
              <Alert variant="destructive">
                <AlertTitle>{error}</AlertTitle>
              </Alert>
            ) : null}
            {unresolved ? (
              <Alert>
                <AlertTitle>Итог отправки неизвестен. Повторите её без изменения данных.</AlertTitle>
              </Alert>
            ) : null}
            {!data ? (
              <>
                <Skeleton className="h-24 w-full" />
                <Skeleton className="h-24 w-full" />
                {error && session ? (
                  <Button
                    variant="outline"
                    onClick={() => setSession({ ...session })}
                  >
                    Повторить загрузку
                  </Button>
                ) : null}
                {error && direct && !session ? (
                  <Button variant="outline" onClick={() => location.reload()}>
                    Повторить подключение
                  </Button>
                ) : null}
              </>
            ) : (
              <>
                {step === 0 ? (
                  <>
                    <Tabs
                      value={map ? "map" : "list"}
                      onValueChange={(v) => {
                        setMap(v === "map");
                      }}
                    >
                      <TabsList variant="line" className="branch-tabs" aria-label="Вид филиалов">
                        <TabsTrigger value="list">Список</TabsTrigger>
                        <TabsTrigger value="map">На карте</TabsTrigger>
                      </TabsList>
                      <TabsContent value="map" className="branch-tab-panel">
                        <BranchMap branches={data.branches} selectedId={branchId} onSelect={chooseBranch} />
                        {branch ? (
                          <div className="map-branch-detail">
                            <strong>{branch.name}</strong>
                            <p>{branch.address}</p>
                            <Button onClick={() => changeStep(1)}>Записаться</Button>
                          </div>
                        ) : null}
                      </TabsContent>
                      <TabsContent value="list" className="branch-tab-panel">
                        <div className="choices">
                          {data.branches.map((b) => (
                            <button
                              key={b.id}
                              className="choice branch-choice"
                              aria-pressed={branchId === b.id}
                              onClick={() => chooseBranch(b.id)}
                            >
                              <BranchMap branches={[b]} preview />
                              <span className="branch-choice-body">
                                <span className="avatar"><MapPin size={22} /></span>
                                <span className="grow">
                                  <strong>{b.name}</strong>
                                  <small>{b.address}</small>
                                </span>
                                {branchId === b.id ? <Check size={20} /> : <ChevronRight size={20} />}
                              </span>
                            </button>
                          ))}
                        </div>
                      </TabsContent>
                    </Tabs>
                  </>
                ) : null}
                {step === 1 ? (
                  <div className="choices">
                    {[
                      { id: null, name: "Любой специалист" },
                      ...data.employees.filter((e) =>
                        e.branchIds.includes(branchId),
                      ),
                    ].map((e) => (
                      <button
                        key={e.id ?? "any"}
                        className="choice"
                        aria-pressed={employeeId === e.id}
                        onClick={() => {
                          setEmployeeId(e.id);
                          setServiceIds([]);
                          setCategory("");
                          resetTime();
                        }}
                      >
                        <span className="avatar">
                          {e.id ? (
                            e.name
                              .split(" ")
                              .slice(0, 2)
                              .map((w) => w[0])
                              .join("")
                          ) : (
                            <Users size={22} />
                          )}
                        </span>
                        <span className="grow">
                          <strong>{e.name}</strong>
                        </span>
                        {employeeId === e.id ? <Check size={20} /> : null}
                      </button>
                    ))}
                  </div>
                ) : null}
                {step === 2 ? (
                  <>
                    <Field>
                      <FieldLabel htmlFor="category">Направление</FieldLabel>
                      <select
                        id="category"
                        className="h-11 rounded-lg border bg-background px-3"
                        value={category}
                        onChange={(e) => setCategory(e.target.value)}
                      >
                        <option value="">Все направления</option>
                        {categories.map((c) => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    </Field>
                    <FieldSet>
                      <FieldLegend>Услуги</FieldLegend>
                      {services
                        .filter((s) => !category || s.category === category)
                        .map((s) => (
                          <label key={s.id} className="choice">
                            <Checkbox
                              checked={serviceIds.includes(s.id)}
                              disabled={
                                !serviceIds.includes(s.id) &&
                                serviceIds.length >= 12
                              }
                              onCheckedChange={(checked) => {
                                setServiceIds((ids) =>
                                  checked
                                    ? [...ids, s.id]
                                    : ids.filter((id) => id !== s.id),
                                );
                                resetTime();
                              }}
                              aria-label={s.name}
                            />
                            <span className="grow">
                              <strong>{s.name}</strong>
                              <small>{s.durationMinutes} мин</small>
                            </span>
                            <span className="price">{money(s.priceMinor)}</span>
                          </label>
                        ))}
                    </FieldSet>
                    {services.length === 0 ? (
                      <p>Нет услуг для выбранного специалиста.</p>
                    ) : null}
                  </>
                ) : null}
                {step === 3 ? (
                  <>
                    <div className="slot-day-list">
                      {slotDays.filter((day) => day.slots.length || day.status === "error").map((day) => (
                        <section className="slot-day" key={day.date} aria-labelledby={`day-${day.date}`}>
                          <h2 id={`day-${day.date}`}>{dateLabel(day.date)}</h2>
                          {day.status === "error" ? (
                            <div className="slot-day-error">
                              <p role="alert">{day.error}</p>
                              <Button variant="outline" size="sm" disabled={loadingDays}
                                onClick={() => loadSlotDays(day.date)}>
                                Повторить загрузку
                              </Button>
                            </div>
                          ) : (
                            <div className="slots" aria-label={`Свободное время: ${dateLabel(day.date)}`}>
                              {futureSlots(day.slots, readClock).map((available) => (
                                <button
                                  key={available.startsAt}
                                  type="button"
                                  aria-label={`${dateLabel(day.date)}, ${available.label}`}
                                  aria-pressed={slot?.startsAt === available.startsAt}
                                  disabled={!slotDayIsFresh(day, readClock) || loadingDays}
                                  onClick={() => {
                                    if (!slotDayIsFresh(day) || Date.parse(available.startsAt) <= Date.now()) { void refreshLoadedDays(); return; }
                                    setDate(day.date);
                                    setSlot(available);
                                    setQuote(day.quote);
                                  }}
                                >
                                  {available.label}
                                </button>
                              ))}
                            </div>
                          )}
                        </section>
                      ))}
                    </div>
                    {loadingDays ? (
                      <div className="slot-page-skeleton" role="status" aria-label="Загружаем свободное время">
                        {Array.from({ length: DAYS_PER_PAGE }, (_, index) => (
                          <div className="slot-page-skeleton-day" key={index}>
                            <Skeleton className="h-6 w-2/3" />
                            <div className="slots">
                              {Array.from({ length: 4 }, (_, slotIndex) => <Skeleton className="h-12 w-full" key={slotIndex} />)}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {!loadingDays && !hasMoreDays &&
                      !slotDays.some((day) => day.slots.length || day.status === "error") ? (
                      <p>Доступных дат для записи пока нет</p>
                    ) : null}
                    {hasMoreDays && slotDays.length > 0 ? (
                      <Button variant="outline" disabled={loadingDays} onClick={() =>
                        loadSlotDays(addDays(slotDays[slotDays.length - 1].date, 1), true)
                      }>
                        Показать ещё даты
                      </Button>
                    ) : null}
                  </>
                ) : null}
                {step === 4 ? (
                  <div>
                    <div className="summary">
                      <div>
                        <strong>{branch?.name}</strong>
                        <p className="meta">{branch?.address}</p>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => changeStep(0)}
                      >
                        Изменить
                      </Button>
                    </div>
                    <div className="summary">
                      <strong>{employee?.name ?? "Любой специалист"}</strong>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => changeStep(1)}
                      >
                        Изменить
                      </Button>
                    </div>
                    <div className="summary">
                      <strong>
                        {date} · {slot?.label}
                      </strong>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => changeStep(3)}
                      >
                        Изменить
                      </Button>
                    </div>
                    {selected.map((s) => (
                      <div className="summary" key={s.id}>
                        <span>{s.name}</span>
                        <span className="price">{money(s.priceMinor)}</span>
                      </div>
                    ))}
                    <Button variant="link" onClick={() => changeStep(2)}>
                      Изменить услуги
                    </Button>
                    <div className="summary">
                      <strong>Итого · {quote?.durationMinutes} мин</strong>
                      <span className="price">
                        {money(quote?.totalMinor ?? total)}
                      </span>
                    </div>
                  </div>
                ) : null}
                {step === 5 ? (
                  <form id="booking-contact" onSubmit={submit}>
                    <FieldGroup>
                      {(
                        [
                          {
                            key: "firstName",
                            label: "Имя",
                            auto: "given-name",
                            required: true,
                          },
                          {
                            key: "lastName",
                            label: "Фамилия",
                            auto: "family-name",
                          },
                          {
                            key: "middleName",
                            label: "Отчество",
                            auto: "additional-name",
                          },
                          {
                            key: "phone",
                            label: "Телефон",
                            type: "tel",
                            auto: "tel",
                            required: true,
                          },
                          {
                            key: "email",
                            label: "Email",
                            type: "email",
                            auto: "email",
                          },
                        ] as const
                      ).map((f) => (
                        <Field key={f.key}>
                          <FieldLabel htmlFor={f.key}>
                            {f.label}
                            {"required" in f && f.required ? " *" : ""}
                          </FieldLabel>
                          <Input
                            id={f.key}
                            name={f.key}
                            type={"type" in f ? f.type : "text"}
                            autoComplete={f.auto}
                            required={"required" in f && f.required}
                            disabled={formLocked}
                            maxLength={
                              f.key === "email"
                                ? 254
                                : f.key === "phone"
                                  ? 30
                                  : 80
                            }
                            value={customer[f.key]}
                            onChange={(e) => {
                              if (f.key === "phone") { verificationEpoch.current++; setPhoneProof(null); }
                              setCustomer((c) => ({ ...c, [f.key]: e.target.value }));
                            }}
                          />
                        </Field>
                      ))}
                      {data.config.phoneVerification?.required && session ? (
                        <PhoneVerification
                          key={JSON.stringify([customer.phone, session.api, session.widgetId, session.parentOrigin, session.session])}
                          phone={customer.phone}
                          methods={Array.isArray(data.config.phoneVerification.methods) ? data.config.phoneVerification.methods : []}
                          disabled={formLocked}
                          request={(action, payload, signal) => request(action, payload, session, undefined, signal)}
                          onProof={(value, expiresAt) => { if (currentVerificationEpoch === verificationEpoch.current) setPhoneProof(value && expiresAt ? { value, expiresAt, phone: customer.phone, session } : null); }}
                        />
                      ) : null}
                      <Field>
                        <FieldLabel htmlFor="comment">Комментарий</FieldLabel>
                        <Textarea
                          id="comment"
                          maxLength={1000}
                          disabled={formLocked}
                          value={customer.comment}
                          onChange={(e) =>
                            setCustomer((c) => ({
                              ...c,
                              comment: e.target.value,
                            }))
                          }
                        />
                      </Field>
                      <FieldSet>
                        <FieldLegend>Согласия</FieldLegend>
                        {data.config.consents.map((c) => (
                          <Field key={c.id} orientation="horizontal">
                            <Checkbox
                              id={c.id}
                              checked={consents[c.id] ?? false}
                              disabled={formLocked}
                              onCheckedChange={(v) =>
                                setConsents((old) => ({
                                  ...old,
                                  [c.id]: v === true,
                                }))
                              }
                            />
                            <label className="consent-label" htmlFor={c.id}>
                              {c.text}
                              {c.url ? (
                                <>
                                  {" "}
                                  <a
                                    href={c.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                  >
                                    Открыть документ
                                  </a>
                                </>
                              ) : null}
                            </label>
                          </Field>
                        ))}
                      </FieldSet>
                      {!data.config.legalReady ? (
                        <Alert>
                          <AlertTitle>
                            {data.config.testMode
                              ? "Тестовая запись. Юридические тексты ещё не утверждены."
                              : "Приём записей откроется после запуска CRM."}
                          </AlertTitle>
                        </Alert>
                      ) : null}
                    </FieldGroup>
                  </form>
                ) : null}
              </>
            )}
          </main>
          {submitting ? (
            <p className="submission-status" role="status" aria-live="polite">
              Отправляем заявку. Не закрывайте форму.
            </p>
          ) : null}
          {data ? (
            <footer className="footer">
              {step >= 2 ? (
                <div>
                  <p className="price">{money(quote?.totalMinor ?? total)}</p>
                  {quote ? (
                    <p className="meta">{quote.durationMinutes} мин</p>
                  ) : null}
                </div>
              ) : null}
              {step === 5 ? (
                <Button
                  key="submit"
                  type="submit"
                  form="booking-contact"
                  disabled={
                    busy ||
                    submitting ||
                    (!unresolved && ((data.config.phoneVerification?.required === true && (!phoneProof || phoneProof.phone !== customer.phone || (!session || phoneProof.session.session !== session.session || !sameBookingContext(phoneProof.session, session)) || phoneProof.expiresAt <= Date.now())) || !slot ||
                    !branch ||
                    selected.length === 0 ||
                    selected.length !== serviceIds.length ||
                    (!data.config.legalReady && !data.config.testMode) ||
                    data.config.consents.some(
                      (c) => c.required && !consents[c.id],
                    )))
                  }
                >
                  {busy ? "Оформляем…" : unresolved ? "Повторить отправку" : !data.config.legalReady && !data.config.testMode ? "Запись пока недоступна" : "Записаться"}
                </Button>
              ) : (
                <Button
                  key="next"
                  type="button"
                  disabled={!canNext || busy}
                  onClick={next}
                >
                  Продолжить
                  <ChevronRight data-icon="inline-end" />
                </Button>
              )}
            </footer>
          ) : null}
        </>
      )}
      {data?.config.testMode ? (
        <div className="test">Тестовый виджет</div>
      ) : null}
    </div>
  );
}
