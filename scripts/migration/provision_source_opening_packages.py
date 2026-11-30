#!/usr/bin/env python3
"""Provision only verified source-opening package metadata; inspect is read-only.

No records, pages, workflows or existing role memberships are changed. Apply
requires the SHA from inspect and a fresh backup made by scripts/deploy/backup.py.
Use --desired-blueprint for the reviewed candidate before its targeted merge.
"""
from __future__ import annotations

import argparse
import copy
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import uuid
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/config"))
from common import api, config, grant, query, read_json, rule, write_json  # noqa: E402
from generate import native_field  # noqa: E402
from scripts.runtime.runtime import PG_BIN  # noqa: E402

SOURCE = "source_package_snapshots"
TABLE = "epilaniya_source_package_snapshots"
HANDLES = (SOURCE, "client_products", "client_product_units")
NEW_FIELDS = {"client_products": ("source_snapshot_id", "branch_id"),
              "client_product_units": ("source_pool_key",)}
OPTIONAL = ("sale_item_id", "template_id")
STATES = ("frozen", "pending_source")
SOURCE_NAMES = {"network_id", "client_id", "branch_id", "import_run_id", "operation_id",
                "source_system", "source_tenant", "source_instance_id", "source_key",
                "source_file_sha256", "number", "title", "status", "link_status",
                "captured_at", "balance_json", "rules_json", "raw_source_json"}
KEYS = {SOURCE: [["network_id", "source_key"],
                 ["network_id", "source_system", "source_tenant", "source_instance_id"]],
        "client_products": [["source_snapshot_id"]],
        "client_product_units": [["client_product_id", "source_pool_key"]]}


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode()).hexdigest()


def ident(value):
    if not re.fullmatch(r"[a-z_][a-z_0-9]*", value):
        raise RuntimeError("Unsafe SQL identifier")
    return '"' + value + '"'


def numeric(value):
    if not re.fullmatch(r"[1-9][0-9]*", str(value)):
        raise RuntimeError("Missing or invalid native ID")
    return str(value)


def by_name(fields):
    output = {field["name"]: field for field in fields}
    if len(output) != len(fields):
        raise RuntimeError("Duplicate field names")
    return output


def definitions(blueprint):
    return {module["handle"]: module for module in blueprint["module_definitions"]}


def desired_modules(blueprint):
    modules = definitions(blueprint)
    wanted = {handle: modules[handle] for handle in HANDLES}
    source = wanted[SOURCE]
    fields = by_name(source["fields"])
    if set(fields) != SOURCE_NAMES or source["write_mode"] != "command":
        raise RuntimeError("Source module differs from reviewed contract")
    if any(field["required"] != (name != "client_id") for name, field in fields.items()):
        raise RuntimeError("Source required fields differ from reviewed contract")
    if fields["branch_id"].get("reference") != "branches":
        raise RuntimeError("Source direct branch reference is required")
    source_refs = {'network_id': 'networks', 'client_id': 'clients', 'branch_id': 'branches',
                   'import_run_id': 'import_runs', 'operation_id': 'business_operations'}
    for name, field in fields.items():
        logical = ('R:' + source_refs[name] if name in source_refs else
                   'J' if name.endswith('_json') else 'T' if name == 'captured_at' else 'S')
        if (field['logical_type'] != logical or not field.get('read_only')
                or (name in source_refs and field.get('reference') != source_refs[name])
                or (logical == 'J' and not field.get('json_encoded'))):
            raise RuntimeError('Source field type differs: ' + name)
    for handle, names in NEW_FIELDS.items():
        current = by_name(wanted[handle]["fields"])
        if wanted[handle]["write_mode"] != "command":
            raise RuntimeError("Products must remain command-owned")
        for name in names:
            logical = 'R:' + SOURCE if name == 'source_snapshot_id' else 'R:branches' if name == 'branch_id' else 'S'
            if current[name]["required"] or current[name]['logical_type'] != logical:
                raise RuntimeError("New source fields must be optional")
    product = by_name(wanted["client_products"]["fields"])
    if product["source_snapshot_id"].get("reference") != SOURCE:
        raise RuntimeError("Source snapshot reference differs")
    if any(product[name]["required"] for name in OPTIONAL):
        raise RuntimeError("Ordinary sale refs must be optional in shared storage")
    if not all(state in product["state"]["options"] for state in STATES):
        raise RuntimeError("Source states are missing")
    for handle, keys in KEYS.items():
        if not all(key in wanted[handle]["unique_keys"] for key in keys):
            raise RuntimeError("Source unique keys are missing")
    return wanted


