import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTaskRequest,
  draftFromTask,
  taskAssigneeBranches,
  toInstant,
  type TaskDraft,
} from "./task-request";
import { Temporal } from "@js-temporal/polyfill";
import type { RecordData } from "@/lib/types";
import type { TaskRecord } from "./task-utils";

const workspace = {
  networkId: "10",
  timeZone: "Europe/Moscow",
};
const draft = (values: Partial<TaskDraft> = {}): TaskDraft => ({
  title: "Позвонить клиенту",
  dueAt: "2026-09-14T12:30",
  assignedTo: "77",
  assigneeEmployeeId: "99",
  done: false,
  leadId: "",
  clientId: "",
  ...values,
});
const record = (values: Partial<TaskRecord> = {}): TaskRecord => ({
  recordID: "55",
  module: "sales_tasks",
  revision: 4,
  client_id: "31",
  lead_id: "32",
  title: "Старая задача",
  due_at: "2026-09-13T09:00:00.000Z",
  ...values,
});

test("create sends a lead relation and lets the server derive client and branch", () => {
  const result = buildTaskRequest(
    draft({ leadId: "32", clientId: "31", branchId: "20" }),
    undefined,
    undefined,
    workspace,
  );
  assert.deepEqual(result.errors, {});
  assert.deepEqual(result.request, {
    networkId: "10",
    mode: "task_save",
    leadId: "32",
    title: "Позвонить клиенту",
    dueAt: "2026-09-14T09:30:00Z",
    assignedTo: "77",
  });
});

test("client create includes branch context, while update sends task revision and patches completion", () => {
  const created = buildTaskRequest(
    draft({ clientId: "31", branchId: "20" }),
    undefined,
    undefined,
    workspace,
  );
  assert.equal(created.request?.clientId, "31");
  assert.equal(created.request?.branchId, "20");

  const updated = buildTaskRequest(
    draft({ title: "", dueAt: "", assignedTo: "", done: true }),
    record(),
    record({ revision: 8 }),
    workspace,
  );
  assert.deepEqual(updated.errors, { title: "Укажите название задачи" });

  const saved = buildTaskRequest(
    draft({ dueAt: "", assignedTo: "", done: true }),
    record(),
    record({ revision: 8 }),
    workspace,
  );
  assert.deepEqual(saved.request, {
    networkId: "10",
    mode: "task_save",
    taskId: "55",
    expectedRevision: 8,
    title: "Позвонить клиенту",
    dueAt: null,
    assignedTo: null,
    done: true,
  });
});

test("create validates a relation and rejects a DST gap before sending WF-13", () => {
  const missingRelation = buildTaskRequest(
    draft(),
    undefined,
    undefined,
    workspace,
  );
  assert.equal(missingRelation.request, undefined);
  assert.equal(missingRelation.errors.relation, "Укажите сделку или клиента");
  assert.equal(
    toInstant("2026-03-29T02:30", "Europe/Moscow"),
    "2026-03-28T23:30:00Z",
  );
  const moscowGap = toInstant("2026-03-29T02:30", "Europe/Berlin");
  assert.equal(moscowGap, undefined);
});

test("draft conversion keeps existing linked request IDs", () => {
  assert.deepEqual(
    draftFromTask(record(), undefined, "Europe/Moscow"),
    draft({
      title: "Старая задача",
      dueAt: "2026-09-13T12:00",
      assignedTo: "",
      assigneeEmployeeId: "",
      branchId: undefined,
      leadId: "32",
      clientId: "31",
    }),
  );
});

test("creation defaults to the page branch and needs a branch or explicit network selection", () => {
  assert.equal(
    draftFromTask(
      undefined,
      { clientId: "31", branchId: "20" },
      workspace.timeZone,
    ).branchId,
    "20",
  );
  const clientTask = draft({ clientId: "31" });
  assert.deepEqual(
    buildTaskRequest(clientTask, undefined, undefined, workspace).errors,
    { branchId: "Выберите филиал или всю сеть" },
  );
  const networkTask = buildTaskRequest(
    { ...clientTask, branchId: null },
    undefined,
    undefined,
    workspace,
  );
  assert.equal(networkTask.request?.clientId, "31");
  assert.equal(networkTask.request?.assignedTo, "77");
  assert.equal(Object.hasOwn(networkTask.request!, "branchId"), false);
});

test("edits a legacy client task in place only after an explicit branch choice", () => {
  const legacy = record({ lead_id: null, branch_id: null, assigned_to: "77" });
  assert.equal(
    draftFromTask(legacy, { branchId: "20" }, workspace.timeZone).branchId,
    undefined,
  );
  assert.equal(
    buildTaskRequest(draft(), legacy, legacy, workspace).request?.branchId,
    undefined,
  );
  const repaired = buildTaskRequest(
    draft({ branchId: "20" }),
    legacy,
    record({
      lead_id: null,
      branch_id: null,
      revision: 8,
    }),
    workspace,
  );
  assert.deepEqual(repaired.request, {
    networkId: "10",
    mode: "task_save",
    taskId: "55",
    expectedRevision: 8,
    title: "Позвонить клиенту",
    dueAt: "2026-09-14T09:30:00Z",
    assignedTo: "77",
    done: false,
    branchId: "20",
  });
  assert.equal(
    buildTaskRequest(draft({ branchId: "20" }), record(), record(), workspace)
      .request?.branchId,
    undefined,
  );
  const alreadyScoped = { ...legacy, branch_id: "21", revision: 9 };
  assert.equal(
    buildTaskRequest(
      draft({ branchId: "20" }),
      legacy,
      alreadyScoped,
      workspace,
    ).request?.branchId,
    undefined,
  );
  const withDueTime = { ...legacy, due_at: "2026-09-13T09:00:47.000Z" };
  const withSameDeadline = buildTaskRequest(
    {
      ...draftFromTask(withDueTime, undefined, workspace.timeZone),
      branchId: "20",
    },
    withDueTime,
    withDueTime,
    workspace,
  );
  assert.equal(withSameDeadline.request?.dueAt, withDueTime.due_at);
});

test("assignee branch options respect the employee record ID, scope and the local validity day", () => {
  const branch = (recordID: string, timezone: string): RecordData => ({
    recordID,
    timezone,
    module: "branches",
    revision: 1,
  });
  const assignment = (
    recordID: string,
    branch_id: string,
    values: Record<string, unknown> = {},
  ): RecordData => ({
    recordID,
    branch_id,
    module: "employee_branches",
    revision: 1,
    employee_id: "99",
    active: true,
    valid_from: "2026-09-14",
    valid_to: "2026-09-14",
    ...values,
  });
  const branches = [branch("20", "Europe/Moscow"), branch("21", "UTC")];
  const now = Temporal.Instant.from("2026-09-13T22:00:00Z");
  const assignments = [
    assignment("51", "20"),
    assignment("52", "20"),
    assignment("53", "21"),
    assignment("54", "21", { active: false, valid_from: "2020-01-01" }),
    assignment("55", "21", { employee_id: "77", valid_from: "2020-01-01" }),
    assignment("56", "22", { valid_from: "2020-01-01" }),
  ];
  assert.deepEqual(
    taskAssigneeBranches(branches, assignments, "99", now),
    branches.slice(0, 1),
  );
  assignments.push(assignment("57", "21", { valid_from: "2020-01-01" }));
  assert.deepEqual(
    taskAssigneeBranches(branches, assignments, "99", now),
    branches,
  );
});
