import test from "node:test";
import assert from "node:assert/strict";
import { WORKFLOW_INPUT_SCHEMAS } from "../../../../modules/domain/contracts.mjs";
import { ApiError } from "@/lib/api";
import type { JsonSchema, RecordData, Schema } from "@/lib/types";
import {
  strictLeadId,
  validateSelectedVisitLead,
  VisitLeadSelection,
} from "./lead-model";
import {
  buildVisitEditRequest,
  canEditVisitLead,
  changeVisitEditDraft,
  confirmedVisitEdit,
  validVisitEditRequest,
  visitEditDraft,
  visitEditScope,
} from "./edit-model";
import { VisitEditSession } from "./edit-session";
import {
  intentStorageKey,
  type IntentStorage,
} from "@/features/commands/intent";

const schema = structuredClone(WORKFLOW_INPUT_SCHEMAS["WF-05"]) as JsonSchema;
schema.properties!.patch.properties!.leadId = {
  type: "string",
  pattern: "^[1-9][0-9]*$",
};
const record: RecordData = {
  recordID: "20",
  revision: 1,
  module: "visits",
  network_id: "1",
  branch_id: "10",
  client_id: null,
  employee_id: null,
  ends_at: null,
  starts_at: "2026-10-01T10:00:00Z",
  source_legacy_visit_id: "9",
  state_id: "50",
};
const context = { userId: "7", networkId: "1", branchId: "10", record };
const lead: RecordData = {
  recordID: "60",
  revision: 1,
  module: "leads",
  network_id: "1",
  branch_id: "10",
  client_id: "40",
};
test("lead selection accepts accessible deals without requiring the visit's branch", async () => {
  for (const value of [null, 60, "0", "01", "60/other", "9223372036854775808"])
    assert.equal(strictLeadId(value), false);
  let reads = 0;
  await assert.rejects(
    validateSelectedVisitLead("1", "10", "", "60", async () => {
      reads++;
      return lead;
    }),
  );
  assert.equal(reads, 0);
  for (const branch_id of ["10", "11", null])
    assert.equal(
      (await validateSelectedVisitLead("1", "10", "40", "60", async () => ({
        ...lead,
        branch_id,
      }))).recordID,
      "60",
    );
  for (const change of [
    { client_id: "41" },
    { network_id: "2" },
    { recordID: "61" },
    { module: "clients" },
  ])
    await assert.rejects(
      validateSelectedVisitLead("1", "10", "40", "60", async () => ({
        ...lead,
        ...change,
      })),
    );
});
test("late selection after changing context cannot select a lead and pending choice is sent once", async () => {
  let resolve!: (row: RecordData) => void,
    calls = 0;
  const pending = new Promise<RecordData>((done) => {
    resolve = done;
  });
  const session = new VisitLeadSelection("1", "10", "40", async () => {
    calls++;
    return pending;
  });
  const result = session.choose("60");
  assert.deepEqual(await session.choose("61"), { ignored: true });
  session.stop();
  resolve(lead);
  assert.deepEqual(await result, { ignored: true });
  assert.equal(calls, 1);
});
test("link patch requires explicit client, never replaces an existing link, and remains gated by current contract", () => {
  const draft = {
    ...visitEditDraft(record, "UTC"),
    reason: "Связь",
    leadId: "60",
  };
  assert.ok(
    buildVisitEditRequest(draft, context, "UTC", schema).errors.clientId,
  );
  const built = buildVisitEditRequest(
    { ...draft, clientId: "40" },
    context,
    "UTC",
    schema,
  );
  assert.deepEqual(built.errors, {});
  assert.deepEqual(built.request.patch, { clientId: "40", leadId: "60" });
  assert.equal(validVisitEditRequest(built.request, context, schema), true);
  const fresh = { ...record, revision: 2, client_id: "40", lead_id: "60" };
  assert.ok(
    confirmedVisitEdit(
      { ok: true, workflow: "WF-05", result: { visit: fresh } },
      built.request,
      "10",
    ),
  );
  assert.equal(
    confirmedVisitEdit(
      {
        ok: true,
        workflow: "WF-05",
        result: { visit: { ...fresh, lead_id: "61" } },
      },
      built.request,
      "10",
    ),
    undefined,
  );
  for (const leadId of [null, "", 0, "0", "60/other"])
    assert.equal(
      validVisitEditRequest(
        { ...built.request, patch: { clientId: "40", leadId } },
        context,
        schema,
      ),
      false,
    );
  assert.equal(
    changeVisitEditDraft({ ...draft, clientId: "40" }, record, "clientId", "41")
      .leadId,
    "",
  );
  assert.equal(
    changeVisitEditDraft({ ...draft, clientId: "40" }, fresh, "clientId", "41")
      .leadId,
    "60",
  );
  assert.ok(
    buildVisitEditRequest(
      { ...visitEditDraft(fresh, "UTC"), reason: "Связь", leadId: "61" },
      { ...context, record: fresh },
      "UTC",
      schema,
    ).errors.leadId,
  );
  const old = structuredClone(schema);
  delete old.properties!.patch.properties!.leadId;
  assert.ok(
    buildVisitEditRequest({ ...draft, clientId: "40" }, context, "UTC", old)
      .errors.form,
  );
  const view = {
    modules: [{ handle: "leads" }],
    permissions: { actions: ["WF-05"], readableModules: ["leads"] },
    workflows: [{ code: "WF-05", inputSchema: schema }],
  } as unknown as Schema;
  assert.equal(canEditVisitLead(view), true);
  assert.equal(canEditVisitLead({ ...view, modules: [] }), false);
  assert.equal(
    canEditVisitLead({
      ...view,
      permissions: { ...view.permissions, readableModules: [] },
    }),
    false,
  );
});
test("unknown linkage replays exact client, lead and operation key; late context and mismatched readback remain unresolved", async () => {
  const rows = new Map<string, string>(),
    storage: IntentStorage = {
      getItem: (key) => rows.get(key) ?? null,
      setItem: (key, value) => {
        rows.set(key, value);
      },
      removeItem: (key) => {
        rows.delete(key);
      },
    };
  const calls: unknown[] = [],
    request = {
      networkId: "1",
      mode: "edit",
      visitId: "20",
      expectedRevision: 1,
      reason: "Связь",
      patch: { clientId: "40", leadId: "60" },
    };
  const initial = new VisitEditSession(
    context,
    schema,
    storage,
    async (_, body, key) => {
      calls.push({ body, key });
      throw new ApiError(0, "NETWORK", "Offline");
    },
  );
  await initial.submit(request);
  initial.stop();
  for (const changed of [
    { ...context, userId: "8" },
    { ...context, networkId: "2" },
    { ...context, branchId: "11" },
    { ...context, record: { ...record, recordID: "21" } },
  ])
    assert.equal(new VisitEditSession(changed, schema, storage).intent, null);
  const fresh = { ...record, revision: 2, client_id: "40", lead_id: "60" };
  const retry = new VisitEditSession(
    { ...context, record: fresh },
    schema,
    storage,
    async (_, body, key) => {
      calls.push({ body, key });
      return { ok: true, workflow: "WF-05", result: { visit: fresh } };
    },
    async () => fresh,
  );
  assert.ok("record" in (await retry.submit(retry.intent!.request)));
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(
    storage.getItem(intentStorageKey(visitEditScope(context))),
    null,
  );
  const wrong = new VisitEditSession(
    context,
    schema,
    storage,
    async () => ({ ok: true, workflow: "WF-05", result: { visit: fresh } }),
    async () => ({ ...fresh, lead_id: "61" }),
  );
  assert.ok("error" in (await wrong.submit(request)));
  assert.equal(wrong.intent?.state, "unknown");
});