def merged_metadata(blueprint, registry, wanted):
    """Keep unrelated blueprint/registry keys, module fields and future states."""
    b, r = copy.deepcopy(blueprint), copy.deepcopy(registry)
    modules = definitions(b)
    if SOURCE not in modules:
        b["module_definitions"].append(copy.deepcopy(wanted[SOURCE]))
        modules[SOURCE] = b["module_definitions"][-1]
    else:
        current = modules[SOURCE]
        if current["write_mode"] != "command":
            raise RuntimeError("Existing source module has another write mode")
        fields = by_name(current["fields"])
        for field in wanted[SOURCE]["fields"]:
            if field["name"] not in fields:
                current["fields"].append(copy.deepcopy(field))
            elif any(fields[field['name']].get(key) != field.get(key) for key in
                     ('logical_type', 'corteza_kind', 'required', 'reference', 'multi', 'json_encoded')):
                raise RuntimeError("Existing source definition differs: " + field["name"])
    for handle, names in NEW_FIELDS.items():
        current, desired = modules[handle], by_name(wanted[handle]["fields"])
        fields = by_name(current["fields"])
        for name in names:
            if name not in fields:
                current["fields"].append(copy.deepcopy(desired[name]))
            elif fields[name].get("logical_type") != desired[name]["logical_type"]:
                raise RuntimeError("Existing source field definition differs: " + name)
        if handle == "client_products":
            for name in OPTIONAL:
                fields[name]["required"] = False
            for state in STATES:
                fields["state"]["options"].setdefault(state, desired["state"]["options"][state])
        for key in KEYS[handle]:
            if key not in current["unique_keys"]:
                current["unique_keys"].append(copy.deepcopy(key))
    if SOURCE not in r["modules"]:
        r["modules"][SOURCE] = {"moduleID": None, "table": TABLE, "writeMode": "command",
                                 "fields": [], "uniqueKeys": [], "versioned": False, "checks": []}
    for handle in HANDLES:
        module, entry = modules[handle], r["modules"][handle]
        if entry["writeMode"] != "command" or (handle == SOURCE and entry["table"] != TABLE):
            raise RuntimeError("Registry storage/write mode collision")
        existing = by_name(entry["fields"])
        names = SOURCE_NAMES if handle == SOURCE else set(NEW_FIELDS[handle])
        for field in module["fields"]:
            name = field["name"]
            if name in names and name not in existing:
                entry["fields"].append(copy.deepcopy(field))
        if handle == "client_products":
            for name in OPTIONAL:
                existing[name]["required"] = False
            for state in STATES:
                existing["state"]["options"].setdefault(state, by_name(module["fields"])["state"]["options"][state])
        for key in KEYS[handle]:
            if key not in entry["uniqueKeys"]:
                entry["uniqueKeys"].append(copy.deepcopy(key))
        if handle == SOURCE:
            for check in module["checks"]:
                if check not in entry["checks"]:
                    entry["checks"].append(check)
    # select_definitions carries enum labels separately from the module fields.
    selects = b.get("select_definitions", {})
    if isinstance(selects, dict) and isinstance(selects.get("product_state"), dict):
        for state in STATES:
            selects["product_state"].setdefault(state, by_name(modules["client_products"]["fields"])["state"]["options"][state])
    b["stats"]["modules"] = len(b["module_definitions"])
    b["stats"]["fields"] = sum(len(module["fields"]) for module in b["module_definitions"])
    return b, r


