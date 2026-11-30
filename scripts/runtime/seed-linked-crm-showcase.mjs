/** Link the first CRM demo clients to sales and payments without re-seeding them. */
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  plan,
  save,
  action,
  api,
  list,
  fixture,
  operator,
  recordPath,
} from "./seed-showcase.mjs";

const state = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.runtime",
);
const read = (name) =>
  JSON.parse(fs.readFileSync(path.join(state, name), "utf8"));
const ui = read("ui-demo.json");
const crm = read("crm-demo.json");
const setup = plan.setup ?? {};

assert.equal(plan.testOnly, true, "The showcase plan must be TEST-only");
assert.equal(ui.networkId, fixture.networkId);
assert.equal(crm.networkId, fixture.networkId);
assert.equal(operator.networkId, fixture.networkId);
assert.equal(operator.testOnly, true);
for (const key of ["accountId", "packageId", "certificateId"])
  assert.ok(setup[key], `showcase setup is missing ${key}`);
assert.ok(Array.isArray(ui.clients) && ui.clients.length >= 3);
assert.ok(Array.isArray(ui.visits) && ui.visits.length >= 3);
assert.ok(Array.isArray(crm.leads) && crm.leads.length >= 3);

plan.linkedCrm ??= [];
save();

async function clientLeadVisit(index) {
  const clientId = String(ui.clients[index].recordID);
  const lead = crm.leads[index];
  assert.equal(
    String(lead.clientId),
    clientId,
    `CRM lead ${index} is not linked to the UI demo client`,
  );
  const visit = ui.visits[index];
  assert.equal(
    Number(visit.clientIndex),
    index,
    `UI demo visit ${index} points to another client`,
  );
  const liveLead = await api(recordPath("leads", lead.leadId), {
    role: "operator",
  });
  const sourceId = liveLead.source_id;
  assert.ok(sourceId, `live CRM lead ${lead.leadId} has no source_id`);
  return {
    clientId,
    leadId: String(lead.leadId),
    visitId: String(visit.recordID),
    sourceId: String(sourceId),
  };
}

function upsertLinkedCrm(entry) {
  const index = plan.linkedCrm.findIndex(
    (item) => String(item.clientId) === String(entry.clientId),
  );
  if (index < 0) plan.linkedCrm.push(entry);
  else plan.linkedCrm[index] = { ...plan.linkedCrm[index], ...entry };
  save();
}

async function visitItemFor(visitId) {
  const items = await list("visit_items", { visit_id: visitId });
  assert.equal(
    items.length,
    1,
    `Expected one item in UI demo visit ${visitId}`,
  );
  assert.ok(items[0].service_id, `Visit ${visitId} has no service item`);
  return items[0];
}

async function maybeCompleteExistingVisit(visitId) {
  const visit = await api(recordPath("visits", visitId), { role: "operator" });
  const currentState = String(visit.state_id ?? "");
  const booked = String(fixture.states.booked);
  const confirmed = String(fixture.states.confirmed);
  if (![booked, confirmed].includes(currentState)) return false;
  await action(
    "linked-crm-visit-complete-0",
    "WF-06",
    {
      visitId,
      stateId: fixture.states.completed,
      actionCode: "complete",
      expectedRevision: visit.revision,
      reason: "Демо — оказание услуги из существующего визита",
    },
    "operator",
  );
  return true;
}

function jsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function maybeAdvanceLead(leadId) {
  const lead = await api(recordPath("leads", leadId), { role: "operator" });
  const [schema, states, transitions] = await Promise.all([
    api(`/v1/schema?networkId=${fixture.networkId}`, { role: "operator" }),
    list("lifecycle_states", { entity_kind: "lead", active: "true" }),
    list("lifecycle_transitions", {
      entity_kind: "lead",
      active: "true",
    }),
  ]);
  const actor = schema.actor ?? {};
  const actorRoleIds = new Set(
    (actor.roleIds ?? []).map((value) => String(value)),
  );
  const actorRoles = new Set((actor.roles ?? []).map((value) => String(value)));
  const activeStates = new Set(states.map((state) => String(state.recordID)));
  const allowed = transitions
    .filter(
      (transition) =>
        String(transition.from_state_id) === String(lead.stage_id) &&
        activeStates.has(String(transition.to_state_id)),
    )
    .filter((transition) => {
      if (actor.superuser) return true;
      const roleIds = jsonArray(transition.allowed_role_ids_json).map(String);
      return (
        roleIds.length === 0 ||
        roleIds.some((role) => actorRoleIds.has(role) || actorRoles.has(role))
      );
    });
  const transition = allowed.find(
    (candidate) =>
      String(candidate.to_state_id) === String(fixture.states.lead_closed) &&
      (!candidate.action_code || String(candidate.action_code) === "close"),
  );
  if (!transition) return false;
  await action(
    "linked-crm-stage-0",
    "WF-03",
    {
      leadId,
      stateId: transition.to_state_id,
      actionCode: String(transition.action_code ?? "close"),
      expectedRevision: lead.revision,
    },
    "operator",
  );
  return true;
}

