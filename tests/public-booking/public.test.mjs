import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { selection, submission } from "../../modules/public-booking/validation.mjs";
import {
  issueSession,
  verifySession,
} from "../../modules/public-booking/session.mjs";
import {
  checkConsent,
  publicConfig,
} from "../../modules/public-booking/config.mjs";
import { handlePublicBooking } from "../../modules/public-booking/http.mjs";
const config = {
  id: "test-widget",
  version: "1",
  networkId: "1",
  machineActorId: "2",
  sourceId: "3",
  branchIds: ["10"],
  serviceIds: ["20"],
  origins: ["https://example.test"],
  frameOrigin: "https://widget.test",
  consents: [{ id: "test", text: "Тестовое согласие", required: true }],
  testMode: true,
};
const input = {
  branchId: "10",
  employeeId: null,
  serviceIds: ["20"],
  startsAt: "2026-12-01T10:00:00.000Z",
  customer: { firstName: "Тест", phone: "+79990000000" },
  consents: { test: true },
  configVersion: "1",
};
const key = "x".repeat(40);
test("public input rejects network, price, quantity, client and actor injection", () => {
  for (const field of [
    "networkId",
    "priceMinor",
    "clientId",
    "actorId",
    "discountBps",
    "resourceId",
  ])
    assert.throws(() => submission({ ...input, [field]: "1" }));
  assert.throws(() =>
    submission({ ...input, customer: { ...input.customer, clientId: "5" } }),
  );
  assert.throws(() => submission({ ...input, serviceIds: ["20", "20"] }));
  assert.doesNotThrow(() => submission(input));
});
test("public input rejects impossible calendar dates and UTC instants", () => {
  const dated = { branchId: "10", employeeId: null, serviceIds: ["20"] };
  assert.doesNotThrow(() => selection({ ...dated, date: "2028-02-29" }));
  assert.doesNotThrow(() =>
    submission({ ...input, startsAt: "2028-02-29T10:00:00.000Z" }),
  );
  for (const date of ["2026-02-29", "2026-02-31", "2026-04-31"])
    assert.throws(
      () => selection({ ...dated, date }),
      (error) => error.code === "INVALID_DATE",
    );
  for (const startsAt of [
    "2026-02-29T10:00:00.000Z",
    "2026-04-31T10:00:00.000Z",
    "2026-12-01T25:00:00.000Z",
  ])
    assert.throws(
      () => submission({ ...input, startsAt }),
      (error) => error.code === "INVALID_DATE",
    );
});
test("session binds widget, current revision, parent allowlist, frame origin and expiry", () => {
  const token = issueSession(config, "https://example.test", key);
  assert.equal(
    verifySession(token, config, "https://widget.test", key).widgetId,
    config.id,
  );
  for (const [cfg, origin, t] of [
    [config, "https://evil.test", token],
    [{ ...config, version: "2" }, config.frameOrigin, token],
    [{ ...config, origins: [] }, config.frameOrigin, token],
    [config, config.frameOrigin, token + "x"],
  ])
    assert.throws(() => verifySession(t, cfg, origin, key));
});
test("legal configuration is fail closed outside explicit test mode", () => {
  assert.throws(() =>
    checkConsent({ ...config, testMode: false }, input.consents),
  );
  assert.throws(() => checkConsent(config, {}));
  assert.throws(() => checkConsent(config, { test: true, unknown: true }));
  checkConsent(config, input.consents);
  assert.equal(publicConfig(config).networkId, undefined);
  assert.equal(publicConfig(config).machineActorId, undefined);
});
test("HTTP adapter gates origins, strips private result, fixes network and preserves key", async () => {
  let calls = [];
  const db = { transaction: (fn) => fn({ networkId: "1" }) };
  const server = http.createServer(async (req, res) => {
    if (
      !(await handlePublicBooking(req, res, {
        db,
        resolveBinding: () => config,
        loadConfig: async () => config,
        issue: (c, o) => issueSession(c, o, key),
        verify: (t, c, o) => verifySession(t, c, o, key),
        execute: async (c, r, k) => {
          calls.push({ r, k });
          return {
            status: 200,
            body: {
              ok: true,
              result: {
                booking: { reference: "99" },
                leadId: "88",
                client: { phone: "PRIVATE" },
              },
            },
          };
        },
      }))
    ) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}/public/booking/test-widget`;
  try {
    const call = (action, origin, body = {}, headers = {}) =>
      fetch(base + "/" + action, {
        method: "POST",
        headers: { origin, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    assert.equal((await call("bootstrap", "https://evil.test")).status, 403);
    const bootstrap = await (
      await call("bootstrap", "https://example.test")
    ).json();
    assert.ok(bootstrap.session);
    for (const invalid of [null, [], 1, "text"]) {
      const response = await call("bootstrap", "https://example.test", invalid);
      assert.equal(response.status, 422);
      assert.equal((await response.json()).error.code, "INVALID_PUBLIC_FIELDS");
    }
    const malformed = await fetch(base + "/bootstrap", {
      method: "POST",
      headers: { origin: "https://example.test", "content-type": "application/json" },
      body: "{",
    });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).error.code, "INVALID_JSON");
    assert.equal((await call("book", config.frameOrigin, input)).status, 401);
    const headers = {
      "x-widget-session": bootstrap.session,
      "idempotency-key": "same-intent-key-12345",
    };
    const invalidCatalog = await call("catalog", config.frameOrigin, null, headers);
    assert.equal(invalidCatalog.status, 422);
    assert.equal((await invalidCatalog.json()).error.code, "INVALID_PUBLIC_FIELDS");
    assert.equal(
      (
        await call(
          "book",
          config.frameOrigin,
          { ...input, networkId: "9" },
          headers,
        )
      ).status,
      422,
    );
    const response = await call("book", config.frameOrigin, input, headers);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: true,
      booking: { reference: "99" },
    });
    await call("book", config.frameOrigin, input, headers);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].r.networkId, "1");
    assert.equal(calls[0].r.mode, "public_booking");
    assert.equal(calls[0].k, calls[1].k);
    assert.equal(
      (await call("book", "https://evil.test", input, headers)).status,
      403,
    );
    assert.equal(
      (
        await call(
          "book",
          config.frameOrigin,
          {
            ...input,
            customer: { ...input.customer, comment: "x".repeat(9000) },
          },
          headers,
        )
      ).status,
      413,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("configured machine role cannot use ordinary WF-04 or work_interval even without binding file", async () => {
  const { createVisit } = await import("../../modules/domain/visits/booking.mjs");
  for (const request of [
    { branchId: "10", clientId: "20" },
    { mode: "work_interval", branchId: "10" },
  ])
    await assert.rejects(
      createVisit(
        {},
        { id: "machine", roles: ["epilaniya-widget-demo"] },
        request,
      ),
      (e) => e.code === "PUBLIC_MODE_REQUIRED",
    );
});

test("optional attribution accepts only five strings up to 200 characters", () => {
  const attribution = {
    utmSource: "поиск",
    utmMedium: "cpc",
    utmCampaign: "осень",
    utmContent: "banner",
    utmTerm: "эпиляция",
  };
  assert.deepEqual(
    submission({ ...input, attribution }).attribution,
    attribution,
  );
  assert.doesNotThrow(() =>
    submission({ ...input, attribution: { utmSource: "x".repeat(200) } }),
  );
  for (const invalid of [
    null,
    [],
    { utmSource: "x".repeat(201) },
    { utmSource: 1 },
    { utmSource: {} },
    { sourceId: "999" },
    { networkId: "9" },
    { landingUrl: "https://example.test/?secret=x" },
    { utm_source: "legacy" },
  ])
    assert.throws(() => submission({ ...input, attribution: invalid }));
});