def module_payload(current, desired, registry, handle):
    payload = {key: copy.deepcopy(current[key]) for key in ("handle", "name", "meta", "config", "updatedAt") if key in current}
    payload["fields"] = copy.deepcopy(current["fields"])
    fields, wanted = by_name(payload["fields"]), by_name(desired["fields"])
    names = list(wanted) if handle == SOURCE else NEW_FIELDS[handle]
    for name in names:
        rendered = native_field(wanted[name], registry)
        if name not in fields:
            payload["fields"].append(rendered)
            continue
        actual = fields[name]
        for key in ("kind", "isRequired", "isMulti", "options", "defaultValue"):
            if actual.get(key) != rendered.get(key):
                raise RuntimeError("Native source field collision: " + handle + "." + name)
    if handle == "client_products":
        for name in OPTIONAL:
            if fields[name]["kind"] != "Record":
                raise RuntimeError("Ordinary sale reference type changed")
            fields[name]["isRequired"] = False
        state = fields["state"]
        if state["kind"] != "Select" or not isinstance(state.get("options", {}).get("options"), list):
            raise RuntimeError("Product state options are malformed")
        existing = {option["value"] for option in state["options"]["options"]}
        for value in STATES:
            if value not in existing:
                state["options"]["options"].append({"value": value, "text": wanted["state"]["options"][value]})
    return payload


def stable(value):
    return {key: native_field_value(key, item) for key, item in value.items() if key != "updatedAt"}


def native_field_value(key, value):
    """Compare exact semantics after Corteza's documented JSON zero values."""
    if key == "config" and isinstance(value, dict):
        value = copy.deepcopy(value)
        value.setdefault("privacy", {"usageDisclosure": ""})
        value.setdefault("recordRevisions", {"enabled": False})
    if key == "expressions" and isinstance(value, dict):
        value = {name: item for name, item in value.items()
                 if not (name in ("validators", "sanitizers", "formatters") and item == [])}
    if key == "options" and isinstance(value, dict) and isinstance(value.get("options"), list):
        value = copy.deepcopy(value)
        for option in value["options"]:
            if isinstance(option, dict):
                option.setdefault("style", {"backgroundColor": "", "textColor": ""})
    return value


def verify_module(before, after, expected):
    if after.get("issues"):
        raise RuntimeError("Native module has DAL issues")
    for key in ("moduleID", "handle", "name", "meta", "config"):
        if after.get(key) != before.get(key):
            raise RuntimeError("Native module metadata changed: " + key)
    expected_fields, actual = by_name(expected["fields"]), by_name(after["fields"])
    if set(expected_fields) != set(actual):
        raise RuntimeError("Native field readback set differs")
    original = by_name(before["fields"])
    for name, field in expected_fields.items():
        if name in original:
            if stable(actual[name]) != stable(field):
                raise RuntimeError("Existing native field changed: " + name)
        else:
            numeric(actual[name].get("fieldID"))
            for key, value in field.items():
                if key not in ("fieldID", "updatedAt") and native_field_value(key, actual[name].get(key)) != native_field_value(key, value):
                    raise RuntimeError("New native field readback differs: " + name + "." + key)


