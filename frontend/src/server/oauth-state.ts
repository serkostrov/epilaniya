import "server-only";
import { cookies } from "next/headers";
import { randomBytes } from "node:crypto";
import { beginAttempt } from "./oauth-lineage";
import { sessionDatabase } from "./session-registry";
import {
  readEncryptedCookie,
  saveEncryptedCookie,
  STATE_COOKIE,
  LINEAGE_COOKIE,
  cookieOptions,
} from "./session";

const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MAX_PENDING = 8;
export async function readLoginLineage() {
  const value = (await cookies()).get(LINEAGE_COOKIE)?.value;
  return value && STATE_PATTERN.test(value) ? value : null;
}
export async function ensureLoginLineage() {
  const jar = await cookies();
  const value = jar.get(LINEAGE_COOKIE)?.value;
  if (value && STATE_PATTERN.test(value)) return value;
  const lineage = randomBytes(32).toString("base64url");
  jar.set(LINEAGE_COOKIE, lineage, cookieOptions(31 * 86400));
  return null;
}

export function oauthStateCookie(state: string) {
  return STATE_PATTERN.test(state) ? `${STATE_COOKIE}-${state}` : null;
}

function isStateCookie(name: string) {
  return (
    name === STATE_COOKIE ||
    (name.startsWith(`${STATE_COOKIE}-`) &&
      STATE_PATTERN.test(name.slice(STATE_COOKIE.length + 1)))
  );
}

export async function saveOAuthState(
  state: string,
  verifier: string,
  lineage?: string,
) {
  const name = oauthStateCookie(state);
  if (!name) throw new Error("Invalid OAuth state");
  const jar = await cookies();
  const pending = [];
  for (const cookie of jar.getAll().filter((c) => isStateCookie(c.name))) {
    const saved = await readEncryptedCookie(cookie.name);
    if (!saved) jar.delete(cookie.name);
    else pending.push({ name: cookie.name, issuedAt: Number(saved.iat) || 0 });
  }
  pending.sort((a, b) => a.issuedAt - b.issuedAt);
  while (pending.length >= MAX_PENDING) jar.delete(pending.shift()!.name);
  if (lineage && !(await beginAttempt(sessionDatabase(), lineage, state)))
    return false;
  await saveEncryptedCookie(
    name,
    { state, verifier, ...(lineage ? { lineage } : {}) },
    600,
  );
  return true;
}

export async function consumeOAuthState(state: string) {
  const name = oauthStateCookie(state);
  if (!name) return null;
  const jar = await cookies();
  const saved = await readEncryptedCookie(name);
  jar.delete(name);
  if (saved) return saved;
  // Finish forms opened before per-attempt cookies were deployed.
  const legacy = await readEncryptedCookie(STATE_COOKIE);
  if (legacy?.state !== state) return null;
  jar.delete(STATE_COOKIE);
  return legacy;
}

export async function clearOAuthStates() {
  const jar = await cookies();
  for (const cookie of jar.getAll().filter((c) => isStateCookie(c.name))) {
    jar.delete(cookie.name);
  }
}
