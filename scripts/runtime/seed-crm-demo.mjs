/** Repeatable offline CRM fixtures. No provider is enabled or contacted. */
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { Database } from "../../modules/domain/store.mjs";
import { ROOT } from "../../modules/domain/config.mjs";
import { CONNECTION_TEMPLATES } from "../../modules/integrations/providers.mjs";
const state = path.join(ROOT, ".runtime"),
  read = (name) => JSON.parse(fs.readFileSync(path.join(state, name), "utf8"));
const fixture = read("test-fixture.json"),
  operator = read("frontend-operator.json"),
  demo = read("ui-demo.json");
assert.equal(operator.testOnly, true);
assert.equal(demo.networkId, fixture.networkId);
const db = new Database();
let setup;
try {
  setup = await db.transaction(
    async (tx) => {
      const network = await tx.get("networks", fixture.networkId);
      assert.match(network.code, /^TEST_/);
      assert.ok(
        (await tx.list("integration_connections")).every((c) => !c.enabled),
        "External providers must be disabled",
      );
      const ensure = async (handle, where, values) => {
        const rows = await tx.list(handle, { where });
        assert.ok(rows.length <= 1);
        return (
          rows[0] ?? tx.create(handle, { ...where, ...values }, { audit: true })
        );
      };
      const stages = await tx.list("lifecycle_states", {
        where: { entity_kind: "lead", active: "true" },
      });
      const initial = stages.find((s) => s.is_initial);
      assert.ok(initial);
      const contact = await ensure(
        "lifecycle_states",
        { entity_kind: "lead", code: "crm_contacted" },
        {
          name: "На связи",
          sort_order: "20",
          is_initial: false,
          occupies_slot: false,
          counts_as_attended: false,
          is_terminal: false,
          active: true,
        },
      );
      const consultation = await ensure(
        "lifecycle_states",
        { entity_kind: "lead", code: "crm_consultation" },
        {
          name: "Консультация",
          sort_order: "30",
          is_initial: false,
          occupies_slot: false,
          counts_as_attended: false,
          is_terminal: false,
          active: true,
        },
      );
      const refused = await ensure(
        "lifecycle_states",
        { entity_kind: "lead", code: "refused" },
        {
          name: "Отказ",
          sort_order: "90",
          is_initial: false,
          occupies_slot: false,
          counts_as_attended: false,
          is_terminal: true,
          active: true,
        },
      );
      const reason = await ensure(
        "decline_reasons",
        { code: "TEST_CRM_LATER" },
        { name: "TEST — пока не готова", active: true },
      );
      const registry = db.registry;
      const roles = ["epilaniya-administrator", "epilaniya-manager"].map(
        (r) => registry.roles[r],
      );
      for (const from of [initial, contact, consultation])
        for (const to of [contact, consultation, refused])
          if (from.recordID !== to.recordID)
            await ensure(
              "lifecycle_transitions",
              {
                entity_kind: "lead",
                from_state_id: from.recordID,
                to_state_id: to.recordID,
                action_code: "crm_move",
              },
              {
                allowed_role_ids_json: roles,
                conditions_json: to.code === "refused" ? [{ field: "refusal_reason_id", op: "required" }] : [],
                effect_codes_json: [],
                active: true,
              },
            );
      const provider = await ensure(
        "providers",
        { code: "TEST_CRM_WAZZUP" },
        {
          name: "TEST — Wazzup, без подключения",
          kind: "messaging",
          adapter_key: "wazzup",
          capabilities_json: {
            operations: ["message.send"],
            events: ["message.received", "message.status"],
          },
          active: true,
        },
      );
      const template = CONNECTION_TEMPLATES.wazzup;
      const connection = await ensure(
        "integration_connections",
        {
          provider_id: provider.recordID,
          external_account_id: "TEST_CRM_OFFLINE",
        },
        {
          name: "TEST — WhatsApp (офлайн-пример)",
          branch_ids: [fixture.branchA],
          channel_codes_json: ["whatsapp"],
          settings_json: template.settings_json,
          secret_ref: template.secret_ref,
          enabled: false,
        },
      );
      const telephony = await ensure(
        "providers",
        { code: "TEST_CRM_SIPOUT" },
        {
          name: "TEST — телефония, без подключения",
          kind: "telephony",
          adapter_key: "sipout",
          capabilities_json: {
            operations: ["call.start"],
            events: ["call.updated"],
          },
          active: true,
        },
      );
      const phoneConnection = await ensure(
        "integration_connections",
        {
          provider_id: telephony.recordID,
          external_account_id: "TEST_CRM_PHONE_OFFLINE",
        },
        {
          name: "TEST — звонки (офлайн-пример)",
          branch_ids: [fixture.branchA],
          channel_codes_json: [],
          settings_json: CONNECTION_TEMPLATES.sipout.settings_json,
          secret_ref: CONNECTION_TEMPLATES.sipout.secret_ref,
          enabled: false,
        },
      );
      const metric = await ensure(
        "analytics_metrics",
        { code: "TEST_CRM_ROI" },
        {
          name: "TEST — выручка к расходам",
          basis: "sales",
          period_basis: "sale_date",
          formula_json: {
            op: "div",
            args: [{ var: "amount_minor" }, { var: "expenses_minor" }],
          },
          dimensions_json: ["channel"],
          zero_denominator_json: { value: null },
          required_data_json: {
            fields: ["amount_minor", "expenses_minor"],
            cost: "required",
          },
          format_json: { kind: "number" },
          active: true,
        },
      );
      return {
        initialId: initial.recordID,
        contactId: contact.recordID,
        consultationId: consultation.recordID,
        refusedId: refused.recordID,
        declineReasonId: reason.recordID,
        connectionId: connection.recordID,
        phoneConnectionId: phoneConnection.recordID,
        metricId: metric.recordID,
      };
    },
    { actorId: fixture.adminId, networkId: fixture.networkId },
  );
} finally {
  await db.close();
}
const token = read("frontend-operator-token.json").access_token;
async function action(code, request, key) {
  const response = await fetch("http://127.0.0.1:18083/v1/actions/" + code, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      request: { networkId: fixture.networkId, ...request },
      operationKey: key,
    }),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.result;
}
const planPath = path.join(state, "crm-demo.json");
let plan = fs.existsSync(planPath)
  ? read("crm-demo.json")
  : {
      version: 1,
      testOnly: true,
      networkId: fixture.networkId,
      day: demo.day,
      setup,
      leads: [],
    };
