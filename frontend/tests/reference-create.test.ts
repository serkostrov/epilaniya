import test from "node:test";
import assert from "node:assert/strict";
import {
  clientFromOutcome,
  createdReferenceRecord,
  referenceConfigCreate,
  referenceCreateScope,
  type ReferenceCreateContext,
} from "../src/features/records/reference-create";
import type { ModuleDefinition } from "@/lib/types";
import {
  recordCreateContext,
  recordEditorBranch,
  recordEditorStorageKey,
  RecordSaveSession,
} from "@/features/records/record-save-session";

const client = {
  recordID: "123456789012345678",
  module: "clients",
  network_id: "100",
  revision: 1,
  active: true,
  full_name: "Тестовый клиент",
};
const context = {
  userId: "operator-1",
  networkId: "100",
  branchId: "branch-1",
  module: "clients",
  filters: { "filter.active": "true" },
};
const scope = referenceCreateScope(context);
const started = {
  scope,
  selectedValue: "",
  module: context.module,
  networkId: context.networkId,
  filters: context.filters,
};

test("WF-01 result selects the confirmed client directly", () => {
  const outcome = {
    ok: true,
    workflow: "WF-01",
    result: { client },
  };
  assert.equal(
    createdReferenceRecord(clientFromOutcome(outcome), started, {
      scope,
      selectedValue: "",
    })?.recordID,
    client.recordID,
  );
  assert.equal(clientFromOutcome({ ...outcome, workflow: "WF-02" }), null);
  assert.equal(clientFromOutcome({ ...outcome, ok: false }), null);
});

test("direct configuration POST result selects only its own filtered record", () => {
  const config = {
    recordID: "987654321098765432",
    module: "services",
    network_id: "100",
    revision: 1,
    active: true,
  };
  const configScope = referenceCreateScope({ ...context, module: "services" });
  const configStart = { ...started, scope: configScope, module: "services" };
  assert.equal(
    createdReferenceRecord(config, configStart, {
      scope: configScope,
      selectedValue: "",
    })?.recordID,
    config.recordID,
  );
  assert.equal(
    createdReferenceRecord({ ...config, active: false }, configStart, {
      scope: configScope,
      selectedValue: "",
    }),
    null,
  );
  assert.equal(
    createdReferenceRecord({ ...config, network_id: "200" }, configStart, {
      scope: configScope,
      selectedValue: "",
    }),
    null,
  );
  assert.equal(
    createdReferenceRecord({ ...config, recordID: "bad-id" }, configStart, {
      scope: configScope,
      selectedValue: "",
    }),
    null,
  );
});

test("late creation cannot select in another actor, network, branch, filter or field value", () => {
  const changedContexts = [
    { userId: "operator-2" },
    { networkId: "200" },
    { branchId: "branch-2" },
    { module: "leads" },
    { filters: { "filter.active": "false" } },
  ];
  for (const change of changedContexts) {
    const changedScope = referenceCreateScope({ ...context, ...change });
    assert.notEqual(changedScope, scope);
    assert.equal(
      createdReferenceRecord(client, started, {
        scope: changedScope,
        selectedValue: "",
      }),
      null,
    );
  }
  assert.equal(
    createdReferenceRecord(client, started, {
      scope,
      selectedValue: "another-client",
    }),
    null,
  );
});

const categoryModule = {
  handle: "visit_categories",
  label: "Категории записей",
  writeMode: "config",
  fields: [
    {
      name: "branch_id",
      logical_type: "R:branches",
      reference: "branches",
      read_only: true,
    },
    {
      name: "network_id",
      logical_type: "R:networks",
      reference: "networks",
      read_only: true,
    },
    { name: "active", logical_type: "B" },
    { name: "name", logical_type: "S" },
  ],
} as ModuleDefinition;
const categoryFilters = { "filter.branch_id": "10", "filter.active": "true" };

