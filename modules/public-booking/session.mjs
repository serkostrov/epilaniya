import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../domain/config.mjs";
import { requireThat } from "../domain/errors.mjs";
function secret() {
  let s = process.env.PUBLIC_BOOKING_SESSION_SECRET;
  try {
    s ??= fs
      .readFileSync(path.join(ROOT, ".runtime/widget-session-secret"), "utf8")
      .trim();
  } catch {}
  requireThat(
    s?.length >= 32,
    "WIDGET_CONFIGURATION",
    "Виджет не настроен",
    503,
  );
  return s;
}
const sign = (body, key) =>
  createHmac("sha256", key).update(body).digest("base64url");
export function issueSession(config, origin, key = secret()) {
  const body = Buffer.from(
    JSON.stringify({
      widgetId: config.id,
      version: config.version,
      origin,
      expires: Date.now() + 1800000,
      nonce: randomUUID(),
    }),
  ).toString("base64url");
  return `${body}.${sign(body, key)}`;
}
export function verifySession(token, config, origin, key = secret()) {
  requireThat(
    typeof token === "string" && token.length < 2000,
    "EMBED_SESSION_REQUIRED",
    "Откройте форму записи заново",
    401,
  );
  const [body, signature, ...extra] = token.split(".");
  const expected = sign(body ?? "", key);
  requireThat(
    !extra.length &&
      signature?.length === expected.length &&
      timingSafeEqual(Buffer.from(signature), Buffer.from(expected)),
    "EMBED_SESSION_REQUIRED",
    "Откройте форму записи заново",
    401,
  );
  let session;
  try {
    session = JSON.parse(Buffer.from(body, "base64url").toString());
  } catch {}
  requireThat(
    session?.expires > Date.now() &&
      session.widgetId === config.id &&
      session.version === config.version &&
      config.origins.includes(session.origin) &&
      origin === config.frameOrigin,
    "EMBED_SESSION_EXPIRED",
    "Откройте форму записи заново",
    401,
  );
  return session;
}
