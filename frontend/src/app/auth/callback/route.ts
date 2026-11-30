import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { frontendConfig, saveSession } from "@/server/session";
import { consumeOAuthState, readLoginLineage } from "@/server/oauth-state";

export async function GET(request: Request) {
  const config = frontendConfig(),
    params = new URL(request.url).searchParams;
  const state = params.get("state") ?? "";
  const saved = await consumeOAuthState(state),
    expected = String(saved?.state ?? "");
  const lineage = await readLoginLineage();
  const failure = (phase: string, status?: number) => {
    // Never log request URLs, authorization codes, tokens or provider bodies.
    console.warn("[auth] login failed", {
      phase,
      ...(status ? { status } : {}),
    });
    return NextResponse.redirect(
      new URL(
        `/login?error=${phase === "state" ? "expired" : "authentication"}`,
        config.origin,
      ),
      { headers: { "Cache-Control": "no-store" } },
    );
  };
  if (
    !saved ||
    !lineage ||
    saved.lineage !== lineage ||
    !/^[A-Za-z0-9_-]{43}$/.test(state) ||
    Buffer.byteLength(state) !== Buffer.byteLength(expected) ||
    !timingSafeEqual(Buffer.from(state), Buffer.from(expected))
  )
    return failure("state");
  if (!params.get("code") || params.has("error"))
    return failure("authorization");
  let phase = "token";
  try {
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
          grant_type: "authorization_code",
          code: params.get("code")!,
          redirect_uri: `${config.origin}/auth/callback`,
          code_verifier: String(saved.verifier),
        }),
        signal: AbortSignal.timeout(15000),
      },
    );
    const result = await response.json();
    if (!response.ok || !result.access_token || result.error)
      return failure(phase, response.status);
    phase = "identity";
    const identity = await fetch(new URL("/v1/me", config.domain), {
      headers: { Authorization: `Bearer ${result.access_token}` },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!identity.ok) return failure(phase, identity.status);
    phase = "session";
    await saveSession(
      result.access_token,
      Math.max(1, Number(result.expires_in) || 3600),
      result.refresh_token,
      Number(result.refresh_token_expires_in),
      { lineage, state },
    );
    return NextResponse.redirect(new URL("/calendar", config.origin), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return failure(phase);
  }
}
