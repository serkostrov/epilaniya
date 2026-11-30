#!/usr/bin/env python3
"""Scoped native publication of the two YCLIENTS source ledgers and WF-39.

The default preflight is read-only. Apply requires pinned source/target hashes,
an exact private backup reference, and a fresh preflight digest. No source rows
or spendable client balances are created here. Run on the target host only.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts/config"))
sys.path.insert(0, str(ROOT))
import common  # noqa: E402
import generate  # noqa: E402
from scripts.migration import provision_amocrm_budget as native_guard  # noqa: E402
from scripts.migration.yclients import provision_legacy_correction as native_compare  # noqa: E402
from scripts.runtime.runtime import PG_BIN  # noqa: E402

HANDLES = ("source_client_account_events", "source_client_account_snapshots")
CODE = "WF-39"
BACKUPS = ROOT / ".runtime/backups"
TEMPLATE = Path(__file__).with_name("yclients-deposit-native-template.json")
WRITE_RECORD = ("update", "delete")
WORKFLOW_DENIES = ("read", "update", "delete", "triggers.manage", "sessions.manage")
ALLOWED_EXECUTE = {"epilaniya-migration-operator", "epilaniya-configurator"}


def need(ok: bool, code: str) -> None:
    if not ok:
        raise RuntimeError(code)


def sha_file(path: Path) -> str:
    digest_value = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest_value.update(chunk)
    return digest_value.hexdigest()


def digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                     separators=(",", ":")).encode()).hexdigest()


def required_id(value: object, code: str) -> str:
    result = str(value or "")
    need(result.isdigit() and int(result) > 0, code)
    return result


def singleton(rows: list[dict], key: str, value: str, code: str) -> dict | None:
    found = [row for row in rows if str(row.get(key)) == value]
    need(len(found) <= 1, code)
    return found[0] if found else None


def api_set(route: str) -> list[dict]:
    response = common.api(route)
    need(isinstance(response, dict) and isinstance(response.get("set"), list)
         and not (response.get("filter") or {}).get("nextPage"), "NATIVE_PAGE_INCOMPLETE")
    return response["set"]


def source_field_matches(actual: dict, expected: dict) -> bool:
    """Accept only Corteza's empty Select-option style default on source fields."""
    if expected.get("kind") != "Select":
        return native_compare.correction_field_matches(actual, expected)
    normalized = copy.deepcopy(actual)
    options = normalized.get("options")
    entries = options.get("options") if isinstance(options, dict) else None
    if not isinstance(entries, list):
        return False
    for entry in entries:
        if not isinstance(entry, dict):
            return False
        if "style" in entry:
            if entry["style"] != {"backgroundColor": "", "textColor": ""}:
                return False
            del entry["style"]
    return native_compare.correction_field_matches(normalized, expected)


def selected_artifacts() -> tuple[dict, dict, dict, dict]:
    """Merge only three pinned entries into the live registry in memory."""
    template = common.read_json(TEMPLATE)
    live = common.read_json(common.REGISTRY)
    need(template.get("format") == "epilaniya-wf39-native-template-v1"
         and template.get("designVersion") == "2026-09-28-yclients-client-accounts-v1"
         and template.get("namespaceSlug") == live.get("namespaceHandle") == "epilaniya"
         and set(template.get("registryModules", {})) == set(HANDLES)
         and set(template.get("nativeModules", {})) == set(HANDLES), "TEMPLATE_IDENTITY_DRIFT")
    modules = {m["handle"]: m for m in template["moduleDefinitions"]}
    need(set(modules) == set(HANDLES), "TEMPLATE_MODULE_SET_DRIFT")
    registry = copy.deepcopy(live)
    for handle in HANDLES:
        source = modules[handle]
        expected = copy.deepcopy(template["registryModules"][handle])
        key = "source_fingerprint" if handle == HANDLES[0] else "source_key"
        need(source["write_mode"] == expected["writeMode"] == "command"
             and source["unique_keys"] == expected["uniqueKeys"] == [["network_id", "source_system", key]]
             and source["fields"] == expected["fields"]
             and all(field["read_only"] for field in source["fields"])
             and expected["table"] == "epilaniya_" + handle, "SOURCE_MODULE_DESIGN_DRIFT")
        current = registry["modules"].get(handle)
        if current:
            stripped = {k: v for k, v in current.items() if k != "moduleID"}
            stripped["fields"] = [{k: v for k, v in field.items() if k != "fieldID"}
                                  for field in current["fields"]]
            need(stripped == expected, "EXISTING_SOURCE_REGISTRY_DRIFT")
        else:
            registry["modules"][handle] = {"moduleID": None, **expected}
    wf = template["workflowDefinition"]
    need(wf["code"] == CODE and wf["handle"] == "epilaniya_wf_39"
         and template["nativeWorkflow"] == generate.workflow(wf)
         and template["registryWorkflow"] == {"handle": "epilaniya_wf_39", "stepID": "10"},
         "WF39_TEMPLATE_DRIFT")
    current_wf = registry["workflows"].get(CODE)
    if current_wf:
        need({k: v for k, v in current_wf.items() if k not in
              {"workflowID", "triggerID", "executePolicySource"}} == template["registryWorkflow"],
             "EXISTING_WF39_REGISTRY_DRIFT")
    else:
        registry["workflows"][CODE] = {"workflowID": None, **template["registryWorkflow"]}
    native = {"modules": {}, "workflows": {CODE: template["nativeWorkflow"]}}
    for handle in HANDLES:
        target = copy.deepcopy(template["nativeModules"][handle])
        for source_field, field in zip(modules[handle]["fields"], target["fields"]):
            if source_field.get("reference"):
                need(field["options"].get("moduleID") == "@ref:" + source_field["reference"],
                     "SOURCE_REFERENCE_TEMPLATE_DRIFT")
                ref = registry["modules"].get(source_field["reference"])
                need(ref is not None, "SOURCE_REFERENCE_MODULE_MISSING")
                field["options"]["moduleID"] = required_id(ref.get("moduleID"),
                                                              "SOURCE_REFERENCE_ID_MISSING")
        need(target["handle"] == handle and target["config"]["dal"]["ident"] ==
             registry["modules"][handle]["table"]
             and target["fields"] == [generate.native_field(field, registry)
                                      for field in modules[handle]["fields"]],
             "SOURCE_NATIVE_TEMPLATE_DRIFT")
        native["modules"][handle] = target
    return template, registry, native, wf


