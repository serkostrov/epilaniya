import {
  numericId,
  sanitizeEvent,
  type BrowserEventKind,
  type ErrorEvent,
  type ScopeHints,
} from "./telemetry-contract";

type BrowserInput = {
  kind: BrowserEventKind;
  path?: unknown;
  method?: unknown;
  phase?: unknown;
  errorName?: unknown;
  code?: unknown;
  status?: unknown;
};
type ReporterScope = ScopeHints & { actorId: string };
type ReporterOptions = {
  fetcher?: typeof fetch;
  pathname?: () => string;
  schedule?: (callback: () => void) => unknown;
};
/** In-memory only. Scope replacement drops queued events and aborts the old reporter request. */
export class BrowserErrorReporter {
  private scope: ReporterScope | null = null;
  private generation = 0;
  private queue: ErrorEvent[] = [];
  private dedupe = new Map<string, number>();
  private scheduled = false;
  private inflight: AbortController | null = null;
  constructor(private options: ReporterOptions = {}) {}
  setScope(scope: ReporterScope | null) {
    const next =
      scope &&
      numericId(scope.actorId) &&
      numericId(scope.networkId) &&
      (!scope.branchId || numericId(scope.branchId))
        ? scope
        : null;
    if (JSON.stringify(this.scope) === JSON.stringify(next)) return;
    this.generation++;
    this.queue = [];
    this.dedupe.clear();
    this.inflight?.abort();
    this.inflight = null;
    this.scope = next;
  }
  clearScope(scope: ReporterScope) {
    if (JSON.stringify(this.scope) === JSON.stringify(scope))
      this.setScope(null);
  }
  captureGeneration() {
    return this.generation;
  }
  report(input: BrowserInput, generation = this.generation) {
    // A response from a previous workspace must not inherit the current actor or branch.
    if (generation !== this.generation) return;
    try {
      const event = sanitizeEvent({
        ...input,
        path: input.path ?? this.options.pathname?.() ?? "/:other",
      });
      const now = Date.now(),
        key = JSON.stringify([this.scope, event]);
      if ((this.dedupe.get(key) ?? 0) > now - 5000) return;
      this.dedupe.set(key, now);
      for (const [oldKey, at] of this.dedupe)
        if (at < now - 5000) this.dedupe.delete(oldKey);
      while (this.dedupe.size > 100)
        this.dedupe.delete(this.dedupe.keys().next().value!);
      if (this.queue.length >= 20) return;
      this.queue.push(event);
      if (!this.scheduled) {
        this.scheduled = true;
        (this.options.schedule ?? ((callback) => setTimeout(callback, 200)))(
          () => {
            this.scheduled = false;
            void this.flush();
          },
        );
      }
    } catch {
      /* Technical logging never alters the caller's error or action result. */
    }
  }
  async flush() {
    if (this.inflight || this.queue.length === 0) return;
    const generation = this.generation;
    const events = this.queue.splice(0, 20),
      controller = new AbortController();
    this.inflight = controller;
    const scope = this.scope
      ? {
          networkId: this.scope.networkId,
          ...(this.scope.branchId ? { branchId: this.scope.branchId } : {}),
        }
      : {};
    try {
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(5000),
      ]);
      const response = await (this.options.fetcher ?? fetch)(
        "/api/error-events",
        {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ version: 1, scope, events }),
          signal,
        },
      );
      if (
        generation !== this.generation ||
        signal.aborted ||
        !response.ok ||
        response.status !== 200
      )
        return;
      // Consume the durable-write acknowledgement before completing this request.
      const acknowledgement: unknown = await response.json();
      if (
        generation !== this.generation ||
        signal.aborted ||
        !acknowledgement ||
        typeof acknowledgement !== "object" ||
        Array.isArray(acknowledgement) ||
        Object.keys(acknowledgement).length !== 2 ||
        !("ok" in acknowledgement) ||
        !("accepted" in acknowledgement) ||
        acknowledgement.ok !== true ||
        acknowledgement.accepted !== events.length
      )
        return;
    } catch {
      /* Do not retry, emit console errors, or report reporter failures recursively. */
    } finally {
      if (this.inflight === controller) this.inflight = null;
      if (generation === this.generation && this.queue.length)
        void this.flush();
    }
  }
}
const reporter = new BrowserErrorReporter({
  pathname: () =>
    typeof window === "undefined" ? "/:other" : window.location.pathname,
});
export const setBrowserErrorScope = (scope: ReporterScope | null) =>
  reporter.setScope(scope);
export const clearBrowserErrorScope = (scope: ReporterScope) =>
  reporter.clearScope(scope);
export const captureBrowserErrorGeneration = () => reporter.captureGeneration();
export function reportBrowserErrorEvent(
  input: BrowserInput,
  generation?: number,
) {
  if (typeof window !== "undefined") reporter.report(input, generation);
}
let installed = false;
export function installBrowserErrorReporter() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("error", (event) => {
    reportBrowserErrorEvent({
      kind: "browser-uncaught",
      errorName:
        event.error instanceof Error ? event.error.name : "UnknownError",
      phase: "runtime",
    });
  });
  window.addEventListener("unhandledrejection", (event) => {
    reportBrowserErrorEvent({
      kind: "browser-rejection",
      errorName:
        event.reason instanceof Error ? event.reason.name : "UnknownError",
      phase: "runtime",
    });
  });
}
