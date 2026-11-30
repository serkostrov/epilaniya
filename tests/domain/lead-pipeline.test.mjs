import test from "node:test";
import assert from "node:assert/strict";
import {
  readLeadPipeline,
  saveLeadPipeline,
} from "../../modules/domain/crm/lead-pipeline.mjs";

class FakeTx {
  constructor() {
    this.networkId = "10";
    this.actorId = "7";
    this.operationId = "op-1";
    this.sequence = 100;
    this.registry = { namespaceID: "10" };
    this.rows = new Map();
    this.locks = [];
    this.audits = [];
    this.roleRows = [
      {
        roleID: "1",
        handle: "epilaniya-manager",
        name: "Управляющая",
        meta: {},
        namespace: "10",
      },
      {
        roleID: "2",
        handle: "epilaniya-administrator",
        name: "Администратор",
        meta: {},
        namespace: "10",
      },
      {
        roleID: "3",
        handle: "epilaniya-system",
        name: "Система",
        meta: {},
        namespace: "10",
      },
      {
        roleID: "4",
        handle: "other-role",
        name: "Другая сеть",
        meta: {},
        namespace: "11",
      },
    ];
  }
  async lock(key) {
    this.locks.push(String(key));
  }
  async query(sql, args = []) {
    if (sql.includes("FROM roles r")) return { rows: this.roleRows };
    throw new Error(`Unexpected query: ${sql}`);
  }
  async id() {
    return String(++this.sequence);
  }
  async get(module, id, options = {}) {
    const row = this.rows.get(`${module}/${id}`);
    if (!row && !options.optional)
      throw Object.assign(new Error(`Missing ${module}/${id}`), {
        code: "NOT_FOUND",
      });
    return row ? structuredClone(row) : null;
  }
  async list(module, { where = {}, limit = 1000 } = {}) {
    return [...this.rows.values()]
      .filter(
        (row) =>
          row.module === module &&
          Object.entries(where).every(
            ([key, value]) => String(row[key]) === String(value),
          ),
      )
      .slice(0, limit)
      .map((row) => structuredClone(row));
  }
  async create(module, data, options = {}) {
    const row = {
      recordID: String(options.id ?? (await this.id())),
      revision: 1,
      network_id: this.networkId,
      module,
      ...structuredClone(data),
    };
    this.rows.set(`${module}/${row.recordID}`, row);
    return structuredClone(row);
  }
  async update(module, id, patch, options = {}) {
    const old = await this.get(module, id);
    if (
      options.expectedRevision !== undefined &&
      options.expectedRevision !== null
    )
      assert.equal(Number(options.expectedRevision), old.revision);
    const row = {
      ...old,
      ...structuredClone(patch),
      revision: old.revision + 1,
    };
    this.rows.set(`${module}/${id}`, row);
    if (options.audit) await this.audit(module, id, "update", old, row);
    return structuredClone(row);
  }
  async audit(module, id, action, before, after) {
    this.audits.push({ module, id, action, before, after });
  }
}

const actor = {
  id: "7",
  networkId: "10",
  roles: ["epilaniya-manager"],
  roleIds: ["1"],
  branches: ["20"],
  superuser: false,
  allowedActions: ["WF-24"],
};