def merged_runtime_blueprint(live: dict, template: dict) -> dict:
    """Add only WF-39 and its two definitions to the live domain blueprint."""
    merged = copy.deepcopy(live)
    modules = merged.get("module_definitions")
    workflows = merged.get("workflows")
    need(isinstance(modules, list) and isinstance(workflows, list),
         "RUNTIME_BLUEPRINT_INVALID")
    need(len({item["handle"] for item in modules}) == len(modules)
         and len({item["code"] for item in workflows}) == len(workflows),
         "RUNTIME_BLUEPRINT_DUPLICATE")
    for expected in template["moduleDefinitions"]:
        existing = next((item for item in modules
                         if item["handle"] == expected["handle"]), None)
        if existing is None:
            modules.append(copy.deepcopy(expected))
        else:
            need(existing == expected, "RUNTIME_SOURCE_MODULE_DRIFT")
    expected = template["workflowDefinition"]
    existing = next((item for item in workflows
                     if item["code"] == expected["code"]), None)
    if existing is None:
        workflows.append(copy.deepcopy(expected))
    else:
        need(existing == expected, "RUNTIME_WF39_DRIFT")
    return merged


def workflow_payload(template: dict, secret: str, port: int) -> dict:
    payload = copy.deepcopy(template)
    args = [a for step in payload["steps"] for a in step.get("arguments", [])]
    tokens = [a for a in args if a.get("target") == "headerAuthBearer"]
    urls = [a for a in args if a.get("target") == "url"]
    need(len(tokens) == len(urls) == 1
         and tokens[0].get("value") == "__RUNTIME_DOMAIN_WORKFLOW_SECRET__"
         and urls[0].get("value") == "http://127.0.0.1:18083/internal/workflows/WF-39"
         and payload["runAs"] == "0" and payload["trace"] is False,
         "WF39_BRIDGE_DRIFT")
    tokens[0]["value"] = secret
    urls[0]["value"] = f"http://127.0.0.1:{port}/internal/workflows/WF-39"
    return payload


def scope_sql(handle: str) -> tuple[str, str]:
    table = "epilaniya_" + handle
    key = "source_fingerprint" if handle == HANDLES[0] else "source_key"
    index = table + "_identity_unique"
    create = f"CREATE TABLE IF NOT EXISTS {table} (LIKE compose_record INCLUDING ALL);"
    unique = (f"CREATE UNIQUE INDEX IF NOT EXISTS {index} ON {table} "
              f"((values #>> '{{network_id,0}}'), (values #>> '{{source_system,0}}'), "
              f"(values #>> '{{{key},0}}')) WHERE deleted_at IS NULL;")
    content = common.read_json(TEMPLATE).get("sqlStatements", [])
    need(create in content and unique in content and len(content) == 4,
         "SOURCE_SQL_TEMPLATE_DRIFT")
    return create, unique


