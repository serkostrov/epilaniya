import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WORKFLOW_INPUT_SCHEMAS } from "../../modules/domain/contracts.mjs";
import type { JsonSchema } from "@/lib/types";
import {
  bookingDraftChange,
  buildRequest,
  effectiveSchema,
  requestToDraft,
  validStoredRequest,
} from "@/features/commands/schema-model";
import {
  SchemaFields,
  type ReferenceControlProps,
} from "@/features/commands/schema-fields";
import { initialRequest } from "@/features/commands/catalog";
import { contextualRequest } from "@/features/records/catalog";
import { commandSchemaFor } from "../../modules/domain/operations/command-schema.mjs";

// The review candidate uses the exact proposed backend contracts.
function contract(code: "WF-04" | "WF-07") {
  return structuredClone(WORKFLOW_INPUT_SCHEMAS[code]) as JsonSchema;
}
function oldBookingContract(schema: JsonSchema): JsonSchema {
  const old = structuredClone(schema);
  if (Array.isArray(old.allOf))
    old.allOf = (old.allOf as JsonSchema[]).filter(
      (rule) => !JSON.stringify(rule).includes('"sourceId"'),
    );
  if (Array.isArray(old.allOf) && old.allOf.length === 0) delete old.allOf;
  for (const key of ["oneOf", "anyOf"])
    if (Array.isArray(old[key]))
      old[key] = (old[key] as JsonSchema[]).map(oldBookingContract);
  return old;
}
const visit = {
  networkId: "1",
  clientId: "2",
  branchId: "3",
  employeeId: "4",
  items: [{ serviceId: "5" }],
  startsAt: "2026-10-01T10:00:00Z",
};
test("new booking omits an old product selection while its stored request remains retryable", () => {
  const schema = contract("WF-04");
  const stored = { ...visit, sourceId: "6", items: [{ serviceId: "5", clientProductUnitId: "7" }] };
  const draft = requestToDraft(schema, stored, "UTC", "WF-04");
  const built = buildRequest(schema, draft, "UTC", "WF-04");
  assert.deepEqual(built.errors, {});
  assert.deepEqual(built.request.items, [{ serviceId: "5" }]);
  assert.equal(validStoredRequest(schema, stored), true);
  assert.equal(stored.items[0].clientProductUnitId, "7");
});
for (const code of ["WF-04", "WF-07"] as const)
  test(`${code} requires a chosen source only when there is no explicit lead`, () => {
    const sample =
        code === "WF-04"
          ? visit
          : { ...visit, startsAt: undefined, startsAtList: [visit.startsAt] },
      schema = contract(code);
    const draft = requestToDraft(schema, sample, "UTC", code);
    assert.ok(buildRequest(schema, draft, "UTC", code).errors.sourceId);
    assert.deepEqual(
      buildRequest(schema, { ...draft, sourceId: "6" }, "UTC", code).errors,
      {},
    );
    assert.deepEqual(
      buildRequest(schema, { ...draft, leadId: "7" }, "UTC", code).errors,
      {},
    );
    assert.equal(
      effectiveSchema(schema, draft).required?.includes("sourceId"),
      true,
    );
    assert.equal(
      effectiveSchema(schema, { ...draft, leadId: "7" }).required?.includes(
        "sourceId",
      ),
      false,
    );
    const old = oldBookingContract(schema);
    assert.deepEqual(buildRequest(old, draft, "UTC", code).errors, {});
    assert.equal(
      initialRequest(code, "1", "3", { clientId: "2", first_source_id: "99" })
        .sourceId,
      undefined,
    );
  });
test("work intervals do not ask for a source; ordinary lead picker is scoped and disabled before client and branch selection", () => {
  const schema = contract("WF-04"),
    interval = {
      networkId: "1",
      mode: "work_interval",
      branchId: "3",
      employeeId: "4",
      startsAt: "2026-10-01T10:00:00",
      endsAt: "2026-10-01T11:00:00",
      kind: "work",
    };
  assert.deepEqual(buildRequest(schema, interval, "UTC", "WF-04").errors, {});
  const controls: ReferenceControlProps[] = [];
  const Reference = (props: ReferenceControlProps) => {
    controls.push(props);
    return createElement(
      "button",
      { disabled: props.disabled, "aria-label": props.label },
      props.label,
    );
  };
  for (const draft of [{ clientId: "2", branchId: "3" }, {}]) {
    controls.length = 0;
    const html = renderToStaticMarkup(
      createElement(SchemaFields, {
        schema,
        value: draft,
        onChange: () => {},
        layout: "primary",
        environment: {
          code: "WF-04",
          root: draft,
          timeZone: "UTC",
          errors: {},
          Reference,
        },
      }),
    );
    const lead = controls.find((control) => control.module === "leads")!;
    assert.ok(lead);
    if ("clientId" in draft)
      assert.deepEqual(lead.filters, {
        "filter.client_id": "2",
      });
    else assert.equal(lead.disabled, true);
    assert.match(html, /Источник новой сделки/);
  }
});
test("changing booking client clears its deal while changing branch keeps it", () => {
  const before = {
    clientId: "2",
    branchId: "3",
    leadId: "7",
    sourceId: "6",
    note: "keep",
  };
  for (const code of ["WF-04", "WF-07"]) {
    for (const change of [
      { clientId: "8" },
      { leadId: "" },
    ]) {
      const next = bookingDraftChange(code, before, { ...before, ...change });
      assert.equal(next.leadId, undefined);
      assert.equal(next.sourceId, undefined);
      assert.equal(next.note, "keep");
    }
    assert.deepEqual(
      bookingDraftChange(code, before, { ...before, branchId: "9" }),
      { ...before, branchId: "9" },
    );
    assert.deepEqual(
      bookingDraftChange(code, before, { ...before, note: "changed" }),
      { ...before, note: "changed" },
    );
    assert.equal(
      bookingDraftChange(
        code,
        { clientId: "2", sourceId: "6" },
        { clientId: "8", sourceId: "6" },
      ).sourceId,
      "6",
    );
  }
  assert.deepEqual(
    bookingDraftChange("WF-08", before, { ...before, clientId: "8" }),
    { ...before, clientId: "8" },
  );
});

