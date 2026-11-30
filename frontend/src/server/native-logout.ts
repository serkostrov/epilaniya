import "server-only";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { beginLogout, finishLogout } from "@/server/oauth-lineage";
import { clearOAuthStates, readLoginLineage } from "@/server/oauth-state";
import { sessionDatabase } from "@/server/session-registry";
import { currentSessionId, frontendConfig, sameOrigin } from "@/server/session";

export function nativeLogoutPath() {
  const config = frontendConfig();
  const origin = new URL(config.origin);
  const auth = new URL(config.publicAuth);
  const path = auth.pathname.replace(/\/$/, "");
  if (auth.origin === origin.origin && path === "/account")
    return "/account/crm-logout";
  if (
    origin.protocol === "http:" &&
    auth.protocol === "http:" &&
    origin.hostname === "127.0.0.1" &&
    auth.hostname === origin.hostname &&
    path === "/auth"
  )
    return "/auth/logout";
  return null;
}

const NATIVE_COOKIE = "epilaniya-corteza-session";
const noStore = { "Cache-Control": "no-store" };

export async function postLogout(request: Request, route: string) {
  if (!sameOrigin(request))
    return NextResponse.json(
      { error: { code: "FORBIDDEN" } },
      { status: 403, headers: noStore },
    );
  const config = frontendConfig();
  const retry = () =>
    NextResponse.redirect(new URL("/login?error=logout", config.origin), 303);
  try {
    if (nativeLogoutPath() !== route) return retry();
    const lineage = await readLoginLineage();
    const sessionId = await currentSessionId();
    const native = (await cookies()).get(NATIVE_COOKIE)?.value;
    if (
      !lineage ||
      !sessionId ||
      !/^[A-Za-z0-9_-]{43}$/.test(sessionId) ||
      (native && !/^[A-Za-z0-9_=.%-]+$/.test(native))
    )
      return retry();
    const pool = sessionDatabase();
    const state = await beginLogout(pool, lineage, sessionId, native);
    if (state === "stale")
      return NextResponse.redirect(new URL("/calendar", config.origin), 303);
    if (
      state === "pending" &&
      !(await finishLogout(pool, lineage, sessionId, async () => {
        if (!native) return;
        const response = await fetch(new URL("/auth/logout", config.corteza), {
          method: "GET",
          headers: { Cookie: `${NATIVE_COOKIE}=${native}` },
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(10_000),
        });
        const deleted = response.headers
          .getSetCookie()
          .some(
            (value) =>
              value.startsWith(`${NATIVE_COOKIE}=`) &&
              /(?:^|;\s*)Max-Age=0(?:;|$)/i.test(value),
          );
        await response.body?.cancel();
        if (!response.ok || !deleted)
          throw new Error("Corteza logout not confirmed");
      }))
    )
      return retry();
    await clearOAuthStates();
    return NextResponse.redirect(new URL("/login", config.origin), {
      status: 303,
      headers: noStore,
    });
  } catch {
    return retry();
  }
}
