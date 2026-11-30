import {
  captureBrowserErrorGeneration,
  reportBrowserErrorEvent,
} from "./browser-error-reporter";
import type { ActionOutcome, RecordData } from "./types";
import { dealLabel } from "./deal-labels";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
    public operationId?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Only the public domain transport is exposed to browser callers. */
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const errorGeneration = captureBrowserErrorGeneration();
  let response: Response;
  try {
    response = await fetch(`/api/domain${path}`, {
      ...init,
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", ...init?.headers },
    });
  } catch (error) {
    const aborted =
      error instanceof DOMException && error.name === "AbortError";
    const expectedReadAbort =
      aborted &&
      (["GET", "HEAD"].includes((init?.method ?? "GET").toUpperCase()) ||
        (init?.method === "POST" && path === "/v1/command-status/WF-29"));
    if (!expectedReadAbort)
      reportBrowserErrorEvent(
        {
          kind: "api-network",
          path: `/api/domain${path}`,
          method: init?.method ?? "GET",
          code: aborted ? "ABORTED" : "NETWORK_ERROR",
          phase: "request",
          status: 0,
        },
        errorGeneration,
      );
    throw new ApiError(
      0,
      "NETWORK_ERROR",
      "Нет связи с сервером. Проверьте подключение и повторите запрос.",
    );
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== "object") {
    reportBrowserErrorEvent(
      {
        kind: "api-invalid-response",
        path: `/api/domain${path}`,
        method: init?.method ?? "GET",
        status: response.status,
        code: "INVALID_RESPONSE",
        phase: "request",
      },
      errorGeneration,
    );
    // Preserve access denials even if an intermediary returned no JSON.
    // INVALID_RESPONSE still keeps a mutation's outcome unresolved.
    const status = [401, 403, 404].includes(response.status) ? response.status : 502;
    throw new ApiError(
      status,
      "INVALID_RESPONSE",
      "Ответ сервера не удалось прочитать. Повторите запрос.",
    );
  }
  if (!response.ok || body?.ok === false || body?.error) {
    reportBrowserErrorEvent(
      {
        kind: "api-rejected",
        path: `/api/domain${path}`,
        method: init?.method ?? "GET",
        status: response.status,
        code: body?.error?.code ?? "SERVER_ERROR",
        phase: "request",
      },
      errorGeneration,
    );
    throw new ApiError(
      response.status,
      body?.error?.code ?? "SERVER_ERROR",
      dealLabel(body?.error?.message ?? "Не удалось получить ответ сервера"),
      body?.error?.details,
      typeof body?.operationId === "string" &&
        /^[1-9][0-9]*$/.test(body.operationId)
        ? body.operationId
        : undefined,
    );
  }
  return body as T;
}
export const fetcher = <T>(path: string) => api<T>(path);
export function recordPath(
  module: string,
  networkId: string,
  params: Record<string, string | number | undefined> = {},
) {
  const search = new URLSearchParams({ networkId });
  for (const [key, value] of Object.entries(params))
    if (value !== undefined && value !== "") search.set(key, String(value));
  return `/v1/records/${encodeURIComponent(module)}?${search}`;
}
export function executeAction(
  code: string,
  request: Record<string, unknown>,
  operationKey: string,
  expectedActorId?: string,
) {
  return api<ActionOutcome>(`/v1/actions/${code}`, {
    method: "POST",
    body: JSON.stringify({
      request,
      operationKey,
      ...(expectedActorId ? { expectedActorId } : {}),
    }),
  });
}
export function saveRecord(
  module: string,
  networkId: string,
  values: Record<string, unknown>,
  current?: RecordData,
  createContext?: { branchId: string },
) {
  if (
    (createContext && (module !== "visit_categories" || current)) ||
    (module === "visit_categories" &&
      !current &&
      (!createContext || !/^[1-9]\d*$/.test(createContext.branchId)))
  )
    throw new ApiError(
      422,
      "INVALID_CREATE_CONTEXT",
      "Выберите филиал категории",
    );
  const search = new URLSearchParams({ networkId });
  return api<RecordData>(
    `/v1/records/${encodeURIComponent(module)}${current ? `/${current.recordID}` : ""}?${search}`,
    {
      method: current ? "PATCH" : "POST",
      body: JSON.stringify({
        values,
        ...(current ? { expectedRevision: current.revision } : {}),
        ...(createContext ? { branchId: createContext.branchId } : {}),
      }),
    },
  );
}
