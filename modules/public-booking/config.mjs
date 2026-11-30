import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../domain/config.mjs";
import { requireThat } from "../domain/errors.mjs";
import { publicVerificationSettings } from './verification-settings.mjs';
export function widgetBinding(id) {
  requireThat(
    /^[a-zA-Z0-9_-]{3,80}$/.test(id ?? ""),
    "WIDGET_NOT_FOUND",
    "Виджет недоступен",
    404,
  );
  let binding;
  try {
    binding = JSON.parse(
      fs.readFileSync(
        process.env.PUBLIC_BOOKING_BINDINGS ??
          path.join(ROOT, ".runtime/public-booking-bindings.json"),
        "utf8",
      ),
    ).widgets?.find((w) => w.id === id);
  } catch {}
  requireThat(
    binding &&
      /^\d+$/.test(binding.networkId) &&
      /^\d+$/.test(binding.machineActorId),
    "WIDGET_NOT_FOUND",
    "Виджет недоступен",
    404,
  );
  return binding;
}
export async function publishedWidget(tx, id, binding = widgetBinding(id)) {
  requireThat(
    tx.networkId === binding.networkId,
    "WIDGET_NOT_FOUND",
    "Виджет недоступен",
    404,
  );
  const links = await tx.list("booking_links", {
    where: { slug: id, active: "true" },
    limit: 2,
  });
  const link = links[0];
  requireThat(
    links.length === 1 &&
      (!link.expires_at || link.expires_at > new Date().toISOString()),
    "WIDGET_NOT_FOUND",
    "Виджет недоступен",
    404,
  );
  requireThat(
    link.network_id === binding.networkId &&
      typeof link.channel_id === "string" &&
      /^\d+$/.test(link.channel_id),
    "WIDGET_SOURCE_UNAVAILABLE",
    "Источник онлайн-записи недоступен",
    503,
  );
  const source = await tx.get("channels", link.channel_id, { optional: true });
  requireThat(
    source?.recordID === link.channel_id &&
      source.active === true &&
      source.network_id === binding.networkId,
    "WIDGET_SOURCE_UNAVAILABLE",
    "Источник онлайн-записи недоступен",
    503,
  );
  const form = link.form_config_json?.widget;
  const config = {
    ...form,
    id,
    networkId: binding.networkId,
    machineActorId: binding.machineActorId,
    sourceId: link.channel_id,
    linkId: link.recordID,
    version: String(link.revision),
    branchIds: link.branch_id ? [link.branch_id] : form?.branchIds,
    serviceIds: link.service_id ? [link.service_id] : form?.serviceIds,
  };
  if (link.booking_policy_id)
    config.policyIds = Object.fromEntries(
      (config.branchIds ?? []).map((id) => [id, link.booking_policy_id]),
    );
  requireThat(
    form?.published === true &&
      config.branchIds?.length &&
      config.serviceIds?.length &&
      config.origins?.length &&
      config.frameOrigin,
    "WIDGET_CONFIGURATION",
    "Настройка записи не завершена",
    503,
  );
  requireThat(
    [...config.origins, config.frameOrigin].every((origin) => {
      try {
        const u = new URL(origin);
        return (
          u.origin === origin &&
          (u.protocol === "https:" ||
            (u.protocol === "http:" &&
              ["localhost", "127.0.0.1"].includes(u.hostname)))
        );
      } catch {
        return false;
      }
    }),
    "WIDGET_CONFIGURATION",
    "Некорректные адреса виджета",
    503,
  );
  for (const consent of config.consents ?? [])
    requireThat(
      typeof consent.id === "string" &&
        typeof consent.text === "string" &&
        (!consent.url || /^https:\/\//.test(consent.url)),
      "WIDGET_CONFIGURATION",
      "Некорректное согласие",
      503,
    );
  // Security policy comes from private runtime settings, never public input or
  // a booking link's editable form JSON.
  config.phoneVerification = publicVerificationSettings();
  return config;
}
export function publicConfig(config) {
  return {
    id: config.id,
    version: config.version,
    title: config.title ?? "Онлайн-запись",
    consents: config.consents ?? [],
    legalReady: config.legalReady === true,
    testMode: config.testMode === true,
    frameOrigin: config.frameOrigin,
    phoneVerification: config.phoneVerification ?? { required: false, methods: [] },
  };
}
export function checkConsent(config, consents) {
  requireThat(
    config.legalReady === true || config.testMode === true,
    "LEGAL_NOT_CONFIGURED",
    "Онлайн-запись пока не опубликована",
    503,
  );
  requireThat(
    consents && typeof consents === "object" && !Array.isArray(consents),
    "INVALID_CONSENT",
    "Проверьте согласия",
  );
  const configured = config.consents ?? [];
  requireThat(
    Object.keys(consents).every(
      (id) =>
        configured.some((c) => c.id === id) &&
        typeof consents[id] === "boolean",
    ) && configured.every((c) => !c.required || consents[c.id] === true),
    "CONSENT_REQUIRED",
    "Отметьте обязательные согласия",
  );
}

export function isWidgetMachine(actorId, roles = []) {
  if (roles.some((role) => role.startsWith("epilaniya-widget-"))) return true;
  try {
    return (
      JSON.parse(
        fs.readFileSync(
          process.env.PUBLIC_BOOKING_BINDINGS ??
            path.join(ROOT, ".runtime/public-booking-bindings.json"),
          "utf8",
        ),
      ).widgets?.some((w) => w.machineActorId === String(actorId)) === true
    );
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
