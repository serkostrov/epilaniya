/** Technical events deliberately contain no messages, stacks, headers or bodies. */
export const browserEventKinds = [
  "browser-uncaught",
  "browser-rejection",
  "browser-render",
  "api-network",
  "api-invalid-response",
  "api-rejected",
] as const;
export const serverEventKinds = [
  "next-request-error",
  "upstream-unavailable",
  "request-too-large",
  "upstream-http-rejected",
  "auth-unavailable",
] as const;
export type BrowserEventKind = (typeof browserEventKinds)[number];
export type ServerEventKind = (typeof serverEventKinds)[number];
export type EventKind = BrowserEventKind | ServerEventKind;
const methods = [
  "GET",
  "HEAD",
  "POST",
  "PATCH",
  "PUT",
  "DELETE",
  "OPTIONS",
  "OTHER",
] as const;
const phases = [
  "runtime",
  "request",
  "navigation",
  "reload",
  "teardown",
  "render",
  "route",
  "action",
  "proxy",
] as const;
const names = [
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "AbortError",
  "TimeoutError",
  "ApiError",
  "UnknownError",
] as const;
const codes = [
  "NETWORK_ERROR",
  "INVALID_RESPONSE",
  "SERVER_ERROR",
  "DOMAIN_REJECTED",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "VALIDATION_ERROR",
  "INVALID_REQUEST",
  "REQUEST_TOO_LARGE",
  "UPSTREAM_UNAVAILABLE",
  "AUTH_TEMPORARILY_UNAVAILABLE",
  "AUTH_UNAVAILABLE",
  "ABORTED",
  "TIMEOUT",
  "REVISION_CONFLICT",
  "REVISION_REQUIRED",
  "CONCURRENT_UPDATE",
  "IDEMPOTENCY_CONFLICT",
  "ROLE_FORBIDDEN",
  "ACTOR_DISABLED",
  "NETWORK_FORBIDDEN",
  "BRANCH_FORBIDDEN",
  "BRANCH_INACTIVE",
  "EMPLOYEE_FORBIDDEN",
  "EMPLOYEE_BRANCH_FORBIDDEN",
  "EMPLOYEE_SERVICE_FORBIDDEN",
  "EMPLOYEE_INACTIVE",
  "CLIENT_INACTIVE",
  "SERVICE_INACTIVE",
  "SERVICE_NOT_OFFERED",
  "OUTSIDE_WORK_HOURS",
  "OUTSIDE_BRANCH_HOURS",
  "WORK_BREAK",
  "SLOT_CONFLICT",
  "SLOT_STEP",
  "BOOKING_HORIZON",
  "CHANGE_CUTOFF",
  "RESOURCE_REQUIRED",
  "RESOURCE_BRANCH_FORBIDDEN",
  "RESOURCE_TYPE_MISMATCH",
  "VISIT_HAS_FINANCIAL_FACTS",
  "VISIT_SETTLEMENT_CHANGED",
  "VISIT_TERMINAL",
  "VISIT_DETAILS_REQUIRED",
  "VISIT_ITEM_MISMATCH",
  "VISIT_SALE_MISMATCH",
  "VISIT_UNCHANGED",
  "VISIT_LEAD_IMMUTABLE",
  "VISIT_LEAD_MISMATCH",
  "INVALID_DURATION",
  "INVALID_VISIT_TIME",
  "INVALID_VISIT_PATCH",
  "DURATION_END_MISMATCH",
  "DURATION_RULE_REQUIRED",
  "ITEMS_REQUIRED",
  "NEW_CLIENT_ONLY",
  "PRODUCT_UNAVAILABLE",
  "PRODUCT_EXPIRED",
  "PRODUCT_EXHAUSTED",
  "PRODUCT_BRANCH_FORBIDDEN",
  "PRODUCT_SERVICE_MISMATCH",
] as const;
export type ErrorEvent = {
  kind: EventKind;
  path: string;
  method: (typeof methods)[number];
  phase: (typeof phases)[number];
  errorName?: (typeof names)[number];
  code?: (typeof codes)[number];
  status?: number;
  workflow?: string;
};
export type ScopeHints = { networkId?: string; branchId?: string };
export type BrowserPayload = {
  version: 1;
  scope: ScopeHints;
  events: ErrorEvent[];
};
export const numericId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,18}$/.test(value);
/** URL values are hints only; the native API must verify every resulting scope. */
export function scopeHintsFromUrl(input: unknown): ScopeHints {
  if (typeof input !== "string" || input.length > 4096) return {};
  try {
    const query = new URL(input, "https://local.invalid").searchParams;
    const networkId = query.get("networkId"),
      branchId = query.get("branchId") ?? query.get("filter.branch_id");
    return numericId(networkId)
      ? { networkId, ...(numericId(branchId) ? { branchId } : {}) }
      : {};
  } catch {
    return {};
  }
}
/** Extract exactly two fields from a body already bounded by the transport. Never retain the parsed body. */
export function transportScopeHints(url: unknown, body?: string): ScopeHints {
  const fallback = scopeHintsFromUrl(url);
  if (!body || body.length > 1048576) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return fallback;
  }
  if (!object(parsed)) return fallback;
  const source = Object.hasOwn(parsed, "request") ? parsed.request : parsed;
  if (!object(source)) return fallback;
  const suppliedNetwork = Object.hasOwn(source, "networkId");
  const suppliedBranch = Object.hasOwn(source, "branchId");
  // Invalid explicit values cannot fall back to another scope. A fixed invalid marker is denied by the resolver.
  const networkId = suppliedNetwork
    ? numericId(source.networkId)
      ? source.networkId
      : "0"
    : fallback.networkId;
  const branchId = suppliedBranch
    ? numericId(source.branchId)
      ? source.branchId
      : "0"
    : !suppliedNetwork || networkId === fallback.networkId
      ? fallback.branchId
      : undefined;
  return {
    ...(networkId !== undefined ? { networkId } : {}),
    ...(branchId !== undefined ? { branchId } : {}),
  };
}
/** Only the fixed error.code vocabulary is kept; all response fields and arbitrary strings are discarded. */
export function upstreamErrorCode(body: string): ErrorEvent["code"] {
  if (body.length > 1048576) return "DOMAIN_REJECTED";
  try {
    const result: unknown = JSON.parse(body);
    return object(result) && object(result.error)
      ? safeErrorCode(result.error.code)
      : "DOMAIN_REJECTED";
  } catch {
    return "DOMAIN_REJECTED";
  }
}
const pagePaths = new Set([
  "/",
  "/login",
  "/calendar",
  "/clients",
  "/employees",
  "/channels",
  "/overview",
  "/leads",
  "/staff",
  "/communications",
  "/duplicates",
  "/instructions",
  "/settings",
  "/settings/access",
  "/settings/leads",
  "/settings/actions",
  "/debts",
  "/sales",
  "/finance",
  "/hints",
  "/services",
  "/packages",
  "/certificates",
  "/stock",
  "/auth/callback",
  "/auth/logout",
  "/api/error-events",
  "/api/wazzup/iframe",
]);
const patterns = new Set([
  "/:other",
  "/:section",
  "/:external",
  "/clients/:id",
  "/settings/:handle",
  "/_next/static/:asset",
  "/_next/:resource",
  "/api/domain/v1/records/:module",
  "/api/domain/v1/records/:module/:id",
  "/api/domain/v1/leads/:id/timeline",
  "/api/domain/v1/visits/:id/history",
  "/api/domain/v1/employees/:id/services",
  "/api/domain/v1/visits/:id/payment-context",
  "/api/domain/v1/clients/:id/finance-context",
  "/api/domain/v1/report-runs/:id/issues",
  "/api/domain/v1/access",
  "/api/domain/v1/access/changes/:id",
]);
const domainNames = new Set([
  "me",
  "schema",
  "my-schedule",
  "my-schedule-context",
  "communication-options",
  "lead-pipeline",
  "lead-message-rules",
  "certificates/refund-funding",
  "certificates/resolve",
  "certificates/prepare",
  "certificates/recover-preparation",
  "finance/summary",
  "finance/cash",
  "finance/debtors",
]);

