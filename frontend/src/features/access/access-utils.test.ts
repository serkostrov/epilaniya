import assert from "node:assert/strict";
import test from "node:test";
import {
  accessChange,
  clonePermissions,
  emptyPermissions,
  isAccessConflict,
  roleDraft,
  toggleString,
  type AccessCatalog,
} from "./access-utils";

const catalog: AccessCatalog = {
  actions: [
    { code: "WF-01", label: "Клиенты", group: "CRM" },
    { code: "WF-29", label: "Доступ", group: "Настройки" },
  ],
  modules: [
    { handle: "clients", label: "Клиенты", editable: true },
    { handle: "audit_log", label: "Аудит", editable: false },
  ],
  operations: [{ key: "personal_discount", label: "Скидка" }],
};

test("новая роль начинает с пустых разрешений и трёх значений actions", () => {
  const permissions = emptyPermissions(catalog);
  assert.deepEqual(permissions.actions, {
    "WF-01": "inherit",
    "WF-29": "inherit",
  });
  assert.deepEqual(permissions.readableModules, []);
  assert.deepEqual(permissions.editableModules, []);
  assert.deepEqual(permissions.operations, []);
  assert.equal(permissions.allBranches, false);
  assert.equal(permissions.ownEmployeeOnly, false);
  assert.equal(permissions.allEmployees, false);
});

test("копирование роли сохраняет массивы и не мутирует вход", () => {
  const source = {
    actions: { "WF-01": "allow" as const, unknown: "deny" as const },
    readableModules: ["clients", "missing"],
    editableModules: ["clients", "missing"],
    operations: ["personal_discount", "missing"],
    allBranches: true,
    ownEmployeeOnly: false,
    allEmployees: true,
  };
  const draft = roleDraft(
    {
      roleID: "role-1",
      handle: "manager",
      name: "Менеджер",
      version: 2,
      protected: false,
      permissions: source,
    },
    catalog,
  );
  assert.deepEqual(draft.permissions.actions, {
    "WF-01": "allow",
    "WF-29": "inherit",
  });
  assert.deepEqual(draft.permissions.readableModules, ["clients", "missing"]);
  assert.notEqual(draft.permissions, source);
  assert.deepEqual(toggleString(["clients"], "clients", false), []);
  assert.deepEqual(toggleString([], "clients", true), ["clients"]);
});

test("статус операции читается и из ActionOutcome.result, и из прямого ответа", () => {
  assert.deepEqual(
    accessChange({
      ok: true,
      result: { changeId: "change-1", state: "pending" },
    }),
    {
      changeId: "change-1",
      state: "pending",
      result: undefined,
      error: undefined,
    },
  );
  assert.equal(
    accessChange({ changeId: "change-2", state: "applied" })?.state,
    "applied",
  );
  assert.equal(accessChange({ ok: true, result: { state: "pending" } }), null);
});

test("конфликт версии определяется по HTTP 409 и коду ответа", () => {
  assert.equal(isAccessConflict({ status: 409, code: "SERVER_ERROR" }), true);
  assert.equal(
    isAccessConflict({ status: 422, code: "REVISION_CONFLICT" }),
    true,
  );
  assert.equal(
    isAccessConflict({ status: 422, code: "INVALID_ACCESS" }),
    false,
  );
});