test("nested category creation uses the visit branch even with all branches or another global branch selected", async () => {
  const config = referenceConfigCreate(categoryModule, categoryFilters, [
    "10",
    "11",
  ]);
  assert.deepEqual(config, { initial: { active: true }, createBranchId: "10" });
  const row = {
    recordID: "60",
    revision: 1,
    module: "visit_categories",
    network_id: "100",
    branch_id: "10",
    active: true,
    code: "test",
    name: "TEST Категория",
  };
  let storageKey: string | undefined;
  for (const globalBranch of ["", "11"]) {
    const branchId = recordEditorBranch({
      module: categoryModule.handle,
      workspaceBranchId: globalBranch,
      createBranchId: config!.createBranchId,
      allowedBranchIds: ["10", "11"],
    });
    assert.equal(branchId, "10");
    const editor = {
      userId: "7",
      networkId: "100",
      module: categoryModule.handle,
      branchId: branchId!,
    };
    assert.deepEqual(recordCreateContext(editor), { branchId: "10" });
    if (storageKey) assert.equal(recordEditorStorageKey(editor), storageKey);
    storageKey = recordEditorStorageKey(editor);
    const session = new RecordSaveSession(
      editor,
      async (module, network, values, current, createContext) => {
        assert.equal(module, "visit_categories");
        assert.equal(network, "100");
        assert.equal(current, undefined);
        assert.deepEqual(values, {
          active: true,
          name: row.name,
          code: row.code,
        });
        assert.equal(Object.hasOwn(values, "branch_id"), false);
        assert.deepEqual(createContext, { branchId: "10" });
        return row;
      },
      async () => row,
    );
    const result = await session.submit({
      ...config!.initial,
      name: row.name,
      code: row.code,
    });
    assert.ok("saved" in result);
    const scope = referenceCreateScope({
      ...context,
      module: categoryModule.handle,
      branchId: globalBranch,
      filters: categoryFilters,
    });
    const started: ReferenceCreateContext = {
      scope,
      selectedValue: "",
      module: categoryModule.handle,
      networkId: "100",
      filters: categoryFilters,
      createBranchId: config!.createBranchId,
    };
    assert.equal(
      createdReferenceRecord(row, started, { scope, selectedValue: "" })
        ?.recordID,
      "60",
    );
    assert.equal(
      createdReferenceRecord({ ...row, branch_id: "11" }, started, {
        scope,
        selectedValue: "",
      }),
      null,
    );
    assert.equal(
      createdReferenceRecord(
        row,
        { ...started, createBranchId: "11" },
        { scope, selectedValue: "" },
      ),
      null,
    );
    for (const changed of [
      {
        ...context,
        module: categoryModule.handle,
        branchId: globalBranch,
        filters: { ...categoryFilters, "filter.branch_id": "11" },
      },
      {
        ...context,
        module: categoryModule.handle,
        branchId: globalBranch === "" ? "11" : "",
        filters: categoryFilters,
      },
      {
        ...context,
        module: categoryModule.handle,
        userId: "operator-2",
        branchId: globalBranch,
        filters: categoryFilters,
      },
      {
        ...context,
        module: categoryModule.handle,
        networkId: "200",
        branchId: globalBranch,
        filters: categoryFilters,
      },
    ])
      assert.equal(
        createdReferenceRecord(row, started, {
          scope: referenceCreateScope(changed),
          selectedValue: "",
        }),
        null,
      );
  }
});

test("only the validated readonly visit-category branch becomes create context", () => {
  for (const filters of [
    { "filter.active": "true" },
    { ...categoryFilters, "filter.branch_id": "" },
    { ...categoryFilters, "filter.branch_id": "12" },
    { ...categoryFilters, "filter.network_id": "100" },
    { ...categoryFilters, "filter.version": "1" },
    { ...categoryFilters, q: "test" },
  ])
    assert.equal(
      referenceConfigCreate(categoryModule, filters, ["10", "11"]),
      null,
    );
  for (const id of ["0", "01", "9223372036854775808", "10/other"])
    assert.equal(
      referenceConfigCreate(
        categoryModule,
        { ...categoryFilters, "filter.branch_id": id },
        [id],
      ),
      null,
    );
  assert.equal(
    referenceConfigCreate(
      { ...categoryModule, handle: "other_categories" },
      categoryFilters,
      ["10"],
    ),
    null,
  );
  assert.equal(
    referenceConfigCreate(
      {
        ...categoryModule,
        fields: categoryModule.fields.map((field) =>
          field.name === "active" ? { ...field, read_only: true } : field,
        ),
      },
      categoryFilters,
      ["10"],
    ),
    null,
  );
  assert.deepEqual(
    referenceConfigCreate(
      { ...categoryModule, handle: "services" },
      { "filter.active": "true" },
      [],
    ),
    { initial: { active: true } },
  );
  assert.equal(
    recordEditorBranch({
      module: "visit_categories",
      workspaceBranchId: "10",
      createBranchId: "11",
      allowedBranchIds: ["10"],
    }),
    null,
  );
  assert.equal(
    recordEditorBranch({
      module: "services",
      workspaceBranchId: "10",
      createBranchId: "10",
      allowedBranchIds: ["10"],
    }),
    null,
  );
  const current = {
    recordID: "60",
    revision: 1,
    module: "visit_categories",
    network_id: "100",
    branch_id: "10",
  };
  assert.equal(
    recordEditorBranch({
      module: "visit_categories",
      current,
      workspaceBranchId: "11",
      allowedBranchIds: ["10", "11"],
    }),
    "10",
  );
  assert.equal(
    recordEditorBranch({
      module: "visit_categories",
      current,
      workspaceBranchId: "11",
      createBranchId: "11",
      allowedBranchIds: ["10", "11"],
    }),
    null,
  );
});
