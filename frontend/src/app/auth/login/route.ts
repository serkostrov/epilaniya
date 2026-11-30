import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { frontendConfig } from "@/server/session";
import { ensureLoginLineage, saveOAuthState } from "@/server/oauth-state";

export async function GET(request: Request) {
  const config = frontendConfig();
  // Next may normalize request.url to the server hostname in development.
  const host = request.headers.get("host") ?? new URL(request.url).host;
  if (host !== new URL(config.origin).host)
    return NextResponse.redirect(new URL("/auth/login", config.origin), {
      headers: { "Cache-Control": "no-store" },
    });
  if (!config.clientId || !config.clientSecret || !config.secret)
    return NextResponse.redirect(
      new URL("/login?error=configuration", config.origin),
    );
  const lineage = await ensureLoginLineage();
  if (!lineage)
    return NextResponse.redirect(new URL("/auth/login", config.origin), {
      headers: { "Cache-Control": "no-store" },
    });
  const state = randomBytes(32).toString("base64url"),
    verifier = randomBytes(48).toString("base64url");
  try {
    if (!(await saveOAuthState(state, verifier, lineage)))
      return NextResponse.redirect(
        new URL("/login?error=logout", config.origin),
        {
          headers: { "Cache-Control": "no-store" },
        },
      );
  } catch {
    return NextResponse.redirect(
      new URL("/login?error=authentication", config.origin),
      {
        headers: { "Cache-Control": "no-store" },
      },
    );
  }
  const url = new URL("oauth2/authorize", `${config.publicAuth}/`);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: `${config.origin}/auth/callback`,
    response_type: "code",
    scope: "profile api",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  return NextResponse.redirect(url, {
    headers: { "Cache-Control": "no-store" },
  });
}
