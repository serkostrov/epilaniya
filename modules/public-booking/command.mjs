import { requireThat } from "../domain/errors.mjs";
import {
  normalizeContact,
  clientSave,
  leadCreate,
} from "../domain/crm/clients.mjs";
import { createVisitCore } from "../domain/visits/booking.mjs";
import { publishedWidget, checkConsent } from "./config.mjs";
import { submission } from "./validation.mjs";
import { planSelection, slotCandidates } from "./catalog.mjs";
import { consumePhoneVerification } from './verification.mjs';
export async function publicBooking(
  tx,
  actor,
  r,
  { loadConfig = publishedWidget } = {},
) {
  const { networkId, mode, widgetId, phoneSessionHash, ...input } = r;
  submission(input);
  const config = await loadConfig(tx, widgetId);
  requireThat(
    actor.id === config.machineActorId && networkId === config.networkId,
    "PUBLIC_ACTOR_FORBIDDEN",
    "Публичная запись недоступна этому аккаунту",
    403,
  );
  requireThat(
    input.configVersion === config.version,
    "WIDGET_CONFIG_CHANGED",
    "Настройки изменились. Откройте запись заново.",
    409,
  );
  checkConsent(config, input.consents);
  await tx.lock(`visit-day-integrity:${tx.networkId}`);
  await consumePhoneVerification(tx, config, input, { sessionHash: phoneSessionHash });
  const plan = await planSelection(tx, config, input);
  // Lock all candidate employees/resources in a single global order before checking.
  const keys = [
    ...new Set([
      ...plan.employees.map((e) => `employee:${e.id}`),
      ...plan.combinations.flatMap((items) =>
        items
          .filter((i) => i.resourceId)
          .map((i) => `resource:${i.resourceId}`),
      ),
    ]),
  ].sort();
  for (const key of keys) await tx.lock(`slot:${tx.networkId}:${key}`);
  const candidate = (await slotCandidates(tx, plan, input.startsAt))[0];
  requireThat(candidate, "SLOT_TAKEN", "Время уже занято", 409);
  const phone = normalizeContact("phone", input.customer.phone);
  await tx.lock(`contact:${tx.networkId}:phone:${phone}`);
  const contacts = await tx.list("client_contacts", {
    where: { kind: "phone", normalized_value: phone, active: "true" },
    limit: 3,
  });
  const ids = [...new Set(contacts.map((c) => c.client_id))];
  requireThat(
    ids.length <= 1,
    "CONTACT_REVIEW_REQUIRED",
    "Не удалось оформить запись. Свяжитесь с филиалом.",
    409,
  );
  let clientId = ids[0];
  if (!clientId) {
    const customer = input.customer;
    const contactList = [{ kind: "phone", value: phone, primary: true }];
    if (customer.email)
      contactList.push({ kind: "email", value: customer.email });
    clientId = (
      await clientSave(tx, actor, {
        firstName: customer.firstName, lastName: customer.lastName??'', middleName: customer.middleName??'',
        fullName: [customer.lastName, customer.firstName, customer.middleName]
          .filter(Boolean)
          .join(" "),
        contacts: contactList,
      })
    ).client.recordID;
  }
  const { lead } = await leadCreate(tx, actor, {
    ...input.attribution,
    clientId,
    branchId: input.branchId,
    sourceId: config.sourceId,
    origin: "widget",
    serviceId: input.serviceIds[0],
    preferredAt: input.startsAt,
    sourceSystem: `widget:${widgetId}`,
    note: input.customer.comment,
    evidence: {
      widgetId,
      configVersion: config.version,
      customer: input.customer,
      consents: (config.consents ?? []).map((c) => ({
        id: c.id,
        text: c.text,
        url: c.url ?? null,
        accepted: input.consents[c.id] === true,
      })),
      acceptedAt: new Date().toISOString(),
    },
  });
  const result = await createVisitCore(tx, actor, {
    branchId: input.branchId,
    clientId,
    leadId: lead.recordID,
    employeeId: candidate.employeeId,
    startsAt: input.startsAt,
    items: candidate.items,
    policyId: plan.policy.recordID,
    sourceId: config.sourceId,
    origin: "widget",
    discountBps: "0",
    note: input.customer.comment,
  });
  return {
    booking: {
      reference: result.visit.recordID,
      startsAt: result.visit.starts_at,
      endsAt: result.visit.ends_at,
      totalMinor: result.items
        .reduce((n, i) => n + BigInt(i.final_amount_minor), 0n)
        .toString(),
    },
    leadId: lead.recordID,
    visitId: result.visit.recordID,
  };
}
