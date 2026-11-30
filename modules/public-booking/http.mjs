import { createNativeClient } from "../domain/access/native-client.mjs";
import { commandDigest } from "../domain/store.mjs";
import { actorContext, authorizeCommand, authorizeReplay } from "../domain/access/auth.mjs";
import { resolveNativeActions } from "../domain/access/native-access.mjs";
import { readRegistry } from "../domain/config.mjs";
import { requireThat, failure, databaseError } from "../domain/errors.mjs";
import {
  widgetBinding,
  publishedWidget,
  publicConfig,
  checkConsent,
} from "./config.mjs";
import { selection, submission } from "./validation.mjs";
import { catalog, slots } from "./catalog.mjs";
import { issueSession, verifySession } from "./session.mjs";
import { createRateLimiter } from "./rate-limit.mjs";
import { handlePhoneVerification } from './verification-http.mjs';
import { widgetSessionHash } from './verification.mjs';
const rate = createRateLimiter();
async function readBody(req) {
  let n = 0;
  const chunks = [];
  for await (const chunk of req) {
    n += chunk.length;
    requireThat(n <= 8192, "REQUEST_TOO_LARGE", "Слишком большой запрос", 413);
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  } catch {
    requireThat(false, "INVALID_JSON", "Некорректный запрос", 400);
  }
  requireThat(
    value && typeof value === "object" && !Array.isArray(value),
    "INVALID_PUBLIC_FIELDS",
    "Запрос должен быть JSON-объектом",
    422,
  );
  return value;
}
const output = (res, status, data) => {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(data));
};
const clients = new Map();
export async function authorizeReceipt(
  db, config, request, response,
  { resolveActor = actorContext, resolveActions = resolveNativeActions } = {},
) {
  await db.transaction(
    async (tx) => {
      const actor = await resolveActor(
        tx,
        config.machineActorId,
        config.networkId,
      );
      actor.allowedActions = await resolveActions(tx, actor);
      authorizeCommand(actor, "WF-04");
      await authorizeReplay(tx, actor, request);
      await authorizeReplay(tx, actor, response);
    },
    { actorId: config.machineActorId, networkId: config.networkId },
  );
}
export async function dispatchPublicBooking(
  config,
  request,
  key,
  {
    db,
    native,
    flow = readRegistry().workflows["WF-04"],
    checkReplay = authorizeReceipt,
  } = {},
) {
  requireThat(
    request.networkId === config.networkId &&
      request.widgetId === config.id &&
      request.mode === "public_booking",
    "PUBLIC_SELECTION_FORBIDDEN",
    "Запрос не соответствует виджету",
    403,
  );
  native ??= clients.get(config.id);
  if (!native) {
    native = createNativeClient({ file: `widget-${config.id}-client.json` });
    clients.set(config.id, native);
  }
  try {
    const execution = await native(
      `/automation/workflows/${flow.workflowID}/exec`,
      {
        method: "POST",
        body: {
          stepID: flow.stepID,
          input: {
            request: { "@type": "String", "@value": JSON.stringify(request) },
            operationKey: { "@type": "String", "@value": key },
          },
          wait: true,
          async: false,
          trace: false,
        },
      },
    );
    const value = execution.results?.resultJSON?.["@value"];
    requireThat(
      typeof value === "string",
      "WORKFLOW_RESULT_MISSING",
      "Не удалось подтвердить запись. Повторите отправку.",
      502,
    );
    return {
      status: Number(execution.results?.statusCode?.["@value"] ?? 200),
      body: JSON.parse(value),
    };
  } catch (nativeError) {
    const code = "WF-04",
      hash = commandDigest(code, request);
    const receipt = (
      await db.pool.query(
        "SELECT network_id,operation_key,actor_id,command,request_hash,status,response FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_key=$2 AND actor_id=$3 AND command=$4 AND request_hash=$5",
        [config.networkId, key, config.machineActorId, code, hash],
      )
    ).rows[0];
    if (!receipt) {
      // A hash conflict has no new receipt: Engine rejects it before effects.
      // Read only metadata for this actor/command; never recover the old body.
      const prior = (
        await db.pool.query(
          "SELECT network_id,operation_key,actor_id,command,request_hash FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_key=$2 AND actor_id=$3 AND command=$4",
          [config.networkId, key, config.machineActorId, code],
        )
      ).rows[0];
      if (
        prior &&
        String(prior.network_id) === config.networkId &&
        prior.operation_key === key &&
        String(prior.actor_id) === config.machineActorId &&
        prior.command === code &&
        typeof prior.request_hash === "string" &&
        /^[a-f0-9]{64}$/.test(prior.request_hash) &&
        prior.request_hash !== hash
      ) {
        await checkReplay(db, config, request);
        requireThat(false, "IDEMPOTENCY_CONFLICT", "Ключ уже использован для другого запроса", 409);
      }
      throw nativeError;
    }
    // Check the binding again before trusting any persisted output.
    if (
      !receipt ||
      String(receipt.network_id) !== config.networkId ||
      receipt.operation_key !== key ||
      String(receipt.actor_id) !== config.machineActorId ||
      receipt.command !== code ||
      receipt.request_hash !== hash ||
      !Number.isInteger(receipt.status) ||
      receipt.status < 200 ||
      receipt.status > 599 ||
      typeof receipt.response?.ok !== "boolean"
    )
      throw nativeError;
    await checkReplay(db, config, request, receipt.response);
    return { status: receipt.status, body: receipt.response };
  }
}
export async function handlePublicBooking(
  req,
  res,
  {
    db,
    resolveBinding = widgetBinding,
    loadConfig = publishedWidget,
    execute = dispatchPublicBooking,
    issue = issueSession,
    verify = verifySession,
    slotsForDate = slots,
  } = {},
) {
  const url = new URL(req.url, "http://127.0.0.1");
  if (await handlePhoneVerification(req, res, { db, resolveBinding, loadConfig, verify })) return true;
  if (!url.pathname.startsWith("/public/booking/")) return false;
  try {
    const match = url.pathname.match(
      /^\/public\/booking\/([\w-]{3,80})\/(bootstrap|catalog|slots|slots-page|book)$/,
    );
    const retry = rate.check(req, match);
    if (retry) {
      // This generic rejection contains no widget data and is not origin authorization.
      const origin = req.headers.origin;
      try {
        const parsed = new URL(origin);
        if (parsed.origin === origin && ["http:", "https:"].includes(parsed.protocol)) {
          res.setHeader("access-control-allow-origin", origin);
          res.setHeader("vary", "Origin");
        }
      } catch {}
      res.setHeader("retry-after", String(retry));
      output(res, 429, { ok: false, error: { code: "RATE_LIMIT", message: "Слишком много запросов. Повторите позже." } });
      return true;
    }
    requireThat(match && !url.search, "NOT_FOUND", "Маршрут не найден", 404);
    requireThat(
      req.method === "POST" || req.method === "OPTIONS",
      "METHOD_NOT_ALLOWED",
      "Метод недоступен",
      405,
    );
    const [, id, action] = match;
    const binding = resolveBinding(id);
    const config = await db.transaction((tx) => loadConfig(tx, id, binding), {
      networkId: binding.networkId,
      actorId: binding.machineActorId,
    });
    const origin = req.headers.origin;
    const allowed =
      action === "bootstrap"
        ? config.origins.includes(origin)
        : origin === config.frameOrigin;
    requireThat(
      allowed,
      "ORIGIN_FORBIDDEN",
      "Этот сайт не может использовать виджет",
      403,
    );
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
    res.setHeader(
      "access-control-allow-headers",
      "Content-Type, Idempotency-Key, X-Widget-Session",
    );
    res.setHeader("access-control-allow-methods", "POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return true;
    }
    requireThat(
      req.headers["content-type"]?.split(";")[0] === "application/json",
      "CONTENT_TYPE",
      "Требуется JSON",
      415,
    );
    const value = await readBody(req);
    if (action === "bootstrap") {
      requireThat(
        Object.keys(value).length === 0,
        "INVALID_PUBLIC_FIELDS",
        "Недопустимые поля",
      );
      return (
        output(res, 200, {
          config: publicConfig(config),
          session: issue(config, origin),
        }),
        true
      );
    }
    const widgetSession = verify(req.headers["x-widget-session"], config, origin);
    if (action === "catalog") {
      requireThat(
        Object.keys(value).length === 0,
        "INVALID_PUBLIC_FIELDS",
        "Недопустимые поля",
      );
      const result = await db.transaction((tx) => catalog(tx, config), {
        networkId: config.networkId,
        actorId: config.machineActorId,
      });
      output(res, 200, { ...result, config: publicConfig(config) });
      return true;
    }
    if (action === "slots" || action === "slots-page") {
      selection(value);
      requireThat(
        value.date && !value.startsAt,
        "INVALID_DATE",
        "Выберите дату",
      );
      if (action === "slots-page") {
        const days = [];
        let hasMore = true;
        const first = new Date(`${value.date}T12:00:00.000Z`);
        for (let index = 0; index < 7; index++) {
          const day = new Date(first);
          day.setUTCDate(day.getUTCDate() + index);
          const date = day.toISOString().slice(0, 10);
          try {
            const result = await db.transaction(
              (tx) => slotsForDate(tx, config, { ...value, date }),
              { networkId: config.networkId, actorId: config.machineActorId },
            );
            days.push({ date, ...result });
          } catch (error) {
            if (error.code !== "BOOKING_HORIZON") throw error;
            hasMore = false;
            break;
          }
        }
        output(res, 200, { days, hasMore });
      } else {
        const result = await db.transaction((tx) => slotsForDate(tx, config, value), {
          networkId: config.networkId,
          actorId: config.machineActorId,
        });
        output(res, 200, result);
      }
      return true;
    }
    submission(value);
    checkConsent(config, value.consents);
    requireThat(
      value.configVersion === config.version,
      "WIDGET_CONFIG_CHANGED",
      "Настройки изменились. Откройте запись заново.",
      409,
    );
    const key = req.headers["idempotency-key"];
    requireThat(
      typeof key === "string" && /^[a-zA-Z0-9_-]{16,100}$/.test(key),
      "OPERATION_KEY_REQUIRED",
      "Обновите форму записи",
    );
    const result = await execute(
      config,
      {
        ...value,
        networkId: config.networkId,
        mode: "public_booking",
        widgetId: id,
        phoneSessionHash: widgetSessionHash(widgetSession,req.headers['x-widget-session']),
      },
      `widget:${id}:${key}`,
      { db },
    );
    if (result.body.ok)
      output(res, result.status, {
        ok: true,
        booking: result.body.result.booking,
      });
    else {
      const code = result.body.error?.code;
      output(res, result.status, {
        ok: false,
        error: {
          code,
          message: [
            "SLOT_TAKEN",
            "SLOT_CONFLICT",
            "CONCURRENT_UPDATE",
          ].includes(code)
            ? "Время уже занято"
            : (result.body.error?.message ?? "Не удалось оформить запись"),
        },
      });
    }
    return true;
  } catch (original) {
    const error = failure(databaseError(original));
    output(res, error.status, {
      ok: false,
      error: {
        code: error.error.code,
        message:
          error.error.code === "NATIVE_ACCESS_UNAVAILABLE"
            ? "Не удалось подтвердить запись. Повторите отправку с теми же данными."
            : error.status === 500
              ? "Не удалось оформить запись"
              : error.error.message,
      },
    });
    return true;
  }
}