const first = await clientLeadVisit(0);
const firstItem = await visitItemFor(first.visitId);
const firstSaleResult = await action(
  "linked-crm-sale-0",
  "WF-08",
  {
    clientId: first.clientId,
    branchId: fixture.branchA,
    sellerId: operator.employeeId,
    sourceId: first.sourceId,
    leadId: first.leadId,
    visitId: first.visitId,
    salesPolicyId: fixture.salesPolicyId,
    accountingPolicyId: fixture.accountingPolicyId,
    soldAt: `${plan.day}T09:00:00Z`,
    items: [
      {
        kind: "service",
        serviceId: String(firstItem.service_id),
        quantity: String(firstItem.quantity ?? "1"),
        visitItemId: String(firstItem.recordID),
      },
    ],
    note: "Демо — продажа услуги из существующего визита",
  },
  "operator",
);
const firstSale = firstSaleResult.sale;
assert.ok(firstSale?.recordID);
assert.equal(String(firstSale.client_id), first.clientId);
await action(
  "linked-crm-payment-0",
  "WF-09",
  {
    clientId: first.clientId,
    saleId: firstSale.recordID,
    cashAccountId: setup.accountId,
    categoryId: fixture.incomeCategoryId,
    amountMinor: String(firstSale.total_minor),
    policyId: fixture.salesPolicyId,
    occurredAt: `${plan.day}T10:00:00Z`,
  },
  "operator",
);
const completedFirstVisit = await maybeCompleteExistingVisit(first.visitId);
const advancedFirstLead = await maybeAdvanceLead(first.leadId);
upsertLinkedCrm({
  clientId: first.clientId,
  leadId: first.leadId,
  visitId: first.visitId,
  saleId: String(firstSale.recordID),
  description: `Услуга из существующего визита, полная оплата; WF-06 ${completedFirstVisit ? "выполнен" : "пропущен из-за текущего статуса"}, WF-03 ${advancedFirstLead ? "перевёл в закрытое состояние" : "пропущен: разрешённый переход в закрытое состояние не настроен"}.`,
});

const second = await clientLeadVisit(1);
const secondSaleResult = await action(
  "linked-crm-sale-1",
  "WF-08",
  {
    clientId: second.clientId,
    branchId: fixture.branchA,
    sellerId: operator.employeeId,
    sourceId: second.sourceId,
    leadId: second.leadId,
    salesPolicyId: fixture.salesPolicyId,
    accountingPolicyId: fixture.accountingPolicyId,
    soldAt: `${plan.day}T09:00:00Z`,
    installments: [
      { dueAt: `${plan.day}T09:00:00Z`, amountMinor: "300000" },
      { dueAt: `${plan.periodTo}T09:00:00Z`, amountMinor: "300000" },
      {
        dueAt: new Date(
          Date.parse(`${plan.periodTo}T09:00:00Z`) + 7 * 86400000,
        ).toISOString(),
        amountMinor: "300000",
      },
    ],
    items: [{ kind: "package", productTemplateId: setup.packageId }],
    note: "Демо — курс в рассрочку, первый взнос 300000 из 900000",
  },
  "operator",
);
const secondSale = secondSaleResult.sale;
assert.ok(secondSale?.recordID);
assert.equal(String(secondSale.client_id), second.clientId);
assert.equal(String(secondSale.total_minor), "900000");
await action(
  "linked-crm-payment-1",
  "WF-09",
  {
    clientId: second.clientId,
    saleId: secondSale.recordID,
    cashAccountId: setup.accountId,
    categoryId: fixture.incomeCategoryId,
    amountMinor: "300000",
    policyId: fixture.salesPolicyId,
    occurredAt: `${plan.day}T10:00:00Z`,
  },
  "operator",
);
upsertLinkedCrm({
  clientId: second.clientId,
  leadId: second.leadId,
  visitId: second.visitId,
  saleId: String(secondSale.recordID),
  description:
    "Курс за 900000 с первым взносом 300000; два следующих платежа по 300000 запланированы на конец периода и через 7 дней.",
});

const third = await clientLeadVisit(2);
const thirdSaleResult = await action(
  "linked-crm-sale-2",
  "WF-08",
  {
    clientId: third.clientId,
    branchId: fixture.branchA,
    sellerId: operator.employeeId,
    sourceId: third.sourceId,
    leadId: third.leadId,
    salesPolicyId: fixture.salesPolicyId,
    accountingPolicyId: fixture.accountingPolicyId,
    soldAt: `${plan.day}T09:00:00Z`,
    items: [{ kind: "certificate", productTemplateId: setup.certificateId }],
    note: "Демо — сертификат за 1000000, полная оплата",
  },
  "operator",
);
const thirdSale = thirdSaleResult.sale;
assert.ok(thirdSale?.recordID);
assert.equal(String(thirdSale.client_id), third.clientId);
assert.equal(String(thirdSale.total_minor), "1000000");
await action(
  "linked-crm-payment-2",
  "WF-09",
  {
    clientId: third.clientId,
    saleId: thirdSale.recordID,
    cashAccountId: setup.accountId,
    categoryId: fixture.incomeCategoryId,
    amountMinor: "1000000",
    policyId: fixture.salesPolicyId,
    occurredAt: `${plan.day}T10:00:00Z`,
  },
  "operator",
);
upsertLinkedCrm({
  clientId: third.clientId,
  leadId: third.leadId,
  visitId: third.visitId,
  saleId: String(thirdSale.recordID),
  description: "Сертификат за 1000000 с полной оплатой.",
});

console.log(
  JSON.stringify(
    {
      testOnly: true,
      linkedCrm: plan.linkedCrm,
      workflows: ["WF-08", "WF-09", "WF-06", "WF-03"],
      plan: ".runtime/showcase-demo.json",
    },
    null,
    2,
  ),
);