assert.equal(plan.networkId, fixture.networkId);
plan.setup = setup;
for (let i = 0; i < demo.clients.length; i++) {
  const client = demo.clients[i],
    key = `crm-demo:v1:${fixture.networkId}:${i}`;
  const request = {
    clientId: client.recordID,
    branchId: fixture.branchA,
    sourceId: i % 2 ? fixture.laterChannelId : fixture.channelId,
    sourceSystem: "test_webform",
    externalEventId: key,
    origin: "integration",
    serviceId: fixture.serviceId,
    utmSource: i % 2 ? "vk" : "yandex",
    utmMedium: "cpc",
    utmCampaign: i < 3 ? "TEST_Консультации" : "TEST_Повторный визит",
    utmContent: `TEST_Объявление_${i + 1}`,
    utmTerm: "лазерная эпиляция",
    rawSource: "TEST — внешняя форма",
    occurredAt: `${demo.day}T07:00:00Z`,
    note: "TEST — демонстрационная заявка, не клиентские данные",
  };
  const result = await action("WF-02", request, key);
  const leadId = result.lead.recordID;
  if (!plan.leads.some((l) => l.leadId === leadId))
    plan.leads.push({ leadId, clientId: client.recordID, key });
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
  if (i % 3 > 0)
    await action(
      "WF-03",
      {
        leadId,
        stateId: i % 3 === 1 ? setup.contactId : setup.consultationId,
        actionCode: "crm_move",
        expectedRevision: result.lead.revision,
      },
      `${key}:transition`,
    );
}
const data = new Database();
try {
  await data.transaction(
    async (tx) => {
      assert.match(
        (await tx.get("networks", fixture.networkId)).code,
        /^TEST_/,
      );
      for (let i = 0; i < plan.leads.length; i++) {
        const item = plan.leads[i];
        const existing = await tx.list("communication_threads", {
          where: {
            connection_id: setup.connectionId,
            external_thread_id: `TEST_CRM_${i + 1}`,
          },
        });
        const thread =
          existing[0] ??
          (await tx.create(
            "communication_threads",
            {
              client_id: item.clientId,
              connection_id: setup.connectionId,
              channel_code: "whatsapp",
              external_thread_id: `TEST_CRM_${i + 1}`,
              assigned_employee_id: operator.employeeId,
              last_message_at: `${demo.day}T07:05:00Z`,
            },
            { audit: true },
          ));
        item.threadId = thread.recordID;
        const messages = [
          [
            "in",
            "TEST — Здравствуйте! Подскажите, как записаться на консультацию?",
            "delivered",
          ],
          ["out", "TEST — Добрый день! Подберём удобное время.", "read"],
          ["in", "TEST — Удобно завтра после обеда.", "delivered"],
          ["out", "TEST — Отправляем информацию о подготовке.", "queued"],
        ];
        for (let n = 0; n < messages.length; n++) {
          const [direction, text, state] = messages[n],
            external = `TEST_CRM_MESSAGE_${i}_${n}`;
          if (
            !(
              await tx.list("messages", {
                where: {
                  thread_id: thread.recordID,
                  provider_message_id: external,
                },
              })
            ).length
          )
            await tx.create(
              "messages",
              {
                thread_id: thread.recordID,
                client_id: item.clientId,
                ...(direction === "out"
                  ? { employee_id: operator.employeeId }
                  : {}),
                direction,
                text,
                occurred_at: `${demo.day}T07:0${n}:00Z`,
                provider_message_id: external,
                state,
                ...(state === "read"
                  ? { read_at: `${demo.day}T07:02:00Z` }
                  : {}),
              },
              { audit: true },
            );
        }
        const externalCall = `TEST_CRM_CALL_${i}`;
        if (
          !(
            await tx.list("calls", {
              where: {
                connection_id: setup.phoneConnectionId,
                external_call_id: externalCall,
              },
            })
          ).length
        )
          await tx.create(
            "calls",
            {
              connection_id: setup.phoneConnectionId,
              external_call_id: externalCall,
              client_id: item.clientId,
              lead_id: item.leadId,
              employee_id: operator.employeeId,
              direction: i % 2 ? "out" : "in",
              phone_raw: demo.clients[i].request.contacts[0].value,
              phone_normalized: demo.clients[i].request.contacts[0].value,
              started_at: `${demo.day}T07:10:00Z`,
              duration_seconds: "124",
              provider_result: "TEST — completed",
              business_result: "TEST — консультация",
            },
            { audit: true },
          );
        let lead = await tx.get("leads", item.leadId);
        if (!lead.next_contact_at)
          lead = await tx.update(
            "leads",
            item.leadId,
            {
              next_contact_at: `${i === 0 ? new Date(Date.parse(`${demo.day}T12:00:00Z`) - 2 * 86400000).toISOString().slice(0, 10) : demo.day}T08:00:00Z`,
              responsible_employee_id: operator.employeeId,
            },
            { audit: true },
          );
        item.linkRequest ??= {
          mode: "link_thread",
          leadId: item.leadId,
          threadId: thread.recordID,
          expectedRevision: lead.revision,
        };
      }
    },
    { actorId: fixture.adminId, networkId: fixture.networkId },
  );
} finally {
  await data.close();
}
fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
for (const item of plan.leads)
  await action("WF-03", item.linkRequest, `${item.key}:link`);
const last = plan.leads.at(-1);
if (!last.refusalRequest) {
  const r = await fetch(
    `http://127.0.0.1:18083/v1/records/leads/${last.leadId}?networkId=${fixture.networkId}`,
    { headers: { authorization: "Bearer " + token } },
  );
  assert.equal(r.status, 200);
  const lead = await r.json();
  last.refusalRequest = {
    leadId: last.leadId,
    stateId: setup.refusedId,
    actionCode: "crm_move",
    declineReasonId: setup.declineReasonId,
    expectedRevision: lead.revision,
  };
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
}
await action("WF-03", last.refusalRequest, `${last.key}:refusal`);
plan.offlineMessages = true;
fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
console.log(
  JSON.stringify({
    testOnly: true,
    offlineMessages: true,
    networkId: plan.networkId,
    leads: plan.leads.length,
    threads: plan.leads.length,
    providersEnabled: false,
    plan: ".runtime/crm-demo.json",
  }),
);
