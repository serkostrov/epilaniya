import test from "node:test";
import assert from "node:assert/strict";
import { prepareIntent, persistIntent, readIntent } from "../commands/intent";
import { validGiftStatusRequest } from "./model";

test("gift status retry preserves the operation and rejects another lead or actor", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const scope = {
    userId: "1",
    networkId: "2",
    code: "WF-03:gift_wheel_status:3",
  };
  const request = {
    networkId: "2",
    mode: "gift_wheel_status",
    leadId: "3",
    giftCode: "A".repeat(32),
    giftState: "confirmed",
    expectedGiftRevision: 1,
  };
  const intent = prepareIntent(scope, request, null, "same-operation-key");
  persistIntent(storage, intent);
  const saved = readIntent(storage, scope, (r) =>
    validGiftStatusRequest(r, "2", "3"),
  );
  assert.equal(prepareIntent(scope, request, saved).key, "same-operation-key");
  assert.throws(() => prepareIntent(scope, { ...request, leadId: "4" }, saved));
  assert.equal(validGiftStatusRequest(request, "2", "4"), false);
  assert.equal(readIntent(storage, { ...scope, userId: "4" }), null);
});