async function fixture() {
  const tx = new FakeTx();
  await tx.create(
    "lifecycle_states",
    {
      entity_kind: "lead",
      code: "new",
      name: "Новая",
      color: "#111",
      sort_order: "1",
      is_initial: true,
      is_terminal: false,
      occupies_slot: false,
      counts_as_attended: false,
      active: true,
    },
    { id: "60" },
  );
  await tx.create(
    "lifecycle_states",
    {
      entity_kind: "lead",
      code: "contacted",
      name: "На связи",
      color: "#222",
      sort_order: "2",
      is_initial: false,
      is_terminal: false,
      occupies_slot: false,
      counts_as_attended: false,
      active: true,
    },
    { id: "61" },
  );
  await tx.create(
    "lifecycle_states",
    {
      entity_kind: "lead",
      code: "closed",
      name: "Закрыта",
      color: "#333",
      sort_order: "3",
      is_initial: false,
      is_terminal: true,
      occupies_slot: false,
      counts_as_attended: false,
      active: true,
    },
    { id: "62" },
  );
  await tx.create(
    "lifecycle_transitions",
    {
      entity_kind: "lead",
      from_state_id: "60",
      to_state_id: "61",
      action_code: "legacy_move",
      allowed_role_ids_json: ["1"],
      conditions_json: [{ field: "note", op: "required" }],
      effect_codes_json: ["touch"],
      active: true,
    },
    { id: "70" },
  );
  await tx.create(
    "lifecycle_transitions",
    {
      entity_kind: "lead",
      name: "Закрыть заявку",
      from_state_id: "61",
      to_state_id: "62",
      action_code: "close",
      allowed_role_ids_json: ["1", "2"],
      conditions_json: [{ field: "reason", op: "equals", value: "ok" }],
      effect_codes_json: [{ kind: "preserve", value: "x" }],
      active: true,
    },
    { id: "71" },
  );
  return tx;
}

function stage(recordID, code, name, extra = {}) {
  return {
    ...(recordID === undefined ? {} : { recordID }),
    code,
    name,
    color: "#999",
    sortOrder: "1",
    isInitial: false,
    isTerminal: false,
    occupiesSlot: false,
    countsAsAttended: false,
    active: true,
    ...extra,
  };
}

test("lead pipeline read returns a digest snapshot and human role catalog", async () => {
  const tx = await fixture();
  const pipeline = await readLeadPipeline(tx, actor);
  assert.equal(pipeline.stages.length, 3);
  assert.deepEqual(
    pipeline.stages.map((stage) => stage.code),
    ["new", "contacted", "closed"],
  );
  assert.deepEqual(
    pipeline.roles.map((role) => role.handle),
    ["epilaniya-manager", "epilaniya-administrator"],
  );
  assert.equal(pipeline.transitions[0].actionCode, "legacy_move");
  assert.deepEqual(pipeline.transitions[0].conditions, [
    { field: "note", op: "required" },
  ]);
  assert.equal(pipeline.transitions[0].name, undefined);
  assert.equal(pipeline.transitions[1].name, "Закрыть заявку");
  assert.match(pipeline.version, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(pipeline).includes("epilaniya-system"));
});

test("transition name is optional for legacy rows and rejects blank overrides", async () => {
  const tx = await fixture();
  const before = await readLeadPipeline(tx, actor);
  const named = await saveLeadPipeline(tx, actor, {
    networkId: "10",
    expectedVersion: before.version,
    stages: before.stages,
    transitions: before.transitions.map((item) =>
      item.recordID === "70" ? { ...item, name: "Связаться с клиентом" } : item,
    ),
  });
  assert.equal(
    named.pipeline.transitions.find((item) => item.recordID === "70").name,
    "Связаться с клиентом",
  );
  assert.equal(
    (await tx.get("lifecycle_transitions", "70")).name,
    "Связаться с клиентом",
  );

  const fresh = await fixture();
  const current = await readLeadPipeline(fresh, actor);
  await assert.rejects(
    () =>
      saveLeadPipeline(fresh, actor, {
        networkId: "10",
        expectedVersion: current.version,
        stages: current.stages,
        transitions: current.transitions.map((item) =>
          item.recordID === "70" ? { ...item, name: "   " } : item,
        ),
      }),
    (error) => error.code === "TRANSITION_NAME_REQUIRED",
  );
  assert.equal(
    (await fresh.get("lifecycle_transitions", "70")).name,
    undefined,
  );
});

