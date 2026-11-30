import { errorContextResolver } from "./error-event-context";
import { errorEventsEnabled, writeErrorEvent } from "./error-events";
import {
  scopeHintsFromUrl,
  sanitizeEvent,
  type ErrorEvent,
  type ScopeHints,
  type ServerEventKind,
} from "../lib/telemetry-contract";

type ServerInput = {
  request: Request;
  token?: string;
  kind: Exclude<ServerEventKind, "next-request-error">;
  status?: number;
  error?: unknown;
  scopeHints?: ScopeHints;
  code?: ErrorEvent["code"];
};
const domain = () => process.env.DOMAIN_BASE_URL ?? "http://127.0.0.1:18083";
function nameOf(error: unknown) {
  return error instanceof Error ? error.name : "UnknownError";
}
export async function recordServerErrorEvent(
  input: ServerInput,
): Promise<void> {
  if (!errorEventsEnabled()) return;
  try {
    const resolved = input.token
      ? await errorContextResolver.resolve({
          token: input.token,
          scope: input.scopeHints ?? scopeHintsFromUrl(input.request.url),
          domain: domain(),
        })
      : null;
    await writeErrorEvent({
      source: "transport",
      context: resolved?.kind === "verified" ? resolved.context : null,
      scopeResolution: resolved?.kind ?? "unscoped",
      event: sanitizeEvent({
        kind: input.kind,
        path: input.request.url,
        method: input.request.method,
        phase: "request",
        status: input.status,
        errorName: input.error === undefined ? undefined : nameOf(input.error),
        code:
          input.code ??
          (input.kind === "auth-unavailable"
            ? "AUTH_TEMPORARILY_UNAVAILABLE"
            : input.kind === "request-too-large"
              ? "REQUEST_TOO_LARGE"
              : input.kind === "upstream-unavailable"
                ? "UPSTREAM_UNAVAILABLE"
                : "DOMAIN_REJECTED"),
      }),
    });
  } catch {
    /* Operational logging cannot replace a business response. */
  }
}
type NextRequest = {
  path: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
};
type NextContext = { routeType: "render" | "route" | "action" | "proxy" };
/** Next errors are recorded without deriving an identity from request cookies. */
export async function recordNextRequestError(
  error: unknown,
  request: NextRequest,
  context: NextContext,
): Promise<void> {
  if (!errorEventsEnabled()) return;
  try {
    await writeErrorEvent({
      source: "next",
      context: null,
      scopeResolution: "unscoped",
      event: sanitizeEvent({
        kind: "next-request-error",
        path: request.path,
        method: request.method,
        phase: context.routeType,
        errorName: nameOf(error),
        status: 500,
      }),
    });
  } catch {
    /* Raw Next error data is never copied to our log. */
  }
}