/** All dynamic values and all query/hash values are discarded, including unknown paths. */
export function normalizeEventPath(input: unknown): string {
  if (typeof input !== "string" || input.length > 4096) return "/:other";
  let pathname: string;
  try {
    pathname = new URL(input, "https://local.invalid").pathname;
  } catch {
    return "/:other";
  }
  if (pagePaths.has(pathname) || patterns.has(pathname)) return pathname;
  if (/^\/_next\/static\//.test(pathname)) return "/_next/static/:asset";
  if (/^\/_next\//.test(pathname)) return "/_next/:resource";
  if (/^\/clients\/[^/]+\/?$/.test(pathname)) return "/clients/:id";
  if (/^\/settings\/[^/]+\/?$/.test(pathname)) return "/settings/:handle";
  const prefix = "/api/domain/v1/";
  if (pathname.startsWith(prefix)) {
    const suffix = pathname.slice(prefix.length);
    if (domainNames.has(suffix)) return prefix + suffix;
    if (/^actions\/WF-(0[1-9]|[12][0-9]|3[0-5])$/.test(suffix)) return pathname;
    if (/^records\/[^/]+\/?$/.test(suffix)) return prefix + "records/:module";
    if (/^records\/[^/]+\/[^/]+\/?$/.test(suffix))
      return prefix + "records/:module/:id";
    for (const [expression, pattern] of [
      [/^leads\/[^/]+\/timeline$/, "leads/:id/timeline"],
      [/^visits\/[^/]+\/history$/, "visits/:id/history"],
      [/^employees\/[^/]+\/services$/, "employees/:id/services"],
      [/^visits\/[^/]+\/payment-context$/, "visits/:id/payment-context"],
      [/^clients\/[^/]+\/finance-context$/, "clients/:id/finance-context"],
      [/^report-runs\/[^/]+\/issues$/, "report-runs/:id/issues"],
      [/^access\/changes\/[^/]+$/, "access/changes/:id"],
    ] as const)
      if (expression.test(suffix)) return prefix + pattern;
  }
  return "/:other";
}
export function safeErrorName(value: unknown): ErrorEvent["errorName"] {
  return names.includes(value as never)
    ? (value as ErrorEvent["errorName"])
    : "UnknownError";
}
export function safeErrorCode(value: unknown): ErrorEvent["code"] {
  return codes.includes(value as never)
    ? (value as ErrorEvent["code"])
    : "DOMAIN_REJECTED";
}
export function safeMethod(value: unknown): ErrorEvent["method"] {
  const method = typeof value === "string" ? value.toUpperCase() : "GET";
  return methods.includes(method as never)
    ? (method as ErrorEvent["method"])
    : "OTHER";
}
export function safePhase(value: unknown): ErrorEvent["phase"] {
  return phases.includes(value as never)
    ? (value as ErrorEvent["phase"])
    : "runtime";
}
export function safeStatus(value: unknown) {
  return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 599
    ? Number(value)
    : undefined;
}
export function sanitizeEvent(input: {
  kind: EventKind;
  path?: unknown;
  method?: unknown;
  phase?: unknown;
  errorName?: unknown;
  code?: unknown;
  status?: unknown;
}): ErrorEvent {
  const path = normalizeEventPath(input.path);
  const workflow = path.match(/\/actions\/(WF-\d{2})$/)?.[1];
  return {
    kind: input.kind,
    path,
    method: safeMethod(input.method),
    phase: safePhase(input.phase),
    ...(input.errorName === undefined
      ? {}
      : { errorName: safeErrorName(input.errorName) }),
    ...(input.code === undefined ? {} : { code: safeErrorCode(input.code) }),
    ...(safeStatus(input.status) === undefined
      ? {}
      : { status: safeStatus(input.status) }),
    ...(workflow ? { workflow } : {}),
  };
}
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** Reject unknown fields instead of silently accepting actor IDs or private extras. */
export function parseBrowserPayload(value: unknown): BrowserPayload | null {
  if (
    !object(value) ||
    Object.keys(value).some(
      (key) => !["version", "scope", "events"].includes(key),
    ) ||
    value.version !== 1
  )
    return null;
  if (
    !object(value.scope) ||
    Object.keys(value.scope).some(
      (key) => !["networkId", "branchId"].includes(key),
    )
  )
    return null;
  const scope: ScopeHints = {};
  for (const key of ["networkId", "branchId"] as const) {
    if (value.scope[key] !== undefined) {
      if (!numericId(value.scope[key])) return null;
      scope[key] = value.scope[key];
    }
  }
  if (scope.branchId && !scope.networkId) return null;
  if (
    !Array.isArray(value.events) ||
    value.events.length < 1 ||
    value.events.length > 20
  )
    return null;
  const events: ErrorEvent[] = [];
  for (const item of value.events) {
    if (
      !object(item) ||
      Object.keys(item).some(
        (key) =>
          ![
            "kind",
            "path",
            "method",
            "phase",
            "errorName",
            "code",
            "status",
            "workflow",
          ].includes(key),
      )
    )
      return null;
    if (
      !browserEventKinds.includes(item.kind as never) ||
      typeof item.path !== "string" ||
      normalizeEventPath(item.path) !== item.path ||
      !methods.includes(item.method as never) ||
      !phases.includes(item.phase as never)
    )
      return null;
    if (
      item.errorName !== undefined &&
      !names.includes(item.errorName as never)
    )
      return null;
    if (item.code !== undefined && !codes.includes(item.code as never))
      return null;
    if (item.status !== undefined && safeStatus(item.status) === undefined)
      return null;
    const event = sanitizeEvent(item as Parameters<typeof sanitizeEvent>[0]);
    if (item.workflow !== undefined && item.workflow !== event.workflow)
      return null;
    events.push(event);
  }
  return { version: 1, scope, events };
}