def target_config(args: argparse.Namespace, registry: dict) -> dict:
    settings = common.config()
    need(Path(str(settings.get("project_root", ""))).resolve() == ROOT.resolve()
         and settings.get("corteza_port") == args.expect_corteza_port
         and settings.get("postgres_port") == args.expect_postgres_port
         and settings.get("domain_port") == args.expect_domain_port
         and settings.get("database") == args.expect_database
         and common.query("SELECT current_database()") == args.expect_database,
         "TARGET_IDENTITY_DRIFT")
    ns = required_id(registry.get("namespaceID"), "NAMESPACE_ID_REQUIRED")
    network_id = required_id(args.network_id, "NETWORK_ID_REQUIRED")
    need(ns == args.expect_namespace_id, "NAMESPACE_MISMATCH")
    namespace = common.api(f"/compose/namespace/{ns}")
    need(str(namespace.get("namespaceID")) == ns and namespace.get("slug") == "epilaniya",
         "NATIVE_NAMESPACE_DRIFT")
    networks = registry["modules"]["networks"]
    table = networks["table"]
    need(re.fullmatch(r"[a-z_][a-z_0-9]*", table) is not None, "NETWORK_TABLE_INVALID")
    count = common.query("SELECT count(*) FROM " + table + " WHERE id=" + network_id +
                         " AND rel_namespace=" + ns + " AND rel_module=" +
                         required_id(networks["moduleID"], "NETWORK_MODULE_REQUIRED") +
                         " AND deleted_at IS NULL")
    need(count == "1", "NETWORK_NOT_FOUND")
    return settings


def table_state(handle: str) -> dict:
    table = "epilaniya_" + handle
    index = table + "_identity_unique"
    present = common.query("SELECT to_regclass('public." + table + "') IS NOT NULL") == "t"
    if not present:
        need(common.query("SELECT to_regclass('public." + index + "') IS NULL") == "t",
             "ORPHAN_SOURCE_INDEX")
        return {"exists": False}
    rows = common.query("SELECT count(*) FROM " + table)
    columns = lambda name: common.query(
        "SELECT coalesce(json_agg(json_build_array(attname,atttypid::text,attnotnull) "
        "ORDER BY attnum),'[]'::json) FROM pg_attribute WHERE attrelid='public." +
        name + "'::regclass AND attnum>0 AND NOT attisdropped")
    need(columns(table) == columns("compose_record"), "SOURCE_TABLE_COLUMNS_DRIFT")
    definition = common.query("SELECT pg_get_indexdef(to_regclass('public." + index + "'))")
    key = "source_fingerprint" if handle == HANDLES[0] else "source_key"
    need("UNIQUE INDEX" in definition and all(x in definition for x in
         ("network_id", "source_system", key, "deleted_at IS NULL")),
         "SOURCE_UNIQUE_INDEX_DRIFT")
    return {"exists": True, "index": definition, "rowCount": int(rows)}


def managed_roles(registry: dict, ns: str) -> tuple[dict[str, str], str, str]:
    rows = api_set("/system/roles/?limit=200")
    guard = singleton(rows, "handle", "epilaniya-application-guard", "GUARD_ROLE_DUPLICATE")
    auth = singleton(rows, "handle", "authenticated", "AUTH_ROLE_DUPLICATE")
    need(guard is not None and auth is not None, "ROLE_GUARD_MISSING")
    auth_rules = native_guard.exact_rules("automation", required_id(auth["roleID"], "AUTH_ROLE_ID"),
                                          "corteza::automation:workflow/*")
    need(any(row["operation"] == "execute" and row["access"] == "deny" for row in auth_rules),
         "WORKFLOW_WILDCARD_DENY_MISSING")
    roles = {handle: required_id(value, "ROLE_ID_INVALID") for handle, value in registry["roles"].items()}
    for handle, role_id in roles.items():
        native = singleton(rows, "handle", handle, "PROJECT_ROLE_DUPLICATE")
        need(native is not None and str(native.get("roleID")) == role_id, "PROJECT_ROLE_DRIFT")
    prefix = f"epilaniya-role-{ns}-"
    for row in rows:
        handle = str(row.get("handle", ""))
        scoped = handle.startswith("epilaniya-scope-") and ns in str(
            (row.get("meta") or {}).get("context", {}).get("expr", ""))
        if (handle.startswith(prefix) or scoped) and not row.get("deletedAt") and not row.get("archivedAt"):
            role_id = required_id(row.get("roleID"), "DYNAMIC_ROLE_ID_INVALID")
            need(handle not in roles or roles[handle] == role_id, "DYNAMIC_ROLE_DRIFT")
            roles[handle] = role_id
    guard_id = required_id(guard["roleID"], "GUARD_ROLE_ID_INVALID")
    need(guard_id not in roles.values(), "GUARD_ROLE_COLLISION")
    return roles, guard_id, required_id(auth["roleID"], "AUTH_ROLE_ID_INVALID")