def database_state(registry):
    tables = {registry["modules"][h]["table"] for h in HANDLES} | {"compose_record"}
    for table in tables:
        ident(table)
    literals = ",".join("'" + table + "'" for table in sorted(tables))
    sql = f"""BEGIN READ ONLY;
SELECT json_build_object('tables', coalesce((SELECT json_object_agg(c.relname,
 json_build_object('kind',c.relkind,'columns',(SELECT json_agg(json_build_array(a.attname,
 format_type(a.atttypid,a.atttypmod),a.attnotnull) ORDER BY a.attnum) FROM pg_attribute a
 WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped))) FROM pg_class c JOIN pg_namespace n
 ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname IN ({literals})), '{{}}'::json),
 'indexes',coalesce((SELECT json_agg(json_build_object('name',ic.relname,'table',tc.relname,
 'unique',i.indisunique,'valid',i.indisvalid,'ready',i.indisready,
 'nullsNotDistinct',coalesce((to_jsonb(i)->>'indnullsnotdistinct')::boolean,false),
 'columns',(SELECT json_agg(pg_get_indexdef(i.indexrelid,k,true) ORDER BY k)
 FROM generate_series(1,i.indnatts) k),'predicate',pg_get_expr(i.indpred,i.indrelid),
 'definition',pg_get_indexdef(i.indexrelid))) FROM pg_index i JOIN pg_class ic ON ic.oid=i.indexrelid
 JOIN pg_class tc ON tc.oid=i.indrelid JOIN pg_namespace n ON n.oid=tc.relnamespace
 WHERE n.nspname='public' AND (tc.relname IN ({literals})
 OR ic.relname LIKE 'epi_uq_source_package_snapshots_%'
 OR ic.relname LIKE 'epi_uq_client_products_%'
 OR ic.relname LIKE 'epi_uq_client_product_units_%')), '[]'::json));
COMMIT;"""
    state = json.loads(query(sql))
    state['sourceOwners'] = []
    if TABLE in state['tables']:
        state['sourceOwners'] = json.loads(query(
            'BEGIN READ ONLY;\nSELECT coalesce(json_agg(owner),\'[]\'::json) FROM '
            '(SELECT rel_namespace::text AS namespace, rel_module::text AS module, count(*) AS count '
            'FROM ' + ident(TABLE) + ' GROUP BY rel_namespace,rel_module) owner;\nCOMMIT;'))
    state['indexes'].sort(key=lambda index: index['name'])
    state['sourceOwners'].sort(key=lambda owner: (owner['namespace'], owner['module']))
    return state


def index_specs(registry):
    output = []
    for handle in HANDLES:
        entry = registry["modules"][handle]
        if not entry.get("moduleID"):
            continue
        mid, table = numeric(entry["moduleID"]), entry["table"]
        for keys in KEYS[handle]:
            position = entry["uniqueKeys"].index(keys)
            name = "epi_uq_" + handle + "_" + str(position)
            columns = ['("values"->\'' + key + "'->>0)" for key in keys]
            predicate = "deleted_at IS NULL AND rel_module=" + mid
            output.append({"name": name, "table": table, "columns": columns, "predicate": predicate,
                           "sql": "CREATE UNIQUE INDEX IF NOT EXISTS " + ident(name) + " ON " + ident(table)
                           + " (" + ",".join(columns) + ") WHERE " + predicate + ";"})
    return output


def sql_normalized(value):
    value = re.sub(r"'([0-9]+)'::(?:bigint|integer)\s*\)::numeric", r'\1)', value or '')
    value = re.sub(r"'([0-9]+)'::(?:bigint|integer)", r'\1', value or '')
    return re.sub(r'[\s()"]|::(?:text|bigint|integer)', '', value).lower()


def permission_rows(value):
    return value if isinstance(value, list) else value.get('set', value.get('rules', []))


def missing_rules(existing, desired):
    rows = permission_rows(existing)
    return [expected for expected in desired if not any(
        all(str(actual.get(key)) == str(value) for key, value in expected.items()) for actual in rows)]


