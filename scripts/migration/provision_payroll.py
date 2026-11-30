#!/usr/bin/env python3
"""Add only reviewed payroll metadata. Preview is read-only; apply is backup-bound.

Never provisions records, changes role labels/memberships, reapplies the main
blueprint, or grants workflow execution. Scope synchronization remains separate.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import stat
from urllib.parse import urlencode
from urllib.request import Request, urlopen
import uuid

ROOT = Path(__file__).resolve().parents[2]
SCHEMA_HELPERS_PATH = Path(__file__).with_name("provision_source_opening_packages.py")
sys.path.insert(0, str(ROOT / "scripts/config"))
from common import api, config, grant, query, read_json, rule, token  # noqa: E402
from generate import native_field, workflow as render_workflow  # noqa: E402

NEW_MODULES = ("payroll_rules", "payroll_criteria", "payroll_scheme_rules",
               "payroll_source_snapshots", "payroll_source_facts", "payroll_adjustments")
ADDITIONS = {"motivation_schemes": ("source_tenant", "source_scheme_json", "source_hash",
                                  "source_scheme_id", "calculation_mode"),
             "employee_motivation": ("source_tenant", "source_employee_id", "source_assignment_key")}
TARGETS = (*NEW_MODULES, *ADDITIONS)


class ProvisionRejected(RuntimeError):
    """A safe, controlled diagnostic without native response bodies."""


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode()).hexdigest()


def require(condition, message):
    if not condition:
        raise ProvisionRejected(message)


def numeric(value):
    require(re.fullmatch(r"[1-9][0-9]*", str(value)) is not None, "Invalid native identity")
    return str(value)


def names(rows, key="name"):
    out = {row[key]: row for row in rows}
    require(len(out) == len(rows), "Duplicate native/definition names")
    return out


def schema_helpers(wanted):
    """Reuse the tested DAL/index/readback implementation in an isolated module.

    Do not mutate the normal source-opening provisioner's global scope. Its
    index generator is parameterized by its module-level HANDLES/KEYS constants.
    """
    path = SCHEMA_HELPERS_PATH
    spec = importlib.util.spec_from_file_location("_payroll_schema_helpers", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.ROOT, module.query, module.config = ROOT, query, config
    module.native_field_value = canonical_field_value
    module.HANDLES = NEW_MODULES
    module.KEYS = {h: copy.deepcopy(wanted[h]["unique_keys"]) for h in NEW_MODULES}
    return module


def candidate_contract(candidate):
    path = Path(candidate).resolve(strict=True)
    if path.is_dir():
        path = path / "config/design/04-configuration-blueprint.json"
    require(path.name == "04-configuration-blueprint.json", "Use the reviewed candidate blueprint")
    frozen = path.parents[2] / "frozen-production/config/design/04-configuration-blueprint.json"
    require(frozen.is_file() and not frozen.is_symlink(), "Frozen production blueprint is required")
    proposed, baseline = read_json(path), read_json(frozen)
    desired = names(proposed["module_definitions"], "handle")
    original = names(baseline["module_definitions"], "handle")
    require(set(desired) - set(original) == set(NEW_MODULES), "Candidate scope is not exactly six payroll modules")
    require(set(original) <= set(desired), "Candidate removes published modules")
    for handle, before in original.items():
        if handle not in ADDITIONS:
            require(desired[handle] == before, "Candidate modifies unrelated published module: " + handle)
            continue
        after = copy.deepcopy(desired[handle])
        fields = names(after["fields"])
        require(set(fields) - set(names(before["fields"])) == set(ADDITIONS[handle]),
                "Candidate optional field scope differs: " + handle)
        require(all(not fields[n]["required"] and not fields[n].get("required_on_publish")
                    for n in ADDITIONS[handle]), "Payroll additions must remain optional")
        after["fields"] = [f for f in after["fields"] if f["name"] not in ADDITIONS[handle]]
        require(after == before, "Candidate changes existing payroll fields/configuration")
    wanted = {h: copy.deepcopy(desired[h]) for h in TARGETS}
    for handle in NEW_MODULES:
        module = wanted[handle]
        require(module["write_mode"] == "command" and module.get("storage_proposal") == "dedicated_domain_table",
                "New payroll storage must be command-only and dedicated")
        fields = names(module["fields"])
        require(module.get("unique_keys") and all(keys and all(k in fields for k in keys)
                for keys in module["unique_keys"]), "Missing/invalid payroll unique keys")
        require(all(re.fullmatch(r"[a-z_][a-z_0-9]*", k) for keys in module["unique_keys"] for k in keys),
                "Invalid index field")
    return {"wanted": wanted, "frozen": baseline, "candidateHash": digest(proposed),
            "frozenHash": digest(baseline), "namespaceHandle": proposed["namespace_handle"]}


def list_all(route):
    rows, cursor, seen = [], None, set()
    while True:
        response = api(route + ("&" + urlencode({"pageCursor": cursor}) if cursor else ""))
        rows.extend(response["set"])
        cursor = response.get("filter", {}).get("nextPage")
        if not cursor:
            return rows
        require(cursor not in seen, "Native pagination repeated a cursor")
        seen.add(cursor)


def registry_merge(registry, wanted):
    result = copy.deepcopy(registry)
    for handle in TARGETS:
        module = wanted[handle]
        entry = result["modules"].get(handle)
        if entry is None:
            require(handle in NEW_MODULES, "Existing payroll registry module missing")
            entry = {"moduleID": None, "table": "epilaniya_" + handle, "writeMode": "command",
                     "fields": [], "uniqueKeys": [], "versioned": module["versioned"], "checks": []}
            result["modules"][handle] = entry
        require(entry["writeMode"] == module["write_mode"], "Registry write-mode collision")
        if handle in NEW_MODULES:
            require(entry["table"] == "epilaniya_" + handle and entry.get("versioned") == module["versioned"],
                    "Registry payroll storage/versioning collision")
        current = names(entry["fields"])
        selected = module["fields"] if handle in NEW_MODULES else [f for f in module["fields"] if f["name"] in ADDITIONS[handle]]
        for field in selected:
            if field["name"] not in current:
                entry["fields"].append(copy.deepcopy(field))
            else:
                for key in ("logical_type", "corteza_kind", "required", "reference", "multi", "options", "json_encoded"):
                    require(current[field["name"]].get(key) == field.get(key), "Registry field contract collision")
        if handle in NEW_MODULES:
            for key in module["unique_keys"]:
                if key not in entry["uniqueKeys"]:
                    entry["uniqueKeys"].append(copy.deepcopy(key))
            for check in module.get("checks", []):
                if check not in entry["checks"]:
                    entry["checks"].append(check)
    return result


def canonical_field_value(key, value):
    """Only proven native JSON defaults; never relax required/options/type."""
    from scripts.migration.provision_source_opening_packages import native_field_value
    value = native_field_value(key, value)
    if key == "defaultValue" and isinstance(value, list):
        value = copy.deepcopy(value)
        for item in value:
            if isinstance(item, dict):
                item.setdefault("name", "")
    return value


def verify_frozen_native(actual, definition, registry):
    fields = names(actual["fields"])
    require(set(names(definition["fields"])) <= set(fields), "Native receiver is older than published field contract")
    for field in definition["fields"]:
        rendered = native_field(field, registry)
        for key in ("kind", "isRequired", "isMulti", "options", "defaultValue"):
            require(canonical_field_value(key, fields[field["name"]].get(key)) == canonical_field_value(key, rendered.get(key)),
                    "Published native field contract collision: " + actual["handle"] + "." + field["name"])


def module_payload(before, definition, registry):
    """Append fields to exact native readback, preserving every existing object."""
    payload = copy.deepcopy(before)
    for key in ("moduleID", "namespaceID", "createdAt", "deletedAt", "issues"):
        payload.pop(key, None)
    actual = names(payload["fields"])
    if before["handle"] in NEW_MODULES:
        require(set(actual) <= set(names(definition["fields"])), "Unknown dedicated payroll native field")
    for field in definition["fields"]:
        rendered = native_field(field, registry)
        if "defaultValue" in rendered:
            rendered["defaultValue"] = canonical_field_value("defaultValue", rendered["defaultValue"])
        if field["name"] not in actual:
            payload["fields"].append(rendered)
        else:
            # Labels, expressions, config and other native extensions are retained.
            for key in ("kind", "isRequired", "isMulti", "options", "defaultValue"):
                require(canonical_field_value(key, actual[field["name"]].get(key)) == canonical_field_value(key, rendered.get(key)),
                        "Native field contract collision: " + before["handle"] + "." + field["name"])
    return payload


def database_state(registry):
    tables = {registry["modules"][h]["table"] for h in NEW_MODULES} | {"compose_record"}
    require(all(re.fullmatch(r"[a-z_][a-z_0-9]*", t) for t in tables), "Invalid DAL table")
    literals = ",".join("'" + t + "'" for t in sorted(tables))
    state = json.loads(query(f"""BEGIN READ ONLY;