def require_no_wildcard_source_write(ns: str) -> None:
    resources = ("corteza::compose:module/*",
                 f"corteza::compose:module/{ns}/*",
                 f"corteza::compose:record/{ns}/*/*",
                 f"corteza::compose:module-field/{ns}/*/*")
    quoted = ",".join("'" + resource + "'" for resource in resources)
    count = common.query("SELECT count(*) FROM rbac_rules WHERE resource IN (" + quoted +
                         ") AND operation IN ('record.create','update','delete'," 
                         "'record.value.update') AND access=1")
    need(count == "0", "WILDCARD_SOURCE_WRITE_ALLOW")


def check_reference_modules(template: dict, registry: dict, modules: list[dict]) -> dict[str, str]:
    ns = registry["namespaceID"]
    names = {field["reference"] for module in template["moduleDefinitions"]
             for field in module["fields"] if field.get("reference")}
    result = {}
    for handle in sorted(names):
        mapped = registry["modules"][handle]
        module_id = required_id(mapped.get("moduleID"), "SOURCE_REFERENCE_ID_MISSING")
        listed = singleton(modules, "handle", handle, "SOURCE_REFERENCE_DUPLICATE")
        need(listed is not None and str(listed.get("moduleID")) == module_id,
             "SOURCE_REFERENCE_IDENTITY_DRIFT")
        native = common.api(f"/compose/namespace/{ns}/module/{module_id}")
        need(native.get("handle") == handle and str(native.get("moduleID")) == module_id
             and native.get("config", {}).get("dal", {}).get("ident") == mapped["table"]
             and not native.get("issues"), "SOURCE_REFERENCE_NATIVE_DRIFT")
        result[handle] = module_id
    return result


def collect(args: argparse.Namespace) -> dict:
    blueprint, registry, native, wf = selected_artifacts()
    runtime_blueprint = merged_runtime_blueprint(
        common.read_json(common.BLUEPRINT), blueprint)
    settings = target_config(args, registry)
    ns = registry["namespaceID"]
    roles, guard_id, auth_id = managed_roles(registry, ns)
    require_no_wildcard_source_write(ns)
    modules = api_set(f"/compose/namespace/{ns}/module/?limit=200")
    references = check_reference_modules(blueprint, registry, modules)
    result = {}
    for handle in HANDLES:
        mapped = registry["modules"][handle]
        item = singleton(modules, "handle", handle, "SOURCE_MODULE_DUPLICATE")
        if item:
            full = common.api(f"/compose/namespace/{ns}/module/{item['moduleID']}")
            need(str(mapped.get("moduleID") or item["moduleID"]) == str(item["moduleID"])
                 and full.get("handle") == handle and not full.get("issues")
                 and full.get("config", {}).get("dal", {}).get("ident") == mapped["table"],
                 "SOURCE_MODULE_IDENTITY_DRIFT")
            names = [f["name"] for f in full.get("fields", [])]
            need(names == [f["name"] for f in native["modules"][handle]["fields"]],
                 "SOURCE_NATIVE_FIELD_SET_DRIFT")
            for actual, expected in zip(full["fields"], native["modules"][handle]["fields"]):
                need(source_field_matches(actual, expected)
                     and str(mapped["fields"][names.index(actual["name"])].get("fieldID") or actual["fieldID"])
                     == str(actual["fieldID"]), "SOURCE_NATIVE_FIELD_DRIFT")
            result[handle] = {"id": str(item["moduleID"]), "fieldIDs":
                              {f["name"]: str(f["fieldID"]) for f in full["fields"]}}
        else:
            need(not mapped.get("moduleID") and all(not f.get("fieldID") for f in mapped["fields"]),
                 "SOURCE_REGISTRY_ORPHAN_ID")
            result[handle] = {"id": None, "fieldIDs": {}}
        result[handle]["table"] = table_state(handle)
        need(result[handle]["id"] or not result[handle]["table"].get("rowCount"),
             "ORPHAN_SOURCE_TABLE_HAS_DATA")
    workflows = api_set("/automation/workflows/?limit=200&disabled=1")
    item = singleton(workflows, "handle", wf["handle"], "WF39_DUPLICATE")
    full_wf = common.api("/automation/workflows/" + str(item["workflowID"])) if item else None
    registered = registry["workflows"][CODE]
    if full_wf:
        need(str(registered.get("workflowID") or full_wf["workflowID"]) == str(full_wf["workflowID"])
             and not full_wf.get("issues")
             and native_compare.workflow_semantics(full_wf) == native_compare.workflow_semantics(
                 workflow_payload(native["workflows"][CODE], settings["domain_workflow_secret"], args.expect_domain_port)),
             "WF39_NATIVE_DRIFT")
    else:
        need(not registered.get("workflowID"), "WF39_REGISTRY_ORPHAN_ID")
    triggers = api_set("/automation/triggers/?limit=300&disabled=1")
    own = [t for t in triggers if full_wf and str(t.get("workflowID")) == str(full_wf["workflowID"])]
    need(len(own) <= 1, "WF39_TRIGGER_DUPLICATE")
    trigger = own[0] if own else None
    if trigger:
        expected = native_guard.trigger_payload(str(full_wf["workflowID"]),
            {"workflowDefinition": wf, "namespaceSlug": "epilaniya"})
        need(native_guard.trigger_matches(trigger, expected)
             and str(registered.get("triggerID") or trigger["triggerID"]) == str(trigger["triggerID"]),
             "WF39_TRIGGER_DRIFT")
    else:
        need(not registered.get("triggerID"), "WF39_REGISTRY_TRIGGER_ORPHAN")
    return {"identity": {"root": str(ROOT), "database": args.expect_database,
                         "namespaceID": ns, "networkID": args.network_id},
            "sourceSHA256": {"template": sha_file(TEMPLATE),
                             "registry": sha_file(common.REGISTRY),
                             "blueprint": sha_file(common.BLUEPRINT)},
            "designVersion": "2026-09-28-yclients-client-accounts-v1",
            "mergedRegistry": registry,
            "mergedRuntimeBlueprint": runtime_blueprint,
            "modules": result, "workflowID": str(full_wf["workflowID"]) if full_wf else None,
            "triggerID": str(trigger["triggerID"]) if trigger else None,
            "roles": roles, "guardRoleID": guard_id, "authenticatedRoleID": auth_id,
            "referenceModuleIDs": references,
            "inventorySHA256": digest({"modules": sorted((m.get("handle"), m.get("moduleID")) for m in modules),
                                       "workflows": sorted((w.get("handle"), w.get("workflowID")) for w in workflows),
                                       "roles": roles}),
            "permissionsSHA256": hashlib.sha256(common.query(
                "SELECT coalesce(json_agg(json_build_array(rel_role::text,resource,operation,access) "
                "ORDER BY rel_role,resource,operation),'[]'::json) FROM rbac_rules").encode()).hexdigest()}


