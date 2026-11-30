import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  dispatchPublicBooking,
  handlePublicBooking,
} from "../../modules/public-booking/http.mjs";
import { publishedWidget } from "../../modules/public-booking/config.mjs";
import { digest } from "../../modules/domain/store.mjs";
import { DomainError } from "../../modules/domain/errors.mjs";
const config = {
  id: "receipt-widget",
  networkId: "1",
  machineActorId: "2",
  version: "1",
  origins: ["https://landing.test"],
  frameOrigin: "https://widget.test",
  testMode: true,
  consents: [],
};
const input = {
  branchId: "10",
  employeeId: null,
  serviceIds: ["20"],
  startsAt: "2026-12-01T10:00:00.000Z",
  customer: { firstName: "TEST", phone: "+79990000000" },
  consents: {},
  configVersion: "1",
};
const request = {
    ...input,
    networkId: "1",
    mode: "public_booking",
    widgetId: config.id,
  },
  key = "widget:receipt-widget:retry-key-12345678",
  flow = { workflowID: "123", stepID: "10" };
const unavailable = () =>
  new DomainError("NATIVE_ACCESS_UNAVAILABLE", "Native failure", 503);
const failed = {
  ok: false,
  error: {
    code: "SLOT_TAKEN",
    message: "Время уже занято",
    details: { clientId: "PRIVATE" },
  },
};
const success = {
  ok: true,
  result: { booking: { reference: "100" }, leadId: "PRIVATE" },
};
function fixture(response = failed, status = 409, changes = {}) {
  const receipt = {
    network_id: "1",
    operation_key: key,
    actor_id: "2",
    command: "WF-04",
    request_hash: digest({ code: "WF-04", request }),
    status,
    response,
    ...changes,
  };
  let checks = 0;
  const db = {
    pool: {
      query: async (sql, args) => {
        assert.match(
          sql,
          /WHERE network_id=\$1 AND operation_key=\$2 AND actor_id=\$3 AND command=\$4 AND request_hash=\$5/,
        );
        assert.deepEqual(args, [
          "1",
          key,
          "2",
          "WF-04",
          digest({ code: "WF-04", request }),
        ]);
        return { rows: receipt ? [receipt] : [] };
      },
    },
  };
  return {
    db,
    native: async () => {
      throw unavailable();
    },
    flow,
    checkReplay: async (d, c, r, b) => {
      assert.equal(d, db);
      assert.equal(c, config);
      assert.deepEqual(r, request);
      assert.equal(b, response);
      checks++;
    },
    checks: () => checks,
  };
}
test("native error after persisted conflict restores exact 409; successful receipt and retry return same booking", async () => {
  const conflict = fixture();
  assert.deepEqual(
    await dispatchPublicBooking(config, request, key, conflict),
    { status: 409, body: failed },
  );
  assert.equal(conflict.checks(), 1);
  const done = fixture(success, 200);
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await dispatchPublicBooking(config, request, key, done), {
      status: 200,
      body: success,
    });
  assert.equal(done.checks(), 2);
});
test("native unavailable without receipt or with any foreign binding remains unavailable", async () => {
  for (const mismatch of [
    { network_id: "9" },
    { operation_key: "foreign-key" },
    { actor_id: "9" },
    { command: "WF-02" },
    { request_hash: "foreign-hash" },
    { status: null },
    { response: null },
  ]) {
    const f = fixture(failed, 409, mismatch);
    await assert.rejects(
      dispatchPublicBooking(config, request, key, f),
      (e) => e.code === "NATIVE_ACCESS_UNAVAILABLE",
    );
    assert.equal(f.checks(), 0);
  }
  const f = fixture();
  f.db.pool.query = async () => ({ rows: [] });
  await assert.rejects(
    dispatchPublicBooking(config, request, key, f),
    (e) => e.code === "NATIVE_ACCESS_UNAVAILABLE",
  );
  assert.equal(f.checks(), 0);
});
test("normal native success does not query receipts; receipt still requires current replay authorization", async () => {
  const f = fixture();
  f.db.pool.query = async () => {
    throw Error("Should not read receipt");
  };
  f.native = async () => ({
    results: {
      resultJSON: { "@value": JSON.stringify(success) },
      statusCode: { "@value": 200 },
    },
  });
  assert.deepEqual(await dispatchPublicBooking(config, request, key, f), {
    status: 200,
    body: success,
  });
  const denied = fixture();
  denied.checkReplay = async () => {
    throw new DomainError("ACTOR_DISABLED", "Disabled", 403);
  };
  await assert.rejects(
    dispatchPublicBooking(config, request, key, denied),
    (e) => e.code === "ACTOR_DISABLED",
  );
});
test("HTTP native conflict recovery keeps public projection; OPTIONS allows configured origins without a session", async () => {
  const f = fixture(),
    db = { ...f.db, transaction: (fn) => fn({}) };
  const server = http.createServer((req, res) =>
    handlePublicBooking(req, res, {
      db,
      resolveBinding: () => config,
      loadConfig: async () => config,
      verify: () => {},
      execute: (c, r, k, context) => {
        assert.equal(context.db, db);
        return dispatchPublicBooking(c, r, k, {
          ...f,
          db,
          checkReplay: async () => {},
        });
      },
    }),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}/public/booking/${config.id}`;
  try {
    for (const [action, origin] of [
      ["bootstrap", "https://landing.test"],
      ["book", config.frameOrigin],
    ]) {
      const res = await fetch(base + "/" + action, {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "POST",
          "access-control-request-headers":
            "Content-Type, Idempotency-Key, X-Widget-Session",
        },
      });
      assert.equal(res.status, 204);
      assert.equal(res.headers.get("access-control-allow-origin"), origin);
      assert.equal(
        res.headers.get("access-control-allow-methods"),
        "POST, OPTIONS",
      );
      assert.equal(
        res.headers.get("access-control-allow-headers"),
        "Content-Type, Idempotency-Key, X-Widget-Session",
      );
    }
    const denied = await fetch(base + "/book", {
      method: "OPTIONS",
      headers: { origin: "https://foreign.test" },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
    const res = await fetch(base + "/book", {
      method: "POST",
      headers: {
        origin: config.frameOrigin,
        "content-type": "application/json",
        "idempotency-key": "retry-key-12345678",
      },
      body: JSON.stringify(input),
    });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), {
      ok: false,
      error: { code: "SLOT_TAKEN", message: "Время уже занято" },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
test("published widget requires a present active source in its network", async () => {
  const link = {
    recordID: "4",
    network_id: "1",
    channel_id: "3",
    revision: 1,
    form_config_json: {
      widget: {
        published: true,
        branchIds: ["10"],
        serviceIds: ["20"],
        origins: config.origins,
        frameOrigin: config.frameOrigin,
      },
    },
  };
  const binding = { networkId: "1", machineActorId: "2" };
  for (const source of [
    null,
    { recordID: "3", network_id: "1", active: false },
    { recordID: "3", network_id: "9", active: true },
    { recordID: "9", network_id: "1", active: true },
  ])
    await assert.rejects(
      publishedWidget(
        { networkId: "1", list: async () => [link], get: async () => source },
        config.id,
        binding,
      ),
      (e) => e.code === "WIDGET_SOURCE_UNAVAILABLE",
    );
  const valid = await publishedWidget(
    {
      networkId: "1",
      list: async () => [link],
      get: async (h, id) => {
        assert.equal(h, "channels");
        assert.equal(id, "3");
        return { recordID: "3", network_id: "1", active: true };
      },
    },
    config.id,
    binding,
  );
  assert.equal(valid.sourceId, "3");
  await assert.rejects(
    publishedWidget(
      {
        networkId: "1",
        list: async () => [{ ...link, channel_id: undefined }],
        get: async () => {
          throw Error("Should not read undefined source");
        },
      },
      config.id,
      binding,
    ),
    (e) => e.code === "WIDGET_SOURCE_UNAVAILABLE",
  );
});
