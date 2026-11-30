import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { seal, unseal } from "./crypto";
import {
  COOKIE as REGISTRY_COOKIE,
  AUDIENCE,
  createSession,
  withSession,
  sessionDatabase,
} from "./session-registry";
import { finishAttempt } from "./oauth-lineage";

export const SESSION_COOKIE = "epilaniya-session";
export const SESSION_GENERATION_COOKIE = "epilaniya-session-generation";
export const STATE_COOKIE = "epilaniya-oauth-state";
export const SESSION_MAX_AGE = 30 * 24 * 3600;
const REFRESH_MARGIN_MS = 60_000;
type Refreshed = {
  token: string;
  refresh: string;
  accessExpiresAt: number;
  refreshUntil?: number;
};
export function frontendConfig() {
  const corteza = process.env.CORTEZA_BASE_URL ?? "http://127.0.0.1:18082";
  return {
    origin: process.env.FRONTEND_ORIGIN ?? "http://127.0.0.1:18084",
    corteza,
    publicAuth: process.env.CORTEZA_PUBLIC_AUTH_URL ?? `${corteza}/auth`,
    domain: process.env.DOMAIN_BASE_URL ?? "http://127.0.0.1:18083",
    clientId: process.env.CORTEZA_CLIENT_ID ?? "",
    clientSecret: process.env.CORTEZA_CLIENT_SECRET ?? "",
    secret: process.env.FRONTEND_SESSION_SECRET ?? "",
  };
}
export function cookieOptions(maxAge: number) {
  return {
    httpOnly: true,
    secure: frontendConfig().origin.startsWith("https:"),
    sameSite: "lax" as const,
    path: "/",
    maxAge,
  };
}
export async function saveEncryptedCookie(
  name: string,
  payload: Record<string, unknown>,
  maxAge: number,
) {
  const value = await seal(payload, frontendConfig().secret, name, maxAge);
  (await cookies()).set(name, value, cookieOptions(maxAge));
}
export async function readEncryptedCookie(name: string) {
  const value = (await cookies()).get(name)?.value;
  if (!value) return null;
  try {
    return await unseal(value, frontendConfig().secret, name);
  } catch {
    return null;
  }
}
export const LINEAGE_COOKIE = "epilaniya-login-lineage";

function sessionCookiePrefix(lineage: string) {
  const owner = createHash("sha256").update(lineage).digest("hex").slice(0, 16);
  return `${REGISTRY_COOKIE}-${owner}-`;
}

