import assert from "node:assert/strict";
import { mock } from "node:test";
let resolved = 0;
const records = [];
mock.module("../../src/server/error-event-context.ts", {
  namedExports: {
    errorContextResolver: {
      resolve: async () => {
        resolved++;
        throw Error("unexpected authentication");
      },
    },
  },
});
mock.module("../../src/server/error-events.ts", {
  namedExports: {
    errorEventsEnabled: () => true,
    writeErrorEvent: async (record) => {
      records.push(record);
    },
  },
});
const { recordNextRequestError } =
  await import("../../src/server/next-error-events.ts");
await recordNextRequestError(
  new Error("sensitive"),
  {
    path: "/calendar?secret=never-log",
    method: "GET",
    headers: {
      cookie:
        "epilaniya-session=stolen-oauth-token; epilaniya-session-v2=stolen-session",
    },
  },
  { routeType: "render" },
);
assert.equal(resolved, 0);
assert.equal(records.length, 1);
assert.equal(records[0].context, null);
assert.equal(records[0].scopeResolution, "unscoped");
assert.doesNotMatch(
  JSON.stringify(records),
  /stolen-oauth-token|stolen-session|never-log|sensitive/,
);
