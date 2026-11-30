import { recordServerErrorEvent } from "@/server/next-error-events";
import { NextResponse } from "next/server";
import {
  activeSessionToken,
  frontendConfig,
  sameOrigin,
} from "@/server/session";
import { allowedRoute, boundedBody, isCallRecordingPath } from "@/server/transport";
import {
  transportScopeHints,
  upstreamErrorCode,
} from "@/lib/telemetry-contract";
import type { ScopeHints } from "@/lib/telemetry-contract";

const error = (status: number, code: string, message: string) =>
  NextResponse.json(
    { ok: false, error: { code, message } },
    { status, headers: { "Cache-Control": "no-store" } },
  );
async function handle(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  const { path } = await context.params;
  if (!allowedRoute(path, request.method))
    return error(404, "NOT_FOUND", "Маршрут не найден");
  if (request.method !== "GET" && !sameOrigin(request))
    return error(403, "FORBIDDEN", "Запрос с другого сайта запрещён");
  const session = await activeSessionToken();
  if (session.kind === "missing")
    return error(401, "UNAUTHENTICATED", "Войдите в рабочее пространство");
  if (session.kind === "unavailable") {
    await recordServerErrorEvent({
      request,
      kind: "auth-unavailable",
      status: 503,
      code: "AUTH_TEMPORARILY_UNAVAILABLE",
    });
    return error(
      503,
      "AUTH_TEMPORARILY_UNAVAILABLE",
      "Проверка сессии временно недоступна. Повторите запрос.",
    );
  }
  const recording = isCallRecordingPath(path.join("/"));
  const range = recording ? request.headers.get("Range") : null;
  const target = new URL(`/${path.join("/")}`, frontendConfig().domain);
  target.search = new URL(request.url).search;
  let scopeHints: ScopeHints = transportScopeHints(request.url);
  try {
    const body =
      request.method === "GET" ? undefined : await boundedBody(request);
    scopeHints = transportScopeHints(request.url, body);
    const response = await fetch(target, {
      method: request.method,
      headers: {
        Authorization: `Bearer ${session.token}`,
        "Content-Type": "application/json",
        ...(range === null ? {} : { Range: range }),
      },
      body,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(125000),
    });
    if (recording && (response.ok || response.status === 416)) {
      if (response.headers.get("Content-Type") !== "audio/wav" ||
          ![200, 206, 416].includes(response.status)) {
        await response.body?.cancel();
        return error(502, "CALL_RECORDING_UNAVAILABLE", "Запись звонка недоступна");
      }
      const headers = new Headers({
        "Content-Type": "audio/wav",
        "Cache-Control": "private, no-store",
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff",
      });
      for (const name of ["Accept-Ranges", "Content-Range", "Content-Length"]) {
        const value = response.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      return new NextResponse(response.body, { status: response.status, headers });
    }
    if (path.join("/") === "v1/client-bonuses/export" && response.ok) {
      const mime = response.headers.get("Content-Type");
      const disposition = response.headers.get("Content-Disposition");
      if (mime !== "text/csv; charset=utf-8" || !disposition ||
          !/^attachment; filename="bonus-ledger-[0-9-]+\.csv"$/.test(disposition)) {
        await response.body?.cancel();
        return error(502, "BONUS_EXPORT_UNAVAILABLE", "Выгрузка бонусов недоступна");
      }
      return new NextResponse(response.body, {
        headers: {
          "Content-Type": mime,
          "Content-Disposition": disposition,
          "Cache-Control": "private, no-store",
          "Cross-Origin-Resource-Policy": "same-origin",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    if (path[1] === "amo-inbox" && path[3] === "avatar") {
      const mime = response.headers.get("Content-Type");
      if (!response.ok || !mime || !/^image\/(jpeg|png|webp|gif)$/.test(mime))
        return error(response.ok ? 502 : response.status, "AMO_AVATAR_UNAVAILABLE", "Аватар недоступен");
      return new NextResponse(response.body, {
        headers: {
          "Content-Type": mime,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    const result = await response.text();
    if (response.status >= 400)
      await recordServerErrorEvent({
        request,
        token: session.token,
        scopeHints,
        kind: "upstream-http-rejected",
        status: response.status,
        code: upstreamErrorCode(result),
      });
    return new NextResponse(result, {
      status: response.status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (cause) {
    await recordServerErrorEvent({
      request,
      token: session.token,
      scopeHints,
      kind:
        cause instanceof Error && cause.message === "REQUEST_TOO_LARGE"
          ? "request-too-large"
          : "upstream-unavailable",
      status:
        cause instanceof Error && cause.message === "REQUEST_TOO_LARGE"
          ? 413
          : 502,
      error: cause,
    });
    if (cause instanceof Error && cause.message === "REQUEST_TOO_LARGE")
      return error(413, "REQUEST_TOO_LARGE", "Слишком большой запрос");
    return error(
      502,
      "UPSTREAM_UNAVAILABLE",
      request.method === "GET"
        ? "Сервер временно недоступен. Повторите загрузку."
        : path[1] === "actions"
          ? "Ответ не получен. Результат операции пока неизвестен; повторите тот же запрос с сохранённым ключом."
          : "Ответ не получен. Проверьте список или карточку перед повторным сохранением: изменение могло уже примениться.",
    );
  }
}
export { handle as GET, handle as POST, handle as PATCH };
