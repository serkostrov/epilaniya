import { createHash } from "node:crypto";
import {
  numericId,
  parseBrowserPayload,
  type ErrorEvent,
  type ScopeHints,
} from "../lib/telemetry-contract";
import { boundedBody } from "./transport";

export type VerifiedErrorContext = {
  actorId: string;
  networkId: string | null;
  branchId: string | null;
};
export type ContextResult =
  | { kind: "verified"; context: VerifiedErrorContext }
  | { kind: "denied" | "unavailable" };
type Options = {
  token: string;
  scope?: ScopeHints;
  domain: string;
  fetcher?: typeof fetch;
};
/** Process cache is short-lived and keyed by a one-way token hash plus the exact scope. */
export class ErrorContextResolver {
  private entries = new Map<
    string,
    { until: number; result: Promise<ContextResult> }
  >();
  private newestByScope = new Map<string, string>();
  private newestByToken = new Map<string, string>();
  constructor(
    private ttlMs = 45_000,
    private now = Date.now,
    private maxEntries = 128,
  ) {}
  clear() {
    this.entries.clear();
    this.newestByScope.clear();
    this.newestByToken.clear();
  }
  async resolve({
    token,
    scope = {},
    domain,
    fetcher = fetch,
  }: Options): Promise<ContextResult> {
    if (
      !token ||
      (scope.networkId !== undefined && !numericId(scope.networkId)) ||
      (scope.branchId !== undefined &&
        (!numericId(scope.branchId) || !scope.networkId))
    )
      return { kind: "denied" };
    const scopeKey = JSON.stringify([
      domain,
      scope.networkId ?? null,
      scope.branchId ?? null,
    ]);
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const key = JSON.stringify([tokenHash, scopeKey]);
    const previous = this.newestByScope.get(scopeKey);
    if (previous && previous !== key) this.entries.delete(previous);
    const priorContext = this.newestByToken.get(tokenHash);
    if (priorContext && priorContext !== key) this.entries.delete(priorContext);
    this.newestByScope.set(scopeKey, key);
    this.newestByToken.set(tokenHash, key);
    for (const [oldKey, entry] of this.entries)
      if (entry.until <= this.now()) this.entries.delete(oldKey);
    while (this.entries.size >= this.maxEntries)
      this.entries.delete(this.entries.keys().next().value!);
    while (this.newestByScope.size > this.maxEntries)
      this.newestByScope.delete(this.newestByScope.keys().next().value!);
    while (this.newestByToken.size > this.maxEntries)
      this.newestByToken.delete(this.newestByToken.keys().next().value!);
    const cached = this.entries.get(key);
    if (cached) return cached.result;
    const result = this.load(token, scope, domain, fetcher);
    this.entries.set(key, { until: this.now() + this.ttlMs, result });
    const resolved = await result;
    if (
      resolved.kind !== "verified" &&
      this.entries.get(key)?.result === result
    ) {
      this.entries.delete(key);
      if (this.newestByScope.get(scopeKey) === key)
        this.newestByScope.delete(scopeKey);
      if (this.newestByToken.get(tokenHash) === key)
        this.newestByToken.delete(tokenHash);
    }
    return resolved;
  }
  private async load(
    token: string,
    scope: ScopeHints,
    domain: string,
    fetcher: typeof fetch,
  ): Promise<ContextResult> {
    const read = async (pathname: string) => {
      const response = await fetcher(new URL(pathname, domain), {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok)
        return {
          failed:
            response.status === 401 ||
            response.status === 403 ||
            response.status === 404
              ? ("denied" as const)
              : ("unavailable" as const),
        };
      return { value: await response.json() };
    };
    try {
      const me = await read("/v1/me");
      if (me.failed) return { kind: me.failed };
      const identity = me.value;
      if (
        !numericId(identity?.userId) ||
        !Array.isArray(identity.networks) ||
        !identity.networks.every(numericId)
      )
        return { kind: "denied" };
      const selected =
        scope.networkId ??
        (identity.networks.length === 1 ? identity.networks[0] : undefined);
      if (!selected)
        return {
          kind: "verified",
          context: {
            actorId: identity.userId,
            networkId: null,
            branchId: null,
          },
        };
      if (!identity.networks.includes(selected)) return { kind: "denied" };
      const schema = await read(
        `/v1/schema?${new URLSearchParams({ networkId: selected })}`,
      );
      if (schema.failed) return { kind: schema.failed };
      const actor = schema.value?.actor;
      if (actor?.id !== identity.userId || actor?.networkId !== selected)
        return { kind: "denied" };
      let branchId: string | null = null;
      if (scope.branchId) {
        const branch = await read(
          `/v1/records/branches/${scope.branchId}?${new URLSearchParams({ networkId: selected })}`,
        );
        if (branch.failed) return { kind: branch.failed };
        if (
          branch.value?.recordID !== scope.branchId ||
          branch.value?.network_id !== actor.networkId
        )
          return { kind: "denied" };
        branchId = branch.value.recordID;
      }
      return {
        kind: "verified",
        context: { actorId: actor.id, networkId: actor.networkId, branchId },
      };
    } catch {
      return { kind: "unavailable" };
    }
  }
}
export const errorContextResolver = new ErrorContextResolver();

type IngestDependencies = {
  sameOrigin: (request: Request) => boolean;
  enabled: () => boolean;
  authenticate: () => Promise<
    | { kind: "ready"; token: string }
    | { kind: "missing" }
    | { kind: "unavailable" }
  >;
  domain: () => string;
  resolve: (options: {
    token: string;
    scope: ScopeHints;
    domain: string;
  }) => Promise<ContextResult>;
  write: (event: ErrorEvent, context: VerifiedErrorContext) => Promise<boolean>;
};
/** Same handler is used by the Next route and dependency-injected security checks. */
export function createErrorEventPostHandler(dependencies: IngestDependencies) {
  const rate = new Map<string, { until: number; batches: number }>();
  const reply = (status: number) =>
    new Response(null, { status, headers: { "Cache-Control": "no-store" } });
  function permit(token: string) {
    const now = Date.now(),
      key = createHash("sha256").update(token).digest("hex");
    for (const [old, value] of rate) if (value.until <= now) rate.delete(old);
    const current = rate.get(key);
    if (current) {
      if (current.batches >= 10) return false;
      current.batches++;
    } else {
      while (rate.size >= 128) rate.delete(rate.keys().next().value!);
      rate.set(key, { until: now + 60_000, batches: 1 });
    }
    return true;
  }
  return async (request: Request): Promise<Response> => {
    if (!dependencies.sameOrigin(request)) return reply(403);
    if (!dependencies.enabled()) return reply(503);
    if (
      request.headers
        .get("content-type")
        ?.split(";")[0]
        .trim()
        .toLowerCase() !== "application/json"
    )
      return reply(415);
    const session = await dependencies.authenticate();
    if (session.kind === "missing") return reply(401);
    if (session.kind === "unavailable") return reply(503);
    if (!permit(session.token)) return reply(429);
    let payload;
    try {
      payload = parseBrowserPayload(
        JSON.parse(await boundedBody(request, 8192)),
      );
    } catch (error) {
      return reply(
        error instanceof Error && error.message === "REQUEST_TOO_LARGE"
          ? 413
          : 422,
      );
    }
    if (!payload) return reply(422);
    const resolved = await dependencies.resolve({
      token: session.token,
      scope: payload.scope,
      domain: dependencies.domain(),
    });
    if (resolved.kind !== "verified")
      return reply(resolved.kind === "denied" ? 403 : 503);
    for (const event of payload.events)
      if (!(await dependencies.write(event, resolved.context)))
        return reply(503);
    return Response.json(
      { ok: true, accepted: payload.events.length },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  };
}
