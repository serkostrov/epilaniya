export function isCallRecordingPath(path: string) {
  return /^v1\/leads\/[1-9]\d{0,18}\/calls\/[1-9]\d{0,18}\/recording$/.test(
    path,
  );
}

export function allowedRoute(segments: string[], method: string) {
  const path = segments.join("/");
  if (method === "POST" && /^v1\/amo-inbox\/[a-f0-9]{64}\/reply$/.test(path))
    return true;
  if (
    method === "GET" &&
    (path === "v1/amo-pilot-receipt" ||
      /^v1\/amo-inbox(?:\/[a-f0-9]{64}(?:\/avatar)?)?$/.test(path))
  )
    return true;
  if (
    method === "GET" &&
    ["v1/gift-wheel/settings", "v1/gift-wheel/gifts"].includes(path)
  )
    return true;
  if (method === "POST" && path === "v1/command-status/WF-29") return true;
  if (
    method === "GET" &&
    [
      "v1/payroll/overview",
      "v1/payroll/reconciliation",
      "v1/payroll/yclients-report",
      "v1/payroll/bonus-basis",
    ].includes(path)
  )
    return true;
  if (
    method === "GET" &&
    /^v1\/(me|schema|client-phone-match|client-relink-preview|my-schedule|my-schedule-context|my-payroll|communication-options|wazzup-link-context|lead-pipeline|lead-stage-options|lead-message-rules|staff-context)$/.test(
      path,
    )
  )
    return true;
  if (method === "GET" && path === "v1/certificates/refund-funding")
    return true;
  if (
    method === "POST" &&
    /^v1\/certificates\/(resolve|prepare|recover-preparation)$/.test(path)
  )
    return true;
  if (
    method === "GET" &&
    (isCallRecordingPath(path) || path === "v1/client-bonuses/export")
  )
    return true;
  if (method === "GET" && /^v1\/leads\/\d+\/timeline$/.test(path)) return true;
  if (method === "GET" && /^v1\/visits\/\d+\/history$/.test(path)) return true;
  if (
    method === "GET" &&
    segments.length === 4 &&
    segments[0] === "v1" &&
    segments[1] === "clients" &&
    /^[1-9]\d{0,18}$/.test(segments[2]) &&
    segments[3] === "visit-history"
  )
    return true;
  if (
    method === "GET" &&
    /^v1\/legacy-visits\/[1-9]\d{0,18}\/history$/.test(path)
  )
    return true;
  if (method === "GET" && /^v1\/employees\/[1-9]\d{0,18}\/services$/.test(path))
    return true;
  if (
    method === "GET" &&
    /^v1\/visits\/[1-9]\d{0,18}\/payment-context$/.test(path)
  )
    return true;
  if (
    method === "GET" &&
    /^v1\/clients\/[1-9]\d{0,18}\/(?:finance-context|bonuses)$/.test(path)
  )
    return true;
  if (method === "GET" && /^v1\/report-runs\/\d+\/issues$/.test(path))
    return true;
  if (method === "GET" && /^v1\/access(?:\/changes\/\d+)?$/.test(path))
    return true;
  if (
    method === "GET" &&
    /^v1\/finance\/(summary|cash|debtors|accounting)$/.test(path)
  )
    return true;
  if (
    /^v1\/records\/[a-z][a-z0-9_]*(?:\/\d+)?$/.test(path) &&
    ["GET", "POST", "PATCH"].includes(method)
  )
    return true;
  return (
    method === "POST" &&
    /^v1\/actions\/WF-(0[1-9]|[12][0-9]|3[0-5]|41)$/.test(path)
  );
}
export async function boundedBody(request: Request, maximum = 1048576) {
  if (Number(request.headers.get("content-length")) > maximum)
    throw new Error("REQUEST_TOO_LARGE");
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > maximum) {
        await reader.cancel().catch(() => undefined);
        throw new Error("REQUEST_TOO_LARGE");
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}
