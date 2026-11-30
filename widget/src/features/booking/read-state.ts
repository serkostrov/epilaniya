export type WidgetRead = { sequence: number; key: string; signal: AbortSignal };
/** Abort is an optimization; sequence/context checks also reject late responses. */
export class LatestWidgetRead {
  private sequence = 0;
  private key = "";
  private controller?: AbortController;
  start(key: string): WidgetRead {
    this.invalidate();
    this.key = key;
    this.controller = new AbortController();
    return { sequence: this.sequence, key, signal: this.controller.signal };
  }
  isCurrent(read: WidgetRead) {
    return (
      read.sequence === this.sequence &&
      read.key === this.key &&
      !read.signal.aborted
    );
  }
  invalidate() {
    this.controller?.abort();
    this.sequence++;
    this.key = "";
  }
}
export const SLOT_FRESHNESS_MS = 15_000;
export function futureSlots<T extends { startsAt: string }>(
  slots: T[],
  now = Date.now(),
) {
  return slots.filter(
    (slot) =>
      Number.isFinite(Date.parse(slot.startsAt)) &&
      Date.parse(slot.startsAt) > now,
  );
}
export type WidgetIntent = {
  payload: string;
  key: string;
  context: string;
  branchName: string;
  timezone: string;
};
export const widgetIntentContext = (session: {
  api: string;
  widgetId: string;
  parentOrigin: string;
}) => JSON.stringify([session.api, session.widgetId, session.parentOrigin]);
export function prepareWidgetIntent(
  previous: WidgetIntent | null,
  payload: string,
  context: string,
  unknown: boolean,
  details: { branchName: string; timezone: string },
  key = crypto.randomUUID(),
): WidgetIntent {
  if (unknown && previous) {
    if (previous.context !== context)
      throw Error("Повторите заявку из исходного виджета.");
    return previous;
  }
  return previous?.context === context && previous.payload === payload
    ? previous
    : { payload, context, key, ...details };
}
