export type BookingContext = {
  api: string;
  widgetId: string;
  parentOrigin: string;
};
export type BookingReceipt = {
  reference: string;
  startsAt: string;
  endsAt: string;
  totalMinor: string;
};
type Display = { branchName: string; timezone: string };
export type BookingIntent = Readonly<{
  context: Readonly<BookingContext>;
  body: string;
  key: string;
  display: Readonly<Display>;
}>;
export class BookingRequestError extends Error {
  readonly status?: number;
  readonly code?: string;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const sameBookingContext = (left: BookingContext, right: BookingContext) =>
  left.api === right.api &&
  left.widgetId === right.widgetId &&
  left.parentOrigin === right.parentOrigin;

const unknownFailure = (error: BookingRequestError) =>
  error.status === undefined || error.status < 400 || error.status >= 500 ||
  error.status === 408 || error.code === "INVALID_RESPONSE";

// These errors originate in the transactional booking attempt. A fresh token or
// config rejection cannot establish the outcome of an earlier unknown request.
const confirmedConflict = (error: BookingRequestError) =>
  error.status === 409 &&
  ["SLOT_TAKEN", "SLOT_CONFLICT", "CONCURRENT_UPDATE"].includes(error.code ?? "");

function confirmedReceipt(value: unknown, intent: BookingIntent): BookingReceipt {
  const response = value as { ok?: unknown; booking?: Partial<BookingReceipt> } | null;
  const booking = response?.booking;
  const request = JSON.parse(intent.body) as { startsAt?: unknown };
  if (
    response?.ok !== true || !booking ||
    typeof booking.reference !== "string" || !booking.reference.trim() ||
    typeof booking.startsAt !== "string" || booking.startsAt !== request.startsAt ||
    !Number.isFinite(Date.parse(booking.startsAt)) ||
    typeof booking.endsAt !== "string" ||
    !(Date.parse(booking.endsAt) > Date.parse(booking.startsAt)) ||
    typeof booking.totalMinor !== "string" || !/^\d+$/.test(booking.totalMinor)
  ) throw new BookingRequestError(
    "Сервер не подтвердил запись. Повторите отправку с теми же данными.",
    502,
    "INVALID_RESPONSE",
  );
  return booking as BookingReceipt;
}

type SubmissionResult =
  | { booking: BookingReceipt & Display }
  | { error: string; code?: string; unknown: boolean }
  | { ignored: true };

/** Keep private form data only in the mounted iframe, never in browser storage. */
export class BookingSubmission {
  intent: BookingIntent | null = null;
  pending = false;
  private active = true;
  private generation = 0;

  activate() { this.active = true; this.generation += 1; }
  stop() { this.active = false; this.generation += 1; }
  permitsContext(context: BookingContext) {
    return !this.intent || sameBookingContext(this.intent.context, context);
  }

  async refreshSession(
    context: BookingContext,
    frameOrigin: string,
    load: () => Promise<unknown>,
  ): Promise<string | null> {
    if (!this.active || !this.permitsContext(context)) return null;
    const generation = this.generation;
    let response: unknown;
    try { response = await load(); }
    catch (failure) {
      if (!this.active || generation !== this.generation || !this.permitsContext(context)) return null;
      throw failure;
    }
    const value = response as {
      session?: unknown;
      config?: { id?: unknown; frameOrigin?: unknown };
    } | null;
    if (!this.active || generation !== this.generation || !this.permitsContext(context)) return null;
    if (
      typeof value?.session !== "string" || !value.session ||
      value.config?.id !== context.widgetId || value.config.frameOrigin !== frameOrigin
    ) throw new BookingRequestError("Не удалось обновить подключение к исходной форме записи.", 502, "INVALID_RESPONSE");
    return value.session;
  }

  async submit(
    context: BookingContext,
    payload: Record<string, unknown>,
    display: Display,
    send: (intent: BookingIntent) => Promise<unknown>,
    newKey = () => crypto.randomUUID(),
  ): Promise<SubmissionResult> {
    if (!this.active || this.pending) return { ignored: true };
    const body = JSON.stringify(payload);
    const retrying = this.intent !== null;
    if (this.intent && (
      !this.permitsContext(context) || this.intent.body !== body
    )) return {
      error: "Итог предыдущей отправки неизвестен. Повторите её без изменения данных.",
      unknown: true,
    };
    this.intent ??= Object.freeze({
      context: Object.freeze({ api: context.api, widgetId: context.widgetId, parentOrigin: context.parentOrigin }),
      body,
      key: newKey(),
      display: Object.freeze({ ...display }),
    });
    const intent = this.intent;
    const generation = this.generation;
    this.pending = true;
    try {
      const response = await send(intent);
      if (!this.active || generation !== this.generation) return { ignored: true };
      const booking = confirmedReceipt(response, intent);
      this.intent = null;
      return { booking: { ...booking, ...intent.display } };
    } catch (failure) {
      if (!this.active || generation !== this.generation) return { ignored: true };
      const error = failure instanceof Error
        ? failure as BookingRequestError
        : new BookingRequestError("Не удалось подтвердить запись");
      const unknown = unknownFailure(error) || (retrying && !confirmedConflict(error));
      if (!unknown) this.intent = null;
      return {
        error: error instanceof Error ? error.message : "Не удалось подтвердить запись",
        code: error?.code,
        unknown,
      };
    } finally {
      this.pending = false;
    }
  }
}
