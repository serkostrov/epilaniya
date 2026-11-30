import test from "node:test";
import assert from "node:assert/strict";
import {
  catalog,
  planSelection,
  slotCandidates,
  slots,
} from "../../modules/public-booking/catalog.mjs";
import { publicBooking } from "../../modules/public-booking/command.mjs";
import { parseOpeningHours, withinOpeningHours } from "../../modules/domain/visits/branch-hours.mjs";
const config = {
  id: "demo",
  version: "1",
  networkId: "1",
  machineActorId: "2",
  branchIds: ["10"],
  serviceIds: ["20"],
  sourceId: "30",
  testMode: true,
  consents: [],
  mapPoints: { "10": "37.62007, 55.75363", "11": "not coordinates" },
};
const rows = {
  branches: [
    {
      recordID: "10",
      active: true,
      name: "Тест",
      timezone: "Europe/Moscow",
      opening_hours_json: { weekdays: [1, 2, 3, 4, 5, 6, 7], from: "11:00", to: "20:00" },
      address: "Адрес",
      phone: "PRIVATE",
    },
    { recordID: "11", active: true, name: "Hidden" },
  ],
  employees: [
    { recordID: "40", status: "active", full_name: "Мастер", phone: "PRIVATE" },
  ],
  employee_branches: [
    {
      employee_id: "40",
      branch_id: "10",
      active: true,
      can_receive_visits: true,
      valid_from: "2020-01-01",
    },
  ],
  employee_services: [{ employee_id: "40", branch_id: "10", service_id: "20", active: true }],
  services: [
    {
      recordID: "20",
      active: true,
      name: "Услуга",
      base_price_minor: "9900",
      duration_minutes: "30",
    },
  ],
  service_offers: [
    {
      service_id: "20",
      branch_id: "10",
      active: true,
      online_available: true,
      price_minor: "10000",
      duration_minutes: "45",
    },
  ],
  resources: [],
  booking_policies: [
    {
      recordID: "50",
      publication_state: "published",
      effective_from: "2020-01-01",
      sum_service_duration_default: true,
      slot_step_minutes: "15",
      booking_horizon_days: "365",
      minimum_notice_minutes: "0",
    },
  ],
  work_intervals: [
    {
      employee_id: "40",
      branch_id: "10",
      kind: "work",
      starts_at: "2026-12-01T06:00:00.000Z",
      ends_at: "2026-12-01T18:00:00.000Z",
    },
  ],
};
function fixture() {
  return {
    networkId: "1",
    list: async (h, { where = {} } = {}) =>
      (rows[h] ?? []).filter((r) =>
        Object.entries(where).every(([k, v]) => String(r[k]) === v),
      ),
    get: async (h, id) => rows[h].find((r) => r.recordID === id),
    query: async () => ({ rows: [] }),
    lock: async () => {},
  };
}
const input = {
  branchId: "10",
  employeeId: null,
  serviceIds: ["20"],
  startsAt: "2026-12-01T10:00:00.000Z",
  customer: { firstName: "Тест", phone: "+79990000000" },
  consents: {},
  configVersion: "1",
};
test("catalog exposes only configured active records and public fields", async () => {
  const data = await catalog(fixture(), config);
  assert.equal(data.branches.length, 1);
  assert.equal(data.branches[0].phone, undefined);
  assert.deepEqual(data.branches[0].mapPoint, { lon: 37.62007, lat: 55.75363 });
  assert.equal(data.employees[0].phone, undefined);
  assert.equal(data.services[0].priceMinor, "10000");
});
test("plan uses offer price/duration and rejects foreign branch and service", async () => {
  const tx = fixture();
  const plan = await planSelection(tx, config, input);
  assert.equal(plan.duration, 45);
  assert.equal(plan.totalMinor, "10000");
  assert.equal(plan.employees[0].id, "40");
  await assert.rejects(planSelection(tx, config, { ...input, branchId: "11" }));
  await assert.rejects(
    planSelection(tx, config, { ...input, serviceIds: ["999"] }),
  );
});
test("branch hours and published step bound public slots, including visit end", async () => {
  const hours = parseOpeningHours(rows.branches[0].opening_hours_json);
  assert.equal(withinOpeningHours(hours, "Europe/Moscow", "2026-12-01T08:00:00Z", "2026-12-01T08:45:00Z"), true);
  assert.equal(withinOpeningHours(hours, "Europe/Moscow", "2026-12-01T07:45:00Z", "2026-12-01T08:30:00Z"), false);
  assert.equal(withinOpeningHours(hours, "Europe/Moscow", "2026-12-01T16:15:00Z", "2026-12-01T17:00:00Z"), true);
  assert.equal(withinOpeningHours(hours, "Europe/Moscow", "2026-12-01T16:30:00Z", "2026-12-01T17:15:00Z"), false);
  assert.equal(parseOpeningHours({ weekdays: [1], from: "20:00", to: "11:00" }), null);
  const result = await slots(fixture(), config, { ...input, date: "2026-12-01" });
  assert.equal(result.slotStepMinutes, 15);
  assert.deepEqual(result.openingHours, hours);
  assert.equal(result.slots[0].label, "11:00");
  assert.equal(result.slots.at(-1).label, "19:15");
  assert.equal(result.slots.length, 34);
  const plan = await planSelection(fixture(), config, input);
  assert.equal((await slotCandidates(fixture(), plan, "2026-12-01T16:30:00Z")).length, 0);
});
test("public catalog and schedule reject truncated source sets", async () => {
  const tx = fixture();
  const list = tx.list;
  tx.list = async (handle, options) =>
    handle === "services" ? Array(10001).fill({}) : list(handle, options);
  await assert.rejects(
    catalog(tx, config),
    (error) => error.code === "WIDGET_CATALOG_LIMIT" && error.status === 503,
  );

  const resources = fixture();
  const resourceList = resources.list;
  resources.list = async (handle, options) =>
    handle === "resources" ? Array(1001).fill({}) : resourceList(handle, options);
  await assert.rejects(
    planSelection(resources, config, input),
    (error) => error.code === "WIDGET_CATALOG_LIMIT" && error.status === 503,
  );

  const plan = await planSelection(fixture(), config, input);
  await assert.rejects(
    slotCandidates(fixture(), plan, input.startsAt, [
      Array(10001).fill({}),
      rows.employee_branches,
      { rows: [] },
    ]),
    (error) => error.code === "WIDGET_SCHEDULE_LIMIT" && error.status === 503,
  );
});
test("slots exclude overlap, allow adjacency and reject breaks", async () => {
  const tx = fixture(),
    plan = await planSelection(tx, config, input);
  const snapshot = [
    rows.work_intervals,
    rows.employee_branches,
    {
      rows: [
        {
          resource_key: "employee:40",
          starts_at: new Date("2026-12-01T10:00:00Z"),
          ends_at: new Date("2026-12-01T10:45:00Z"),
        },
      ],
    },
  ];
  assert.equal(
    (await slotCandidates(tx, plan, input.startsAt, snapshot)).length,
    0,
  );
  assert.equal(
    (await slotCandidates(tx, plan, "2026-12-01T10:45:00.000Z", snapshot))
      .length,
    1,
  );
  const breaks = [
    ...rows.work_intervals,
    {
      employee_id: "40",
      kind: "break",
      starts_at: "2026-12-01T10:40:00.000Z",
      ends_at: "2026-12-01T11:00:00.000Z",
    },
  ];
  assert.equal(
    (
      await slotCandidates(tx, plan, "2026-12-01T10:45:00.000Z", [
        breaks,
        ...snapshot.slice(1),
      ])
    ).length,
    0,
  );
});
test("public command rejects other actor and locks before final availability; no writes on conflict", async () => {
  const tx = fixture();
  let writes = 0,
    locked = false;
  tx.create = async () => {
    writes++;
  };
  tx.lock = async () => {
    locked = true;
  };
  tx.query = async () => {
    assert.ok(locked);
    return {
      rows: [
        {
          resource_key: "employee:40",
          starts_at: input.startsAt,
          ends_at: "2026-12-01T11:00:00.000Z",
        },
      ],
    };
  };
  await assert.rejects(
    publicBooking(
      tx,
      { id: "9" },
      { ...input, networkId: "1", mode: "public_booking", widgetId: "demo" },
      { loadConfig: async () => config },
    ),
    (e) => e.code === "PUBLIC_ACTOR_FORBIDDEN",
  );
  await assert.rejects(
    publicBooking(
      tx,
      { id: "2" },
      { ...input, networkId: "1", mode: "public_booking", widgetId: "demo" },
      { loadConfig: async () => config },
    ),
    (e) => e.code === "SLOT_TAKEN",
  );
  assert.equal(writes, 0);
});