export async function currentSessionId() {
  const jar = await cookies();
  const lineage = jar.get(LINEAGE_COOKIE)?.value;
  if (lineage && /^[A-Za-z0-9_-]{43}$/.test(lineage)) {
    const prefix = sessionCookiePrefix(lineage);
    const candidates = jar
      .getAll()
      .filter(
        ({ name }) =>
          name.startsWith(prefix) &&
          /^(0|[1-9][0-9]{0,15})$/.test(name.slice(prefix.length)),
      );
    const latest = candidates.reduce<(typeof candidates)[number] | undefined>(
      (best, cookie) =>
        !best ||
        Number(cookie.name.slice(prefix.length)) >
          Number(best.name.slice(prefix.length))
          ? cookie
          : best,
      undefined,
    );
    if (latest) return latest.value;
  }
  return jar.get(REGISTRY_COOKIE)?.value;
}
export async function sessionToken() {
  try {
    return await withSession(await currentSessionId(), async (session) => ({
      value: typeof session.token === "string" ? session.token : null,
    }));
  } catch {
    return null;
  }
}
export async function saveSession(
  token: string,
  expiresIn: number,
  refresh: string | undefined,
  refreshExpiresIn?: number,
  attempt?: { lineage: string; state: string },
) {
  const accessSeconds = Number(expiresIn);
  if (!token || !Number.isFinite(accessSeconds) || accessSeconds <= 0)
    throw new Error("Invalid OAuth token lifetime");
  const maxAge = refresh
    ? Math.min(
        SESSION_MAX_AGE,
        Number.isFinite(refreshExpiresIn) && Number(refreshExpiresIn) > 0
          ? Math.floor(Number(refreshExpiresIn))
          : SESSION_MAX_AGE,
      )
    : Math.min(8 * 3600, Math.floor(accessSeconds));
  const now = Date.now();
  const payload = {
    token,
    ...(refresh
      ? {
          refresh,
          accessExpiresAt: now + accessSeconds * 1000,
          sessionUntil: now + maxAge * 1000,
        }
      : {}),
  };
  const jar = await cookies();
  if (!attempt) {
    jar.set(
      REGISTRY_COOKIE,
      await createSession(payload, maxAge),
      cookieOptions(maxAge),
    );
    return;
  }
  const id = randomBytes(32).toString("base64url");
  const encrypted = await seal(
    payload,
    frontendConfig().secret,
    AUDIENCE,
    maxAge,
  );
  const generation = await finishAttempt(
    sessionDatabase(),
    attempt.lineage,
    attempt.state,
    id,
    encrypted,
    maxAge,
  );
  if (generation === null) throw new Error("OAuth attempt cancelled");
  const prefix = sessionCookiePrefix(attempt.lineage);
  const name = prefix + generation;
  for (const cookie of jar.getAll()) {
    if (
      cookie.name.startsWith(prefix) &&
      Number(cookie.name.slice(prefix.length)) < Number(generation)
    )
      jar.delete(cookie.name);
  }
  jar.set(name, id, cookieOptions(maxAge));
}
async function refreshAccess(refresh: string): Promise<Refreshed> {
  const config = frontendConfig();
  return (async () => {
    const response = await fetch(
      new URL("/auth/oauth2/token", config.corteza),
      {
        method: "POST",
        cache: "no-store",
        redirect: "error",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refresh,
        }),
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!response.ok) {
      const error = new Error("OAuth refresh failed");
      Object.assign(error, { status: response.status });
      throw error;
    }
    const result = await response.json();
    const seconds = Number(result.expires_in);
    if (
      typeof result.access_token !== "string" ||
      !result.access_token ||
      !Number.isFinite(seconds) ||
      seconds <= 0
    )
      throw new Error("OAuth refresh response is incomplete");
    const now = Date.now();
    const refreshSeconds = Number(result.refresh_token_expires_in);
    return {
      token: result.access_token,
      refresh:
        typeof result.refresh_token === "string" && result.refresh_token
          ? result.refresh_token
          : refresh,
      accessExpiresAt: now + seconds * 1000,
      ...(Number.isFinite(refreshSeconds) && refreshSeconds > 0
        ? { refreshUntil: now + Math.floor(refreshSeconds) * 1000 }
        : {}),
    };
  })();
}
export async function activeSessionToken(): Promise<
  | { kind: "ready"; token: string }
  | { kind: "missing" }
  | { kind: "unavailable" }
> {
  try {
    const result = await withSession<
      { kind: "ready"; token: string } | { kind: "missing" }
    >(await currentSessionId(), async (session) => {
      if (typeof session.token !== "string" || !session.token)
        return { value: { kind: "missing" as const } };
      if (typeof session.refresh !== "string")
        return { value: { kind: "ready" as const, token: session.token } };
      const until = Number(session.sessionUntil);
      if (!Number.isFinite(until) || until <= Date.now())
        return { value: { kind: "missing" as const } };
      if (Number(session.accessExpiresAt) > Date.now() + REFRESH_MARGIN_MS)
        return { value: { kind: "ready" as const, token: session.token } };
      const next = await refreshAccess(session.refresh);
      const sessionUntil = Math.min(until, next.refreshUntil ?? until);
      const maxAge = Math.floor((sessionUntil - Date.now()) / 1000);
      if (maxAge <= 0) return { value: { kind: "missing" as const } };
      return {
        value: { kind: "ready" as const, token: next.token },
        payload: { ...next, sessionUntil },
        maxAge,
      };
    });
    return result ?? { kind: "missing" };
  } catch (error) {
    const status = (error as { status?: number }).status;
    return status === 400 || status === 401
      ? { kind: "missing" }
      : { kind: "unavailable" };
  }
}
export function sameOrigin(request: Request) {
  return (
    request.headers.get("origin") === frontendConfig().origin &&
    request.headers.get("sec-fetch-site") !== "cross-site"
  );
}