test("save preserves existing values, uses array order and creates code-based transition deterministically", async () => {
  const tx = await fixture();
  const before = await readLeadPipeline(tx, actor);
  const result = await saveLeadPipeline(tx, actor, {
    networkId: "10",
    expectedVersion: before.version,
    stages: [
      stage("60", "new", "Новая", {
        isInitial: true,
        color: "#abc",
        sortOrder: "900",
      }),
      stage("61", "contacted", "На связи", { color: "#222", sortOrder: "20" }),
      stage(undefined, "qualified", "Квалификация", { sortOrder: "3" }),
      stage("62", "closed", "Закрыта", { isTerminal: true, color: "#333" }),
    ],
    transitions: [
      {
        recordID: "70",
        fromStateId: "60",
        toStateId: "61",
        actionCode: "legacy_move",
        allowedRoleIds: ["1"],
        conditions: [{ field: "note", op: "required" }],
        effectCodes: ["touch"],
        active: true,
      },
      {
        recordID: "71",
        fromStateId: "61",
        toStateId: "62",
        actionCode: "close",
        allowedRoleIds: ["1", "2"],
        conditions: [{ field: "reason", op: "equals", value: "ok" }],
        effectCodes: [{ kind: "preserve", value: "x" }],
        active: true,
      },
      {
        fromStateId: "code:qualified",
        toStateId: "62",
        allowedRoleIds: [],
        conditions: [],
        effectCodes: [],
        active: true,
      },
    ],
  });
  const pipeline = result.pipeline;
  assert.deepEqual(
    pipeline.stages.map((stage) => stage.code),
    ["new", "contacted", "qualified", "closed"],
  );
  assert.deepEqual(
    pipeline.stages.map((stage) => stage.sortOrder),
    ["1", "2", "3", "4"],
  );
  assert.equal(pipeline.transitions[0].actionCode, "legacy_move");
  assert.deepEqual(
    pipeline.transitions.find((item) => item.recordID === "71").conditions,
    [{ field: "reason", op: "equals", value: "ok" }],
  );
  const generated = pipeline.transitions.find(
    (item) =>
      item.fromStateId ===
      pipeline.stages.find((stage) => stage.code === "qualified").recordID,
  );
  assert.equal(generated.actionCode, "lead_move_qualified_closed");
  assert.deepEqual(generated.allowedRoleIds, []);
  assert.equal(tx.locks.at(-1), "lead-pipeline:10");
  assert.ok(tx.audits.some((audit) => audit.module === "lifecycle_states"));
  assert.equal(
    tx.audits.filter(
      (audit) =>
        audit.module === "lifecycle_transitions" &&
        audit.action === "update" &&
        audit.id === "70",
    ).length,
    0,
  );
});

test("new lead stages cannot opt into attendance accounting flags", async () => {
  const tx = await fixture();
  const before = await readLeadPipeline(tx, actor);
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        networkId: "10",
        expectedVersion: before.version,
        stages: [
          ...before.stages,
          {
            ...stage(undefined, "qualified", "Квалификация"),
            occupiesSlot: true,
          },
        ],
        transitions: before.transitions,
      }),
    (error) => error.code === "NEW_STAGE_SLOT_FLAG_FORBIDDEN",
  );
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        networkId: "10",
        expectedVersion: before.version,
        stages: [
          ...before.stages,
          {
            ...stage(undefined, "qualified", "Квалификация"),
            countsAsAttended: true,
          },
        ],
        transitions: before.transitions,
      }),
    (error) => error.code === "NEW_STAGE_ATTENDANCE_FLAG_FORBIDDEN",
  );
});

test("save rejects stale version before changing records", async () => {
  const tx = await fixture();
  const before = await readLeadPipeline(tx, actor);
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        networkId: "10",
        expectedVersion: "0".repeat(64),
        stages: before.stages,
        transitions: before.transitions,
      }),
    (error) => error.code === "PIPELINE_VERSION_CONFLICT",
  );
  assert.deepEqual((await tx.get("lifecycle_states", "60")).name, "Новая");
});