SELECT json_build_object('tables', coalesce((SELECT json_object_agg(c.relname,
 json_build_object('kind',c.relkind,'columns',(SELECT json_agg(json_build_array(a.attname,
 format_type(a.atttypid,a.atttypmod),a.attnotnull) ORDER BY a.attnum) FROM pg_attribute a
 WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped))) FROM pg_class c JOIN pg_namespace n
 ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname IN ({literals})), '{{}}'::json),
 'indexes',coalesce((SELECT json_agg(json_build_object('name',ic.relname,'table',tc.relname,
 'unique',i.indisunique,'valid',i.indisvalid,'ready',i.indisready,
 'nullsNotDistinct',coalesce((to_jsonb(i)->>'indnullsnotdistinct')::boolean,false),
 'columns',(SELECT json_agg(pg_get_indexdef(i.indexrelid,k,true) ORDER BY k)
 FROM generate_series(1,i.indnatts) k),'predicate',pg_get_expr(i.indpred,i.indrelid)))
 FROM pg_index i JOIN pg_class ic ON ic.oid=i.indexrelid JOIN pg_class tc ON tc.oid=i.indrelid
 JOIN pg_namespace n ON n.oid=tc.relnamespace WHERE n.nspname='public'
 AND (tc.relname IN ({literals}) OR ic.relname LIKE 'epi_uq_payroll_%')), '[]'::json));
