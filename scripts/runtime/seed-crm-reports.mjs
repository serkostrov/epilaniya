/** Saved TEST reports use existing published fixture policies; no production policy is selected. */
import fs from "node:fs";
import assert from "node:assert/strict";
import path from "node:path";
import { ROOT, settings } from "../../modules/domain/config.mjs";
const state = path.join(ROOT, ".runtime");
const read = (name) =>
  JSON.parse(fs.readFileSync(path.join(state, name), "utf8"));
const f = read("test-fixture.json"),
  d = read("crm-demo.json"),
  token = read("admin-token.json").access_token;
assert.equal(d.testOnly, true);
assert.equal(d.networkId, f.networkId);
async function action(code, request, key) {
  const r = await fetch(
    `http://127.0.0.1:${settings().port}/v1/actions/` + code,
    {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        request: { networkId: f.networkId, ...request },
        operationKey: key,
      }),
      signal: AbortSignal.timeout(120000),
    },
  );
  const value = await r.json();
  assert.equal(r.status, 200, JSON.stringify(value));
  assert.equal(value.ok, true, JSON.stringify(value));
  return value.result;
}
const year = Number(d.day.slice(0, 4)),
  month = Number(d.day.slice(5, 7)),
  lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
const range = {
  periodFrom: d.day.slice(0, 8) + "01",
  periodTo: d.day.slice(0, 8) + String(lastDay),
  branchIds: [f.branchA],
};
const attribution = await action(
  "WF-32",
  {
    ...range,
    policyIds: f.attributionPolicyIds,
    basis: "sales",
    mode: "activate",
  },
  "crm-demo-report:v1:" + f.networkId + ":attribution",
);
const analytics = await action(
  "WF-33",
  {
    ...range,
    metricIds: [d.setup.metricId],
    attributionRunId: attribution.run.recordID,
    policyId: f.attributionPolicyIds[0],
  },
  "crm-demo-report:v1:" + f.networkId + ":analytics",
);
d.reports = {
  attributionId: attribution.run.recordID,
  analyticsId: analytics.run.recordID,
};
fs.writeFileSync(path.join(state, "crm-demo.json"), JSON.stringify(d, null, 2));
console.log(
  JSON.stringify({
    attributionEntries: attribution.entries.length,
    analyticsRows: analytics.reports.map((r) => r.rows.length),
    nullReasons: [
      ...new Set(
        analytics.reports.flatMap((r) =>
          r.rows.map((x) => x.reason).filter(Boolean),
        ),
      ),
    ],
  }),
);