test("save rejects two initial stages, terminal initial and unknown native IDs", async () => {
  const tx = await fixture();
  const before = await readLeadPipeline(tx, actor);
  const base = {
    networkId: "10",
    expectedVersion: before.version,
    stages: before.stages,
    transitions: before.transitions,
  };
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        ...base,
        stages: before.stages.map((stage) => ({
          ...stage,
          isInitial: stage.code !== "closed",
        })),
      }),
    (error) => error.code === "INITIAL_STATE_REQUIRED",
  );
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        ...base,
        stages: before.stages.map((stage) =>
          stage.code === "new" ? { ...stage, isTerminal: true } : stage,
        ),
      }),
    (error) => error.code === "INITIAL_TERMINAL_CONFLICT",
  );
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        ...base,
        stages: [
          ...before.stages,
          { ...stage(undefined, "extra", "Дополнительный") },
        ],
        transitions: [
          ...before.transitions,
          {
            fromStateId: "999",
            toStateId: "62",
            allowedRoleIds: ["1"],
            conditions: [],
            effectCodes: [],
          },
        ],
      }),
    (error) => error.code === "UNKNOWN_STAGE_ID",
  );
});

test("active stage with leads cannot be deactivated or omitted", async () => {
  const tx = await fixture();
  await tx.create(
    "leads",
    { client_id: "300", stage_id: "61", active: true },
    { id: "80" },
  );
  const before = await readLeadPipeline(tx, actor);
  const kept = before.stages.filter((stage) => stage.code !== "contacted");
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        networkId: "10",
        expectedVersion: before.version,
        stages: kept,
        transitions: before.transitions,
      }),
    (error) => error.code === "LEAD_STAGE_IN_USE",
  );
  const deactivated = before.stages.map((stage) =>
    stage.code === "contacted" ? { ...stage, active: false } : stage,
  );
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        networkId: "10",
        expectedVersion: before.version,
        stages: deactivated,
        transitions: before.transitions,
      }),
    (error) => error.code === "LEAD_STAGE_IN_USE",
  );
  assert.equal((await tx.get("lifecycle_states", "61")).active, true);
});

test("stage terminal flag cannot change while leads are on the stage", async () => {
  const tx = await fixture();
  await tx.create("leads", { client_id: "300", stage_id: "61" }, { id: "80" });
  const before = await readLeadPipeline(tx, actor);
  const terminal = before.stages.map((stage) =>
    stage.recordID === "61" ? { ...stage, isTerminal: true } : stage,
  );
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        networkId: "10",
        expectedVersion: before.version,
        stages: terminal,
        transitions: before.transitions,
      }),
    (error) => error.code === "LEAD_STAGE_IN_USE",
  );
  assert.equal((await tx.get("lifecycle_states", "61")).is_terminal, false);

  const reverse = await fixture();
  await reverse.update("lifecycle_states", "61", { is_terminal: true });
  await reverse.create(
    "leads",
    { client_id: "300", stage_id: "61" },
    { id: "80" },
  );
  const terminalBefore = await readLeadPipeline(reverse, actor);
  const reopened = terminalBefore.stages.map((stage) =>
    stage.recordID === "61" ? { ...stage, isTerminal: false } : stage,
  );
  await assert.rejects(
    () =>
      saveLeadPipeline(reverse, actor, {
        networkId: "10",
        expectedVersion: terminalBefore.version,
        stages: reopened,
        transitions: terminalBefore.transitions,
      }),
    (error) => error.code === "LEAD_STAGE_IN_USE",
  );
  assert.equal((await reverse.get("lifecycle_states", "61")).is_terminal, true);
});