def validate_database(state, registry):
    tables = state["tables"]
    base = tables["compose_record"]["columns"]
    for handle in HANDLES:
        table = registry["modules"][handle]["table"]
        if table not in tables:
            if handle != SOURCE:
                raise RuntimeError("Existing product table is missing")
            continue
        if tables[table]["kind"] != "r" or tables[table]["columns"] != base:
            raise RuntimeError("Dedicated table structure differs: " + table)
    for owner in state.get('sourceOwners', []):
        if (str(owner['namespace']) != str(registry['namespaceID'])
                or str(owner['module']) != str(registry['modules'][SOURCE].get('moduleID'))):
            raise RuntimeError('Source table contains records of another native owner')
    indexes = {index["name"]: index for index in state["indexes"]}
    missing = []
    for spec in index_specs(registry):
        actual = indexes.get(spec["name"])
        if actual is None:
            missing.append(spec)
            continue
        if (actual["table"] != spec["table"] or not all(actual[k] for k in ("unique", "valid", "ready"))
                or actual["nullsNotDistinct"] or len(actual["columns"]) != len(spec["columns"])
                or [sql_normalized(x) for x in actual["columns"]] != [sql_normalized(x) for x in spec["columns"]]
                or sql_normalized(actual["predicate"]) != sql_normalized(spec["predicate"])):
            raise RuntimeError("Existing source index definition differs: " + spec["name"])
    return missing


def eligible_roles(registry):
    output = []
    for handle, rid in sorted(registry["roles"].items()):
        role = api("/system/roles/" + numeric(rid))
        labels = role.get("labels") or {}
        if labels.get("epilaniya-namespace") != str(registry["namespaceID"]):
            continue
        try:
            access = json.loads(labels.get("epilaniya-access", "null"))
        except (ValueError, TypeError):
            continue
        if not isinstance(access, dict) or not isinstance(access.get("readableModules"), list):
            continue
        if "client_products" in access["readableModules"]:
            output.append({"handle": handle, "role": role, "access": access})
    return output


def acl_rules(registry, rid):
    ns, rules = numeric(registry["namespaceID"]), []
    mid = numeric(registry["modules"][SOURCE]["moduleID"])
    module = f"corteza::compose:module/{ns}/{mid}"
    record = f"corteza::compose:record/{ns}/{mid}/*"
    rules.extend(rule(rid, module, op) for op in ("read", "records.search"))
    rules.append(rule(rid, module, "record.create", "deny"))
    rules.extend(rule(rid, record, op, "deny") for op in ("update", "delete"))
    for handle in HANDLES:
        entry = registry["modules"][handle]
        names = SOURCE_NAMES if handle == SOURCE else NEW_FIELDS[handle]
        for field in entry["fields"]:
            if field["name"] in names:
                resource = f"corteza::compose:module-field/{ns}/{numeric(entry['moduleID'])}/{numeric(field['fieldID'])}"
                rules.append(rule(rid, resource, "record.value.update", "deny"))
    return rules