def backup_reference(folder: Path, expected_sha: str, expected_runtime_sha: str) -> dict:
    need(re.fullmatch(r"[a-f0-9]{64}", expected_sha or "") is not None,
         "BACKUP_SHA256_REQUIRED")
    need(re.fullmatch(r"[a-f0-9]{64}", expected_runtime_sha or "") is not None,
         "BACKUP_RUNTIME_SHA256_REQUIRED")
    folder = folder.absolute()
    need(not BACKUPS.is_symlink() and not folder.is_symlink() and
         folder.resolve(strict=True).parent == BACKUPS.resolve(strict=True) and folder.is_dir()
         and stat.S_IMODE(folder.stat().st_mode) == 0o700, "PRIVATE_BACKUP_REFERENCE_REQUIRED")
    dump = folder / "database.dump"
    runtime = folder / "runtime-private.tar.gz"
    for file in (dump, runtime):
        need(file.is_file() and not file.is_symlink() and file.stat().st_size > 0
             and stat.S_IMODE(file.stat().st_mode) == 0o600
             and file.stat().st_uid == folder.stat().st_uid,
             "BACKUP_ARTIFACT_INVALID")
    need(sha_file(dump) == expected_sha, "BACKUP_DUMP_SHA256_MISMATCH")
    need(sha_file(runtime) == expected_runtime_sha, "BACKUP_RUNTIME_SHA256_MISMATCH")
    subprocess.run([str(PG_BIN / "pg_restore"), "--list", str(dump)],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    with tarfile.open(runtime, "r:gz") as archive:
        for member in archive.getmembers():
            need(not member.name.startswith("/") and ".." not in Path(member.name).parts,
                 "BACKUP_TAR_PATH_INVALID")
    return {"directory": str(folder), "databaseSHA256": expected_sha,
            "runtimeSHA256": expected_runtime_sha}


def atomic_registry(before: dict, ids: dict, workflow_id: str, trigger_id: str) -> None:
    need(sha_file(common.REGISTRY) == before["sourceSHA256"]["registry"],
         "REGISTRY_CHANGED_DURING_APPLY")
    updated = copy.deepcopy(before["mergedRegistry"])
    for handle in HANDLES:
        row = updated["modules"][handle]
        row["moduleID"] = ids[handle]["id"]
        for field in row["fields"]:
            field["fieldID"] = ids[handle]["fieldIDs"][field["name"]]
    updated["workflows"][CODE].update(workflowID=workflow_id, triggerID=trigger_id,
                                        executePolicySource="corteza")
    original = common.REGISTRY.stat()
    fd, temp = tempfile.mkstemp(prefix=".registry-wf39-", dir=common.REGISTRY.parent)
    try:
        os.fchmod(fd, stat.S_IMODE(original.st_mode))
        os.fchown(fd, original.st_uid, original.st_gid)
        with os.fdopen(fd, "w") as output:
            json.dump(updated, output, ensure_ascii=False, indent=2)
            output.write("\n")
            output.flush(); os.fsync(output.fileno())
        os.replace(temp, common.REGISTRY)
        directory = os.open(common.REGISTRY.parent, os.O_RDONLY | os.O_DIRECTORY)
        try: os.fsync(directory)
        finally: os.close(directory)
    finally:
        if os.path.exists(temp): os.unlink(temp)
    need(common.read_json(common.REGISTRY) == updated, "REGISTRY_READBACK_MISMATCH")


def atomic_runtime_blueprint(before: dict) -> None:
    need(sha_file(common.BLUEPRINT) == before["sourceSHA256"]["blueprint"],
         "RUNTIME_BLUEPRINT_CHANGED_DURING_APPLY")
    updated = before["mergedRuntimeBlueprint"]
    if common.read_json(common.BLUEPRINT) == updated:
        return
    original = common.BLUEPRINT.stat()
    fd, temp = tempfile.mkstemp(prefix=".blueprint-wf39-", dir=common.BLUEPRINT.parent)
    try:
        os.fchmod(fd, stat.S_IMODE(original.st_mode))
        os.fchown(fd, original.st_uid, original.st_gid)
        with os.fdopen(fd, "w") as output:
            json.dump(updated, output, ensure_ascii=False, indent=2)
            output.write("\n")
            output.flush(); os.fsync(output.fileno())
        os.replace(temp, common.BLUEPRINT)
        directory = os.open(common.BLUEPRINT.parent, os.O_RDONLY | os.O_DIRECTORY)
        try: os.fsync(directory)
        finally: os.close(directory)
    finally:
        if os.path.exists(temp): os.unlink(temp)
    need(common.read_json(common.BLUEPRINT) == updated,
         "RUNTIME_BLUEPRINT_READBACK_MISMATCH")


def check_module_readback(handle: str, module_id: str, mapped: dict, template: dict) -> dict:
    ns = template["namespaceID"]
    actual = common.api(f"/compose/namespace/{ns}/module/{module_id}")
    need(str(actual.get("moduleID")) == module_id and actual.get("handle") == handle
         and not actual.get("issues") and actual.get("config", {}).get("dal", {}).get("ident") == mapped["table"],
         "SOURCE_MODULE_READBACK_DRIFT")
    expected_fields = template["fields"]
    need([f["name"] for f in actual.get("fields", [])] == [f["name"] for f in expected_fields],
         "SOURCE_MODULE_FIELD_SET_DRIFT")
    for field, expected in zip(actual["fields"], expected_fields):
        need(source_field_matches(field, expected),
             "SOURCE_MODULE_FIELD_READBACK_DRIFT")
        required_id(field.get("fieldID"), "SOURCE_FIELD_ID_INVALID")
    need(len({str(field["fieldID"]) for field in actual["fields"]}) == len(actual["fields"]),
         "SOURCE_FIELD_ID_DUPLICATE")
    return {"id": module_id, "fieldIDs": {f["name"]: str(f["fieldID"]) for f in actual["fields"]}}


def publish_module(handle: str, snapshot: dict, registry: dict, native: dict) -> dict:
    ns = registry["namespaceID"]
    mapped = registry["modules"][handle]
    expected = copy.deepcopy(native["modules"][handle])
    expected["namespaceID"] = ns
    state = snapshot["modules"][handle]
    if state["id"]:
        return check_module_readback(handle, state["id"], mapped, expected)
    path = f"/compose/namespace/{ns}/module/"
    need(singleton(api_set(path + "?limit=200"), "handle", handle,
                   "SOURCE_MODULE_APPEARED") is None, "SOURCE_MODULE_APPEARED")
    row = common.api(path, "POST", {key: copy.deepcopy(expected[key]) for key in
                                    ("handle", "name", "meta", "config", "fields")})
    module_id = required_id(row.get("moduleID"), "SOURCE_MODULE_CREATE_FAILED")
    return check_module_readback(handle, module_id, mapped, expected)


def reject_unmanaged_writes(ns: str, module_id: str, field_ids: dict,
                            managed: list[str]) -> None:
    ids = ",".join(required_id(value, "ROLE_ID_INVALID") for value in managed)
    resources = [f"corteza::compose:module/{ns}/{module_id}",
                 f"corteza::compose:record/{ns}/{module_id}/*"]
    resources += [f"corteza::compose:module-field/{ns}/{module_id}/{fid}"
                  for fid in field_ids.values()]
    for resource in resources:
        need(all(ch.isalnum() or ch in ":/_-*" for ch in resource), "ACL_RESOURCE_INVALID")
        count = common.query("SELECT count(*) FROM rbac_rules WHERE resource='" + resource +
                             "' AND access=1 AND operation IN ('record.create','update','delete'," 
                             "'record.value.update') AND rel_role NOT IN (" + ids + ")")
        need(count == "0", "UNMANAGED_SOURCE_WRITE_ALLOW")


def publish_readonly_acl(snapshot: dict, ids: dict, ns: str) -> None:
    roles = {**snapshot["roles"], "__guard": snapshot["guardRoleID"],
             "__authenticated": snapshot["authenticatedRoleID"]}
    need(len(set(roles.values())) == len(roles), "ACL_ROLE_COLLISION")
    for handle in HANDLES:
        module_id = ids[handle]["id"]
        field_ids = ids[handle]["fieldIDs"]
        reject_unmanaged_writes(ns, module_id, field_ids, list(roles.values()))
        module_resource = f"corteza::compose:module/{ns}/{module_id}"
        record_resource = f"corteza::compose:record/{ns}/{module_id}/*"
        for role_id in roles.values():
            native_guard.patch_rule("compose", role_id, module_resource, "record.create", "deny")
            for operation in WRITE_RECORD:
                native_guard.patch_rule("compose", role_id, record_resource, operation, "deny")
            for field_id in field_ids.values():
                native_guard.patch_rule("compose", role_id,
                    f"corteza::compose:module-field/{ns}/{module_id}/{field_id}",
                    "record.value.update", "deny")
        for role_id in roles.values():
            need(any(row["operation"] == "record.create" and row["access"] == "deny"
                     for row in native_guard.exact_rules("compose", role_id, module_resource)),
                 "SOURCE_CREATE_ACL_READBACK_FAILED")
            for operation in WRITE_RECORD:
                need(any(row["operation"] == operation and row["access"] == "deny"
                         for row in native_guard.exact_rules("compose", role_id, record_resource)),
                     "SOURCE_RECORD_ACL_READBACK_FAILED")
            for field_id in field_ids.values():
                resource = f"corteza::compose:module-field/{ns}/{module_id}/{field_id}"
                need(any(row["operation"] == "record.value.update" and row["access"] == "deny"
                         for row in native_guard.exact_rules("compose", role_id, resource)),
                     "SOURCE_FIELD_ACL_READBACK_FAILED")


def publish_workflow(snapshot: dict, registry: dict, native: dict, wf: dict,
                     secret: str, port: int) -> tuple[str, str]:
    expected = workflow_payload(native["workflows"][CODE], secret, port)
    workflow_id = snapshot["workflowID"]
    if not workflow_id:
        need(singleton(api_set("/automation/workflows/?limit=200&disabled=1"),
                       "handle", wf["handle"], "WF39_APPEARED") is None, "WF39_APPEARED")
        created = common.api("/automation/workflows/", "POST", expected)
        workflow_id = required_id(created.get("workflowID"), "WF39_CREATE_FAILED")
    actual = common.api("/automation/workflows/" + workflow_id)
    need(not actual.get("issues") and native_compare.workflow_semantics(actual) ==
         native_compare.workflow_semantics(expected), "WF39_READBACK_FAILED")
    trigger_expected = native_guard.trigger_payload(workflow_id,
        {"workflowDefinition": wf, "namespaceSlug": "epilaniya"})
    trigger_id = snapshot["triggerID"]
    if not trigger_id:
        need(not any(str(t.get("workflowID")) == workflow_id for t in
                     api_set("/automation/triggers/?limit=300&disabled=1")),
             "WF39_TRIGGER_APPEARED")
        created = common.api("/automation/triggers/", "POST", trigger_expected)
        trigger_id = required_id(created.get("triggerID"), "WF39_TRIGGER_CREATE_FAILED")
    trigger = common.api("/automation/triggers/" + trigger_id)
    need(native_guard.trigger_matches(trigger, trigger_expected), "WF39_TRIGGER_READBACK_FAILED")
    resource = "corteza::automation:workflow/" + workflow_id
    managed = [*snapshot["roles"].values(), snapshot["guardRoleID"],
               snapshot["authenticatedRoleID"]]
    native_guard.reject_unmanaged_allows(resource, "execute", managed)
    for role_id in (snapshot["guardRoleID"], snapshot["authenticatedRoleID"]):
        need(not any(row["operation"] == "execute" and row["access"] == "allow"
                     for row in native_guard.exact_rules("automation", role_id, resource)),
             "WF39_GUARD_EXECUTE_ALLOW")
    for handle, role_id in snapshot["roles"].items():
        for operation in WORKFLOW_DENIES:
            native_guard.patch_rule("automation", role_id, resource, operation, "deny")
        native_guard.patch_rule("automation", role_id, resource, "execute",
            "allow" if handle in ALLOWED_EXECUTE else "inherit")
    for role_id in (snapshot["guardRoleID"], snapshot["authenticatedRoleID"]):
        for operation in WORKFLOW_DENIES:
            native_guard.patch_rule("automation", role_id, resource, operation, "deny")
    for handle, role_id in snapshot["roles"].items():
        rules = {row["operation"]: row["access"] for row in
                 native_guard.exact_rules("automation", role_id, resource)}
        need(rules.get("execute", "inherit") ==
             ("allow" if handle in ALLOWED_EXECUTE else "inherit")
             and all(rules.get(operation) == "deny" for operation in WORKFLOW_DENIES),
             "WF39_ROLE_ACL_READBACK_FAILED")
    for role_id in (snapshot["guardRoleID"], snapshot["authenticatedRoleID"]):
        rules = {row["operation"]: row["access"] for row in
                 native_guard.exact_rules("automation", role_id, resource)}
        need(rules.get("execute", "inherit") != "allow", "WF39_GUARD_EXECUTE_ALLOW")
    return workflow_id, trigger_id


def apply(snapshot: dict, args: argparse.Namespace, backup: dict) -> dict:
    need(digest(collect(args)) == digest(snapshot), "TARGET_CHANGED_BEFORE_APPLY")
    need(sha_file(TEMPLATE) == snapshot["sourceSHA256"]["template"]
         and sha_file(common.REGISTRY) == snapshot["sourceSHA256"]["registry"],
         "SOURCE_CHANGED_BEFORE_APPLY")
    _, registry, native, wf = selected_artifacts()
    ns = registry["namespaceID"]
    statements = [statement for handle in HANDLES for statement in scope_sql(handle)]
    common.query("BEGIN;\n" + "\n".join(statements) + "\nCOMMIT;")
    ids = {handle: publish_module(handle, snapshot, registry, native) for handle in HANDLES}
    for handle in HANDLES:
        need(table_state(handle)["exists"], "SOURCE_TABLE_READBACK_FAILED")
    publish_readonly_acl(snapshot, ids, ns)
    workflow_id, trigger_id = publish_workflow(snapshot, registry, native, wf,
        common.config()["domain_workflow_secret"], args.expect_domain_port)
    atomic_registry(snapshot, ids, workflow_id, trigger_id)
    atomic_runtime_blueprint(snapshot)
    return {"applied": True, "backup": backup, "modules": ids,
            "workflowID": workflow_id, "triggerID": trigger_id,
            "domainRestartRequired": True}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--expect-database", required=True)
    parser.add_argument("--expect-namespace-id", required=True)
    parser.add_argument("--network-id", required=True)
    parser.add_argument("--expect-corteza-port", type=int, required=True)
    parser.add_argument("--expect-postgres-port", type=int, required=True)
    parser.add_argument("--expect-domain-port", type=int, required=True)
    parser.add_argument("--template-sha256")
    parser.add_argument("--design-version")
    parser.add_argument("--registry-sha256")
    parser.add_argument("--preflight-sha256")
    parser.add_argument("--backup-reference", type=Path)
    parser.add_argument("--backup-dump-sha256")
    parser.add_argument("--backup-runtime-sha256")
    args = parser.parse_args()
    snapshot = collect(args)
    summary = {"target": snapshot["identity"], "sourceSHA256": snapshot["sourceSHA256"],
               "preflightSHA256": digest(snapshot), "modules": snapshot["modules"],
               "workflowID": snapshot["workflowID"], "triggerID": snapshot["triggerID"],
               "runtimeBlueprintReady": common.read_json(common.BLUEPRINT) ==
                                        snapshot["mergedRuntimeBlueprint"]}
    if not args.apply:
        print(json.dumps(summary, ensure_ascii=False, indent=2)); return
    for value, actual, code in (
        (args.template_sha256, snapshot["sourceSHA256"]["template"], "TEMPLATE_SHA256_MISMATCH"),
        (args.design_version, snapshot["designVersion"], "DESIGN_VERSION_MISMATCH"),
        (args.registry_sha256, snapshot["sourceSHA256"]["registry"], "REGISTRY_SHA256_MISMATCH"),
        (args.preflight_sha256, digest(snapshot), "PREFLIGHT_SHA256_MISMATCH")):
        need(value == actual, code)
    need(args.backup_reference is not None, "BACKUP_REFERENCE_REQUIRED")
    backup = backup_reference(args.backup_reference, args.backup_dump_sha256,
                              args.backup_runtime_sha256)
    need(digest(collect(args)) == digest(snapshot), "TARGET_CHANGED_BEFORE_APPLY")
    print(json.dumps(apply(snapshot, args, backup), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