test("a new deal keeps the branch empty unless it is explicitly selected", () => {
  const schema = WORKFLOW_INPUT_SCHEMAS["WF-02"] as JsonSchema;
  const initial = initialRequest("WF-02", "1", "3", {
    clientId: "2",
    sourceId: "6",
  });
  const draft = requestToDraft(schema, initial, "UTC", "WF-02");
  const empty = buildRequest(schema, draft, "UTC", "WF-02");
  assert.deepEqual(empty.errors, {});
  assert.equal(empty.request.branchId, undefined);
  const assigned = buildRequest(
    schema,
    { ...draft, branchId: "4" },
    "UTC",
    "WF-02",
  );
  assert.deepEqual(assigned.errors, {});
  assert.equal(assigned.request.branchId, "4");
});

test("booking clears a selected product unit when its client, branch, time or service changes", () => {
  const before = {
    clientId: "2",
    branchId: "3",
    items: [{ serviceId: "4", clientProductUnitId: "5" }],
  };
  for (const change of [
    { clientId: "8" },
    { branchId: "9" },
    { startsAt: "2026-10-01T10:00:00" },
    { items: [{ serviceId: "7", clientProductUnitId: "5" }] },
  ]) {
    const next = bookingDraftChange("WF-04", before, {
      ...before,
      ...change,
    });
    assert.equal(
      (next.items as typeof before.items)[0].clientProductUnitId,
      undefined,
    );
  }
  assert.deepEqual(bookingDraftChange("WF-04", before, before), before);
});

for (const caller of [
  "calendar",
  "client-card",
  "calendar-client-card",
  "lead-card",
  "lead-board",
  "generic-lead-card",
  "generic-client-card",
  "settings-visit",
  "settings-series",
] as const)
  test(`${caller} initial values remain compatible with the actual projected booking contract`, () => {
    const lead = {
      recordID: "7",
      client_id: "2",
      branch_id: "3",
      source_id: "6",
      preferred_service_id: "5",
      revision: 1,
    };
    const explicitLead = [
      "lead-card",
      "lead-board",
      "generic-lead-card",
    ].includes(caller);
    const code = caller === "settings-series" ? "WF-07" : "WF-04";
    const initial =
      caller === "calendar"
        ? { branchId: "3", employeeId: "4", startsAt: visit.startsAt }
        : caller === "generic-lead-card"
          ? contextualRequest("leads", lead)
          : caller === "generic-client-card"
            ? contextualRequest("clients", {
                recordID: "2",
                revision: 1,
                first_source_id: "99",
              })
            : explicitLead
              ? {
                  clientId: lead.client_id,
                  branchId: lead.branch_id,
                  leadId: lead.recordID,
                  sourceId: lead.source_id,
                  items: [
                    { serviceId: lead.preferred_service_id, quantity: "1" },
                  ],
                }
              : caller === "settings-series" || caller === "settings-visit"
                ? {}
                : { clientId: "2" };
    const projected = commandSchemaFor(
      { superuser: false, access: { operations: [] } },
      code,
      contract(code),
    ) as JsonSchema;
    const seeded = initialRequest(code, "1", "3", initial);
    const completed = {
      ...visit,
      ...seeded,
      items: [{ serviceId: "5" }],
      ...(code === "WF-07"
        ? { startsAt: undefined, startsAtList: [visit.startsAt] }
        : {}),
    };
    const draft = requestToDraft(projected, completed, "UTC", code);
    const first = buildRequest(projected, draft, "UTC", code);
    if (explicitLead) {
      assert.deepEqual(first.errors, {});
      assert.equal(first.request.leadId, "7");
    } else {
      assert.equal(seeded.sourceId, undefined);
      assert.equal(seeded.leadId, undefined);
      assert.ok(first.errors.sourceId);
      const result = buildRequest(
        projected,
        { ...draft, sourceId: "6" },
        "UTC",
        code,
      );
      assert.deepEqual(result.errors, {});
      assert.equal(result.request.sourceId, "6");
      assert.equal(result.request.leadId, undefined);
    }
    assert.equal(projected.properties?.mode, undefined);
  });