test("public booking persists five UTM values on the lead touchpoint, retaining server source", async () => {
  const db = structuredClone(rows);
  db.clients = [
    { recordID: "60", network_id: "1", active: true, first_source_id: "30" },
  ];
  db.client_contacts = [
    {
      client_id: "60",
      kind: "phone",
      normalized_value: input.customer.phone,
      active: true,
    },
  ];
  db.channels = [{ recordID: "30", active: true }];
  db.lifecycle_states = [
    { recordID: "70", entity_kind: "lead", is_initial: true, active: true },
    {
      recordID: "71",
      entity_kind: "visit",
      is_initial: true,
      active: true,
      occupies_slot: true,
    },
  ];
  let id = 100;
  const tx = {
    networkId: "1",
    operationId: "90",
    lock: async () => {},
    query: async () => ({ rows: [] }),
    list: async (h, { where = {} } = {}) =>
      (db[h] ?? []).filter((r) =>
        Object.entries(where).every(([k, v]) => String(r[k]) === v),
      ),
    get: async (h, id) => db[h]?.find((r) => r.recordID === id),
    create: async (h, values) => {
      const row = { ...values, recordID: String(++id), network_id: "1" };
      (db[h] ??= []).push(row);
      return row;
    },
    update: async (h, id, values) => {
      const row = db[h].find((r) => r.recordID === id);
      Object.assign(row, values);
      return row;
    },
  };
  const attribution = {
    utmSource: "search",
    utmMedium: "cpc",
    utmCampaign: "осень",
    utmContent: "banner",
    utmTerm: "лазер",
  };
  const result = await publicBooking(
    tx,
    { id: "2", networkId: "1", branches: ["10"] },
    {
      ...input,
      networkId: "1",
      mode: "public_booking",
      widgetId: "demo",
      attribution,
    },
    { loadConfig: async () => config },
  );
  const touch = db.touchpoints[0],
    lead = db.leads[0];
  assert.equal(touch.lead_id, result.leadId);
  assert.equal(lead.touchpoint_id, touch.recordID);
  assert.deepEqual(
    [
      touch.utm_source,
      touch.utm_medium,
      touch.utm_campaign,
      touch.utm_content,
      touch.utm_term,
    ],
    Object.values(attribution),
  );
  assert.equal(lead.source_id, config.sourceId);
  assert.equal(touch.channel_id, config.sourceId);
});