def inspect(desired_path=None):
    blueprint = read_json(ROOT / "config/design/04-configuration-blueprint.json")
    registry = read_json(ROOT / "config/generated/registry.json")
    desired = desired_modules(read_json(desired_path or ROOT / "config/design/04-configuration-blueprint.json"))
    merged_blueprint, merged_registry = merged_metadata(blueprint, registry, desired)
    ns = numeric(registry["namespaceID"])
    found = api(f"/compose/namespace/{ns}/module/?limit=200")["set"]
    matching = [module for module in found if module["handle"] == SOURCE]
    if len(matching) > 1:
        raise RuntimeError("Duplicate source native modules")
    current, payloads = {}, {}
    for handle in HANDLES:
        entry = merged_registry["modules"][handle]
        if handle == SOURCE:
            actual_id = matching[0]["moduleID"] if matching else None
            if entry.get("moduleID") and str(entry["moduleID"]) != str(actual_id):
                raise RuntimeError("Source module identity differs")
            entry["moduleID"] = actual_id
        if not entry.get("moduleID"):
            continue
        module = api(f"/compose/namespace/{ns}/module/{numeric(entry['moduleID'])}")
        if module["handle"] != handle or module.get("config", {}).get("dal", {}).get("ident") != entry["table"]:
            raise RuntimeError("Native module identity/storage differs: " + handle)
        if module.get("issues"):
            raise RuntimeError("Existing native module has DAL issues")
        live_fields = by_name(module['fields'])
        for field in entry['fields']:
            if field.get('fieldID') and (field['name'] not in live_fields
                    or str(field['fieldID']) != str(live_fields[field['name']].get('fieldID'))):
                raise RuntimeError('Registry/native field ID collision: ' + handle + '.' + field['name'])
        current[handle] = module
    # No source ID exists yet. Use a stable placeholder only for inspect's plan.
    rendering = copy.deepcopy(merged_registry)
    rendering["modules"][SOURCE]["moduleID"] = rendering["modules"][SOURCE]["moduleID"] or "0"
    for handle, module in current.items():
        payloads[handle] = module_payload(module, desired[handle], rendering, handle)
    state = database_state(merged_registry)
    missing = validate_database(state, merged_registry)
    roles = eligible_roles(registry)
    resources = set()
    for handle, module in current.items():
        mid = numeric(module['moduleID'])
        resources.update((f'corteza::compose:module/{ns}/{mid}',
                          f'corteza::compose:record/{ns}/{mid}/*'))
        resources.update(f'corteza::compose:module-field/{ns}/{mid}/{numeric(field["fieldID"])}'
                         for field in module['fields'])
    # Native FindRules without resource filters returns only exact generic
    # resources; it does not include concrete module and field ACL entries.
    filters = urlencode([('resource', value) for value in sorted(resources)])
    permissions = {str(rid): sorted(permission_rows(api(f"/compose/permissions/{numeric(rid)}/rules?{filters}")),
                                    key=lambda row: (row.get('resource', ''), row.get('operation', ''), row.get('access', '')))
                   for rid in registry["roles"].values()}
    plan = {"namespaceID": ns, "desired": desired, "nativeBefore": current,
            "payloads": payloads, "databaseBefore": state, "missingIndexes": missing,
            "sourceTableNeeded": TABLE not in state["tables"], "sourceModuleNeeded": SOURCE not in current,
            "eligibleRoles": roles, "permissionsBefore": permissions,
            "blueprintBeforeHash": digest(blueprint), "registryBeforeHash": digest(registry),
            "blueprintAfter": merged_blueprint, "registryAfter": merged_registry}
    return {"planSHA256": digest(plan), "plan": plan}