test("new transition role IDs are restricted to human namespace roles", async () => {
  const tx = await fixture();
  const before = await readLeadPipeline(tx, actor);
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        networkId: "10",
        expectedVersion: before.version,
        stages: before.stages,
        transitions: [
          ...before.transitions,
          {
            fromStateId: "60",
            toStateId: "62",
            allowedRoleIds: ["3"],
            conditions: [],
            effectCodes: [],
          },
        ],
      }),
    (error) => error.code === "ROLE_NOT_ALLOWED",
  );
});

test("new transitions reject unsupported groups and effects, while historic effects stay immutable", async () => {
  const tx = await fixture();
  const before = await readLeadPipeline(tx, actor);
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        networkId: "10",
        expectedVersion: before.version,
        stages: before.stages,
        transitions: [
          ...before.transitions,
          {
            fromStateId: "60",
            toStateId: "62",
            allowedRoleIds: [],
            conditions: [{ all: [{ field: "note", op: "required" }] }],
            effectCodes: [],
          },
        ],
      }),
    (error) => error.code === "INVALID_TRANSITION_CONDITIONS",
  );
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        networkId: "10",
        expectedVersion: before.version,
        stages: before.stages,
        transitions: [
          ...before.transitions,
          {
            fromStateId: "60",
            toStateId: "62",
            allowedRoleIds: [],
            conditions: [],
            effectCodes: ["unsupported"],
          },
        ],
      }),
    (error) => error.code === "INVALID_TRANSITION_EFFECTS",
  );
  await assert.rejects(
    () =>
      saveLeadPipeline(tx, actor, {
        networkId: "10",
        expectedVersion: before.version,
        stages: before.stages,
        transitions: before.transitions.map((item) =>
          item.recordID === "71" ? { ...item, effectCodes: [] } : item,
        ),
      }),
    (error) => error.code === "TRANSITION_EFFECTS_IMMUTABLE",
  );
});


test('two pipelines preserve existing stage IDs and require an initial stage in each group',async()=>{
 const tx=await fixture();const current=await readLeadPipeline(tx,actor);
 const next=[...current.stages,{code:'primary_new',name:'Новая первичная',pipelineCode:'primary',pipelineName:'Первичная продажа',sourcePipelineId:'5298880',sourceStatusId:'47219212',isInitial:true,isTerminal:false,active:true}];
 const result=await saveLeadPipeline(tx,actor,{networkId:'10',mode:'lead_pipeline',expectedVersion:current.version,stages:next,transitions:current.transitions});
 const saved=await readLeadPipeline(tx,actor);
 assert.ok(saved.stages.some(stage=>stage.recordID==='60'&&stage.pipelineCode==='default'&&stage.isInitial));
 assert.equal(saved.stages.filter(stage=>stage.isInitial).length,2);
 const primary=saved.stages.find(stage=>stage.pipelineCode==='primary');assert.equal(primary.sourcePipelineId,'5298880');
 await assert.rejects(saveLeadPipeline(tx,actor,{networkId:'10',mode:'lead_pipeline',expectedVersion:saved.version,stages:saved.stages.map(stage=>stage.pipelineCode==='primary'?{...stage,isInitial:false}:stage),transitions:saved.transitions}),{code:'INITIAL_STATE_REQUIRED'});
});

test('configured human transition cannot cross a pipeline',async()=>{
 const tx=await fixture();const current=await readLeadPipeline(tx,actor);
 const newStage={code:'primary_new',name:'Первичная',pipelineCode:'primary',pipelineName:'Первичная продажа',isInitial:true,isTerminal:false,active:true};
 await assert.rejects(saveLeadPipeline(tx,actor,{networkId:'10',mode:'lead_pipeline',expectedVersion:current.version,stages:[...current.stages,newStage],transitions:[...current.transitions,{fromStateId:'60',toStateId:'code:primary_new',name:'Перевести',allowedRoleIds:['1'],conditions:[],effectCodes:[],active:true}]}),{code:'LEAD_PIPELINE_MISMATCH'});
});