COMMIT;"""))
    state["owners"] = {}
    for handle in NEW_MODULES:
        table = registry["modules"][handle]["table"]
        if table in state["tables"]:
            state["owners"][handle] = json.loads(query('BEGIN READ ONLY; SELECT coalesce(json_agg(x),\'[]\'::json) FROM '
                '(SELECT rel_namespace::text namespace,rel_module::text module,count(*) count FROM "' + table
                + '" GROUP BY rel_namespace,rel_module) x; COMMIT;'))
    state["indexes"].sort(key=lambda x: x["name"])
    return state


def database_plan(state, registry, wanted):
    helpers = schema_helpers(wanted)
    base = state["tables"].get("compose_record")
    require(base and base["kind"] == "r", "Native Compose DAL table missing")
    missing_tables = []
    for handle in NEW_MODULES:
        entry = registry["modules"][handle]
        table = state["tables"].get(entry["table"])
        if table is None:
            missing_tables.append(entry["table"])
        else:
            require(table["kind"] == "r" and table["columns"] == base["columns"], "Existing DAL table schema collision")
        for owner in state.get("owners", {}).get(handle, []):
            require(str(owner["namespace"]) == str(registry["namespaceID"])
                    and str(owner["module"]) == str(entry.get("moduleID")), "Payroll table has another native owner")
    found = names(state["indexes"], "name")
    missing = []
    for spec in helpers.index_specs(registry):
        actual = found.get(spec["name"])
        if actual is None:
            missing.append(spec)
            continue
        require(actual["table"] == spec["table"] and all(actual[k] for k in ("unique", "valid", "ready"))
                and not actual["nullsNotDistinct"]
                and [helpers.sql_normalized(x) for x in actual["columns"]] == [helpers.sql_normalized(x) for x in spec["columns"]]
                and helpers.sql_normalized(actual["predicate"]) == helpers.sql_normalized(spec["predicate"]),
                "Existing unique index definition collision")
    return {"missingTables": missing_tables, "missingIndexes": missing}


def backup_proof(reference, wanted):
    verified = schema_helpers(wanted).verify_backup(reference)
    files = {}
    for name in ("database.dump", "runtime-private.tar.gz"):
        path = Path(verified) / name
        hasher = hashlib.sha256()
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                hasher.update(chunk)
        files[name] = {"sha256": hasher.hexdigest(), "bytes": path.stat().st_size}
    return {"reference": verified, "files": files}


def workflow_contract(path, code):
    if path is None:
        require(code is None, "Workflow code requires a reviewed workflow candidate")
        return None
    require(code == "WF-41", "Only requested WF-41 provisioning is supported")
    data = read_json(path)
    matches = [w for w in data.get("workflows", [data]) if w.get("code") == code]
    require(len(matches) == 1, "Requested workflow code is missing or duplicated")
    wanted = matches[0]
    require(re.fullmatch(r"[a-z_][a-z_0-9]*", wanted.get("handle", "")) is not None, "Invalid workflow handle")
    return wanted


def workflow_public(value):
    value = copy.deepcopy(value)
    for step in value.get("steps") or []:
        for arg in step.get("arguments") or []:
            if arg.get("target") == "headerAuthBearer":
                arg["value"] = "__RUNTIME_DOMAIN_WORKFLOW_SECRET__"
    return value


def authenticated_creator():
    """Resolve the current native bearer identity; never infer a wildcard owner."""
    request = Request("http://127.0.0.1:" + str(config()["corteza_port"]) + "/auth/oauth2/userinfo",
                      headers={"Authorization": "Bearer " + token(), "Accept": "application/json"})
    with urlopen(request, timeout=30) as response:
        require(response.status == 200, "Workflow creator authentication failed")
        return numeric(json.load(response).get("sub"))


def verify_workflow(actual, expected, creator):
    """Exact operational graph plus narrowly typed native serialization defaults."""
    require(not actual.get("issues"), "Native workflow has issues")
    metadata = {"workflowID", "createdAt", "updatedAt", "deletedAt", "createdBy", "updatedBy", "deletedBy"}
    capabilities = {"canGrant", "canUpdateWorkflow", "canDeleteWorkflow", "canUndeleteWorkflow",
                    "canExecuteWorkflow", "canManageWorkflowTriggers", "canManageWorkflowSessions"}
    def project(a, e, path=()):
        if isinstance(e, dict):
            require(isinstance(a, dict), "WF-41 object contract differs")
            for key, value in a.items():
                if key in e:
                    continue
                allowed = False
                if not path:
                    allowed = key in metadata or key == "issues" and value in (None, []) or key in capabilities and type(value) is bool
                    if key == "createdBy":
                        allowed = str(value) == str(creator)
                elif len(path) == 2 and path[0] == "steps":
                    allowed = key in ("arguments", "results") and value is None or key == "ref" and value == ""
                elif len(path) == 3 and path[0] == "steps" and path[2] == "meta":
                    allowed = key == "description" and value == ""
                elif len(path) == 2 and path[0] == "paths":
                    allowed = key == "meta" and value == {"name": "", "description": "", "visual": None}
                require(allowed, "Unexpected WF-41 native contract field")
            result = {}
            for key, value in e.items():
                if not path and key == "ownedBy" and value == "0":
                    require(str(a.get(key)) == str(creator), "WF-41 authenticated owner differs")
                    result[key] = "0"
                elif key not in a:
                    require(key == "expr" and value == "" and len(path) == 2 and path[0] == "paths", "Missing WF-41 native contract field")
                    result[key] = ""
                else:
                    result[key] = project(a[key], value, (*path, key))
            return result
        if isinstance(e, list):
            require(isinstance(a, list) and len(a) == len(e), "WF-41 graph size differs")
            return [project(x, y, (*path, str(i))) for i, (x, y) in enumerate(zip(a, e))]
        require(type(a) is type(e) and a == e, "WF-41 substantive contract differs")
        return a
    require(project(actual, expected) == expected, "WF-41 readback differs")


def deny_rules(registry, rid, *, fields=True, workflow_id=None, authenticated=False):
    ns, out = numeric(registry["namespaceID"]), []
    for handle in NEW_MODULES:
        entry = registry["modules"][handle]
        if not entry.get("moduleID"):
            continue
        mid = numeric(entry["moduleID"])
        module, record = f"corteza::compose:module/{ns}/{mid}", f"corteza::compose:record/{ns}/{mid}/*"
        out.append(rule(rid, module, "record.create", "deny"))
        out.extend(rule(rid, record, op, "deny") for op in ("update", "delete"))
        if authenticated:
            out.append(rule(rid, record, "read", "deny"))
        if fields:
            out.extend(rule(rid, f"corteza::compose:module-field/{ns}/{mid}/{numeric(f['fieldID'])}",
                            "record.value.update", "deny") for f in entry["fields"] if f.get("fieldID"))
    if workflow_id:
        resource = "corteza::automation:workflow/" + numeric(workflow_id)
        out.extend(rule(rid, resource, op, "deny") for op in ("read", "update", "delete", "triggers.manage", "sessions.manage"))
        if authenticated:
            out.append(rule(rid, resource, "execute", "deny"))
    return out


def security_registry(registry, current):
    """Protect all actual native fields, including future fields not in registry."""
    result = copy.deepcopy(registry)
    for handle in NEW_MODULES:
        if handle in current:
            result["modules"][handle]["fields"] = copy.deepcopy(current[handle]["fields"])
    return result


def permissions(rid, registry, workflow_id=None):
    resources = {r["resource"] for r in deny_rules(registry, rid, workflow_id=workflow_id)}
    ns = numeric(registry["namespaceID"])
    resources.update({"corteza::compose:module/*/*", f"corteza::compose:module/{ns}/*",
                      "corteza::compose:record/*/*/*", f"corteza::compose:record/{ns}/*/*",
                      "corteza::compose:module-field/*/*/*", f"corteza::compose:namespace/{ns}",
                      "corteza::automation:workflow/*"})
    from scripts.migration.provision_source_opening_packages import permission_rows
    rows = []
    for component in ("compose", "automation"):
        selected = sorted(r for r in resources if r.startswith("corteza::" + component))
        if selected:
            rows.extend(permission_rows(api(f"/{component}/permissions/{numeric(rid)}/rules?"
                        + urlencode([("resource", r) for r in selected]))))
    return sorted(rows, key=lambda r: (r.get("resource", ""), r.get("operation", ""), r.get("access", "")))


def preview(candidate, *, workflow=None, workflow_code=None, backup_reference=None):
    contract = candidate_contract(candidate)
    wanted = contract["wanted"]
    registry = read_json(ROOT / "config/generated/registry.json")
    frozen = names(contract["frozen"]["module_definitions"], "handle")
    require(set(frozen) <= set(registry["modules"]), "Receiver registry is older than frozen production")
    ns = numeric(registry["namespaceID"])
    inventory = list_all(f"/compose/namespace/{ns}/module/?limit=200")
    found = names(inventory, "handle")
    require(set(frozen) <= set(found), "Native receiver modules are older than frozen production")
    merged = registry_merge(registry, wanted)
    # Verify every published receiver field before any writes; extra native
    # metadata/fields remain untouched, missing or changed semantics fail closed.
    for handle, definition in frozen.items():
        entry = registry["modules"][handle]
        require(str(found[handle]["moduleID"]) == str(entry["moduleID"]), "Published native module identity collision")
        actual = api(f"/compose/namespace/{ns}/module/{numeric(entry['moduleID'])}")
        require(actual["handle"] == handle and not actual.get("issues"), "Published native module contract collision")
        actual_fields = names(actual["fields"])
        for field in entry["fields"]:
            if field.get("fieldID"):
                require(field["name"] in actual_fields and str(field["fieldID"]) == str(actual_fields[field["name"]].get("fieldID")), "Published registry/native field ID collision")
        verify_frozen_native(actual, definition, registry)
    current = {}
    for handle in TARGETS:
        entry = merged["modules"][handle]
        match = found.get(handle)
        if match is None:
            require(handle in NEW_MODULES and not entry.get("moduleID"), "Registry/native module identity missing")
            continue
        mid = numeric(match["moduleID"])
        require(not entry.get("moduleID") or str(entry["moduleID"]) == mid, "Registry/native module ID collision")
        actual = api(f"/compose/namespace/{ns}/module/{mid}")
        require(actual["handle"] == handle and actual.get("config", {}).get("dal", {}).get("ident") == entry["table"]
                and not actual.get("issues"), "Native module storage/identity collision")
        fields = names(actual["fields"])
        if handle in ADDITIONS:
            require(set(names(frozen[handle]["fields"])) <= set(fields), "Native target is older than published field contract")
        for field in entry["fields"]:
            if field.get("fieldID"):
                require(field["name"] in fields and str(field["fieldID"]) == str(fields[field["name"]].get("fieldID")), "Registry/native field ID collision")
            if field["name"] in fields:
                field["fieldID"] = numeric(fields[field["name"]]["fieldID"])
        entry["moduleID"] = mid
        current[handle] = actual
    rendering = copy.deepcopy(merged)
    for handle in NEW_MODULES:
        rendering["modules"][handle]["moduleID"] = rendering["modules"][handle]["moduleID"] or "0"
    payloads = {h: module_payload(before, wanted[h], rendering) for h, before in current.items()}
    roles = list_all("/system/roles/?limit=200")
    by_id = names(roles, "roleID")
    auth = [r for r in roles if r.get("handle") == "authenticated"]
    require(len(auth) == 1, "Authenticated fallback role missing/duplicated")
    ids = sorted(set(map(numeric, registry["roles"].values())) | {numeric(auth[0]["roleID"])})
    require(all(rid in by_id for rid in ids), "Managed native role identity missing")
    wf = workflow_contract(workflow, workflow_code)
    wf_state = None
    if wf:
        workflows = list_all("/automation/workflows/?limit=200&disabled=1")
        matches = [w for w in workflows if w.get("handle") == wf["handle"] or w.get("meta", {}).get("name", "").startswith("WF-41 ")]
        require(len(matches) <= 1, "Workflow code/handle collision")
        before = matches[0] if matches else None
        stored = registry.get("workflows", {}).get("WF-41", {})
        require(not stored.get("workflowID") or before and str(stored["workflowID"]) == str(before["workflowID"]), "Workflow registry identity collision")
        creator = authenticated_creator()
        expected = render_workflow(wf, config()["domain_workflow_secret"])
        if before:
            verify_workflow(before, expected, creator)
        wf_state = {"creatorID": creator, "definition": wf, "beforeHash": digest(before) if before else None,
                    "workflowID": numeric(before["workflowID"]) if before else None}
    database = database_state(merged)
    sql = database_plan(database, merged, wanted)
    # Preview never renders or prints actual workflow credentials.
    plan = {"candidateHash": contract["candidateHash"], "frozenHash": contract["frozenHash"],
            "namespaceHandle": contract["namespaceHandle"], "wanted": wanted,
            "registryBeforeHash": digest(registry), "registryAfter": merged,
            "inventory": inventory, "nativeBefore": current, "payloads": payloads,
            "rolesBefore": [api("/system/roles/" + rid) for rid in ids], "authenticatedID": auth[0]["roleID"],
            "permissionsBefore": {rid: permissions(rid, security_registry(merged, current), wf_state["workflowID"] if wf_state else None) for rid in ids},
            "databaseBefore": database, **sql, "workflow": wf_state,
            "backup": backup_proof(backup_reference, wanted) if backup_reference else None}
    return {"previewHash": digest(plan), "plan": plan}


def private_save(path, data, *, preserve_metadata=False):
    before = path.lstat() if preserve_metadata else None
    if before is not None:
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1, "Registry preimage must be a regular single-link file")
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.parent / ("." + path.name + "-" + uuid.uuid4().hex)
    descriptor = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    if before is not None:
        current = os.fstat(descriptor)
        if (current.st_uid, current.st_gid) != (before.st_uid, before.st_gid):
            os.fchown(descriptor, before.st_uid, before.st_gid)
        os.fchmod(descriptor, stat.S_IMODE(before.st_mode))
    with os.fdopen(descriptor, "w") as stream:
        json.dump(data, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(tmp, path)


def apply(candidate, expected_hash, backup_reference, *, workflow=None, workflow_code=None):
    require(re.fullmatch(r"[a-f0-9]{64}", expected_hash or "") and backup_reference,
            "Apply requires regenerated backup-bound preview hash")
    report = preview(candidate, workflow=workflow, workflow_code=workflow_code, backup_reference=backup_reference)
    require(report["previewHash"] == expected_hash and report["plan"]["backup"], "Stale/unbound preview; regenerate after verified backup")
    plan = report["plan"]
    helpers = schema_helpers(plan["wanted"])
    registry = copy.deepcopy(plan["registryAfter"])
    ns = numeric(registry["namespaceID"])
    snapshot = ROOT / ".runtime/payroll-provision" / uuid.uuid4().hex
    private_save(snapshot / "before.json", {**report, "registryBefore": read_json(ROOT / "config/generated/registry.json")})
    current = copy.deepcopy(plan["nativeBefore"])
    if plan["missingTables"]:
        query("BEGIN;\n" + "\n".join("CREATE TABLE IF NOT EXISTS " + helpers.ident(t)
              + " (LIKE compose_record INCLUDING ALL);" for t in plan["missingTables"]) + "\nCOMMIT;")
    role_ids = [numeric(r["roleID"]) for r in plan["rolesBefore"]]
    for handle in NEW_MODULES:
        if handle not in current:
            made = api(f"/compose/namespace/{ns}/module/", "POST", {"handle": handle,
                "name": plan["wanted"][handle]["label"], "meta": {},
                "config": {"dal": {"ident": registry['modules'][handle]['table']}, "recordRevisions": {"enabled": False}}, "fields": []})
            registry["modules"][handle]["moduleID"] = numeric(made["moduleID"])
            current[handle] = api(f"/compose/namespace/{ns}/module/{numeric(made['moduleID'])}")
            # Deny record writes before appending fields or publishing the registry.
            for rid in role_ids:
                grant(rid, deny_rules(registry, rid, fields=False, authenticated=rid == str(plan["authenticatedID"])))
    for handle in TARGETS:
        entry, before = registry["modules"][handle], current[handle]
        payload = module_payload(before, plan["wanted"][handle], registry)
        route = f"/compose/namespace/{ns}/module/{numeric(entry['moduleID'])}"
        if payload["fields"] != before["fields"]:
            api(route, "POST", payload)
        saved = api(route)
        helpers.verify_module(before, saved, payload)
        current[handle] = saved
        ids = names(saved["fields"])
        for field in entry["fields"]:
            require(field["name"] in ids, "Registry field missing from independent native readback")
            fid = numeric(ids[field["name"]]["fieldID"])
            require(not field.get("fieldID") or str(field["fieldID"]) == fid, "Native field identity changed")
            field["fieldID"] = fid
    missing = database_plan(database_state(registry), registry, plan["wanted"])
    require(not missing["missingTables"], "Dedicated native table readback missing")
    if missing["missingIndexes"]:
        query("BEGIN;\n" + "\n".join(s["sql"] for s in missing["missingIndexes"]) + "\nCOMMIT;")
    require(not database_plan(database_state(registry), registry, plan["wanted"])["missingIndexes"], "Unique index readback missing")
    wf_id = plan["workflow"]["workflowID"] if plan["workflow"] else None
    if plan["workflow"] and not wf_id:
        payload = render_workflow(plan["workflow"]["definition"], config()["domain_workflow_secret"])
        made = api("/automation/workflows/", "POST", payload)
        wf_id = numeric(made["workflowID"])
        saved = api("/automation/workflows/" + wf_id)
        verify_workflow(saved, payload, plan["workflow"]["creatorID"])
    if wf_id:
        registry.setdefault("workflows", {})["WF-41"] = {**registry.get("workflows", {}).get("WF-41", {}),
            "workflowID": wf_id, "handle": plan["workflow"]["definition"]["handle"], "stepID": "10", "executePolicySource": "corteza"}
    secured = security_registry(registry, current)
    for rid in role_ids:
        wanted = deny_rules(secured, rid, workflow_id=wf_id, authenticated=rid == str(plan["authenticatedID"]))
        existing = permissions(rid, secured, wf_id)
        missing = helpers.missing_rules(existing, wanted)
        if missing:
            grant(rid, missing)
        require(not helpers.missing_rules(permissions(rid, secured, wf_id), wanted), "Native write-deny readback differs")
        after_permissions = permissions(rid, secured, wf_id)
        target_keys = {(r["resource"], r["operation"]) for r in wanted}
        before_unrelated = [r for r in plan["permissionsBefore"][rid]
                            if (r["resource"], r["operation"]) not in target_keys]
        after_unrelated = [r for r in after_permissions if (r["resource"], r["operation"]) not in target_keys]
        require(before_unrelated == after_unrelated, "Unrelated native role matrix changed")
        saved_role = api("/system/roles/" + rid)
        require(saved_role == next(r for r in plan["rolesBefore"] if str(r["roleID"]) == rid), "Existing role matrix/labels changed")
    require(digest(read_json(ROOT / "config/generated/registry.json")) == plan["registryBeforeHash"], "Registry changed concurrently; review native results before merge")
    # No primary blueprint/design, role labels, execution grants or records are changed.
    private_save(ROOT / "config/generated/registry.json", registry, preserve_metadata=True)
    verified = preview(candidate, workflow=workflow, workflow_code=workflow_code, backup_reference=backup_reference)
    require(not verified["plan"]["missingTables"] and not verified["plan"]["missingIndexes"]
            and all(p["fields"] == verified["plan"]["nativeBefore"][h]["fields"] for h, p in verified["plan"]["payloads"].items()), "Final additive readback incomplete")
    return {"applied": True, "previewHash": expected_hash, "verifiedPreviewHash": verified["previewHash"],
            "snapshotReference": str(snapshot), "scopeSyncRequired": True,
            "moduleIDs": {h: registry["modules"][h]["moduleID"] for h in NEW_MODULES}}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate", required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--preview", action="store_true")
    mode.add_argument("--apply", action="store_true")
    parser.add_argument("--preview-hash")
    parser.add_argument("--backup-reference")
    parser.add_argument("--workflow")
    parser.add_argument("--workflow-code")
    args = parser.parse_args(argv)
    try:
        if args.apply:
            result = apply(args.candidate, args.preview_hash, args.backup_reference,
                           workflow=args.workflow, workflow_code=args.workflow_code)
        else:
            report = preview(args.candidate, workflow=args.workflow, workflow_code=args.workflow_code,
                             backup_reference=args.backup_reference)
            plan = report["plan"]
            result = {"previewHash": report["previewHash"], "applyReady": plan["backup"] is not None,
                      "newModules": [h for h in NEW_MODULES if h not in plan["nativeBefore"]],
                      "appendFields": {h: [f["name"] for f in p["fields"] if f["name"] not in names(plan["nativeBefore"][h]["fields"])] for h, p in plan["payloads"].items()},
                      "missingTables": plan["missingTables"], "missingIndexes": [s["name"] for s in plan["missingIndexes"]],
                      "workflowCode": "WF-41" if plan["workflow"] else None, "scopeSyncRequired": True}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except ProvisionRejected as error:
        print("Payroll provisioning rejected: " + str(error), file=sys.stderr)
        return 1
    except Exception:
        # Native errors may echo submitted workflow bodies or private runtime data.
        print("Payroll native API/DDL/backup check failed; private response details are not printed.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