def verify_backup(reference, now=None):
    folder = Path(reference).resolve(strict=True)
    if not folder.is_relative_to((ROOT / ".runtime/backups").resolve()):
        raise RuntimeError("Backup reference must belong to this installation")
    now = now or dt.datetime.now(dt.timezone.utc).timestamp()
    files = [folder / "database.dump", folder / "runtime-private.tar.gz"]
    for path in files:
        if (path.is_symlink() or not path.is_file() or not path.stat().st_size
                or path.stat().st_mode & 0o077 or not 0 <= now - path.stat().st_mtime <= 1800):
            raise RuntimeError("A fresh complete backup (at most 30 minutes old) is required")
    subprocess.run([str(PG_BIN / "pg_restore"), "--list", str(files[0])], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    with tarfile.open(files[1], "r:gz") as archive:
        member = archive.extractfile("environment.json")
        if member is None:
            raise RuntimeError("Backup runtime environment is missing")
        saved, live = json.load(member), config()
        if any(saved.get(key) != live.get(key) for key in
               ("database", "database_user", "postgres_port", "corteza_port")):
            raise RuntimeError("Backup belongs to another installation")
    return str(folder)


def private_snapshot(report, backup_reference):
    blueprint = read_json(ROOT / 'config/design/04-configuration-blueprint.json')
    registry = read_json(ROOT / 'config/generated/registry.json')
    if (digest(blueprint) != report['plan']['blueprintBeforeHash']
            or digest(registry) != report['plan']['registryBeforeHash']):
        raise RuntimeError('Local metadata changed before provisioning')
    folder = ROOT / ".runtime/source-opening-provision" / (dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid.uuid4().hex)
    folder.mkdir(parents=True, mode=0o700)
    descriptor = os.open(folder / "before.json", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, "w") as stream:
        json.dump({**report, "backupReference": backup_reference,
                   'blueprintBefore': blueprint, 'registryBefore': registry}, stream, ensure_ascii=False, indent=2)
    return str(folder)


def apply(expected_sha, backup_reference, desired_path=None):
    if not re.fullmatch(r"[a-f0-9]{64}", expected_sha or "") or not backup_reference:
        raise RuntimeError("Apply requires expected plan SHA and fresh backup reference")
    backup_reference = verify_backup(backup_reference)
    report = inspect(desired_path)
    if report["planSHA256"] != expected_sha:
        raise RuntimeError("Plan changed; inspect and review it again")
    snapshot = private_snapshot(report, backup_reference)
    plan = report["plan"]
    registry = copy.deepcopy(plan["registryAfter"])
    ns, desired = numeric(registry["namespaceID"]), plan["desired"]
    if plan["sourceTableNeeded"]:
        query("BEGIN;\nCREATE TABLE IF NOT EXISTS " + ident(TABLE) + " (LIKE compose_record INCLUDING ALL);\nCOMMIT;")
    current = copy.deepcopy(plan["nativeBefore"])
    if SOURCE not in current:
        created = api(f"/compose/namespace/{ns}/module/", "POST", {
            "handle": SOURCE, "name": desired[SOURCE]["label"], "meta": {},
            "config": {"dal": {"ident": TABLE}, "recordRevisions": {"enabled": False}}, "fields": []})
        registry["modules"][SOURCE]["moduleID"] = numeric(created["moduleID"])
        current[SOURCE] = api(f"/compose/namespace/{ns}/module/{created['moduleID']}")
    for handle in HANDLES:
        entry, before = registry["modules"][handle], current[handle]
        payload = module_payload(before, desired[handle], registry, handle)
        route = f"/compose/namespace/{ns}/module/{numeric(entry['moduleID'])}"
        if payload["fields"] != before["fields"]:
            saved = api(route, "POST", payload)
            if saved.get("issues"):
                raise RuntimeError("Native module reported DAL issues")
        saved = api(route)
        verify_module(before, saved, payload)
        ids = by_name(saved["fields"])
        for field in entry["fields"]:
            if field["name"] not in ids:
                raise RuntimeError("Registry field absent from native readback")
            if field.get("fieldID") and str(field["fieldID"]) != str(ids[field["name"]]["fieldID"]):
                raise RuntimeError("Registry/native field ID collision")
            field["fieldID"] = ids[field["name"]]["fieldID"]
    state = database_state(registry)
    missing = validate_database(state, registry)
    if missing:
        query("BEGIN;\n" + "\n".join(spec["sql"] for spec in missing) + "\nCOMMIT;")
    if validate_database(database_state(registry), registry):
        raise RuntimeError("Source unique index readback is incomplete")
    for rid in registry["roles"].values():
        missing = missing_rules(plan['permissionsBefore'][str(rid)], acl_rules(registry, str(rid)))
        if missing:
            grant(str(rid), missing)
    for selected in plan["eligibleRoles"]:
        role, access = copy.deepcopy(selected["role"]), copy.deepcopy(selected["access"])
        if SOURCE in access["readableModules"]:
            continue
        access["readableModules"].append(SOURCE)
        labels = copy.deepcopy(role["labels"])
        labels["epilaniya-access"] = json.dumps(access, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        payload = {key: role[key] for key in ("handle", "name", "meta", "updatedAt") if key in role}
        payload["labels"] = labels
        api("/system/roles/" + numeric(role["roleID"]), "PUT", payload)
        saved = api("/system/roles/" + numeric(role["roleID"]))
        if saved.get("labels") != labels or any(saved.get(key) != role.get(key) for key in ("handle", "name", "meta")):
            raise RuntimeError("Role label readback differs")
    # Recheck local files immediately before targeted merge, preserving concurrent edits.
    if digest(read_json(ROOT / "config/generated/registry.json")) != plan["registryBeforeHash"] or digest(read_json(ROOT / "config/design/04-configuration-blueprint.json")) != plan["blueprintBeforeHash"]:
        raise RuntimeError("Local metadata changed during provisioning; merge requires review")
    write_json(ROOT / "config/generated/registry.json", registry)
    write_json(ROOT / "config/design/04-configuration-blueprint.json", plan["blueprintAfter"])
    verified = verify(desired_path)
    return {"passed": True, "planSHA256": expected_sha, "backupReference": backup_reference,
            "snapshotReference": snapshot, "moduleID": registry["modules"][SOURCE]["moduleID"],
            "scopeSyncRequired": True, "eligibleRoleIDs": [x["role"]["roleID"] for x in plan["eligibleRoles"]],
            "verification": verified}


def verify(desired_path=None):
    report = inspect(desired_path)
    plan, failures = report["plan"], []
    for handle in HANDLES:
        before = plan["nativeBefore"].get(handle)
        if before is None or before["fields"] != plan["payloads"][handle]["fields"]:
            failures.append("native:" + handle)
    if plan["sourceTableNeeded"] or plan["missingIndexes"]:
        failures.append("database")
    registry = read_json(ROOT / "config/generated/registry.json")
    if digest(registry) != digest(plan["registryAfter"]):
        failures.append("registry")
    if digest(read_json(ROOT / "config/design/04-configuration-blueprint.json")) != digest(plan["blueprintAfter"]):
        failures.append("blueprint")
    for selected in plan["eligibleRoles"]:
        if SOURCE not in selected["access"]["readableModules"]:
            failures.append("role-label:" + selected["role"]["roleID"])
    if SOURCE in plan["nativeBefore"]:
        for rid in registry["roles"].values():
            if missing_rules(plan["permissionsBefore"][str(rid)], acl_rules(registry, str(rid))):
                failures.append("acl:" + str(rid))
    if failures:
        raise RuntimeError("Provisioning verification failed: " + ",".join(failures))
    return {"passed": True, "planSHA256": report["planSHA256"], "scopeSyncRequired": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("inspect", "apply", "verify"), nargs="?", default="inspect")
    parser.add_argument("--desired-blueprint", type=Path)
    parser.add_argument("--expect-plan-sha256")
    parser.add_argument("--backup-reference")
    args = parser.parse_args()
    if args.mode == "apply":
        result = apply(args.expect_plan_sha256, args.backup_reference, args.desired_blueprint)
    elif args.mode == "verify":
        result = verify(args.desired_blueprint)
    else:
        result = inspect(args.desired_blueprint)
        plan = result['plan']
        # Keep the CLI review bounded. Full before/after state is retained in the
        # private apply snapshot, not repeated as megabytes of terminal output.
        result = {'planSHA256': result['planSHA256'], 'namespaceID': plan['namespaceID'],
                  'sourceModuleNeeded': plan['sourceModuleNeeded'],
                  'sourceTableNeeded': plan['sourceTableNeeded'],
                  'appendFields': NEW_FIELDS, 'optionalRefs': OPTIONAL, 'extendStates': STATES,
                  'uniqueKeys': KEYS, 'missingIndexes': plan['missingIndexes'],
                  'eligibleRoleIDs': [item['role']['roleID'] for item in plan['eligibleRoles']],
                  'scopeSyncRequired': True, 'readOnly': True}
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
