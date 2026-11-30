#!/usr/bin/env python3
"""Targeted, fail-closed native provisioning for WF-34.

``plan`` is read-only apart from a private baseline snapshot. ``apply`` requires
that exact baseline and an independently verified database/runtime backup. It
never invokes the broad config apply/seed scripts or rewrites source records.
Run this script *on* the approved Epilaniya host, not against a forwarded API.
"""

from __future__ import annotations

import argparse
import copy
import datetime as dt
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts/config"))
sys.path.insert(0, str(ROOT))

from common import REGISTRY, api, config, query, read_json, rule  # noqa: E402
from scripts.runtime.runtime import PG_BIN, private_json  # noqa: E402

TEMPLATE_DEFAULT = Path(__file__).with_name("wf34-template.json")
SNAPSHOTS = ROOT / ".runtime/snapshots"
GUARD_HANDLE = "epilaniya-application-guard"
FIELD_NAME = "operator_correction_json"
WORKFLOW_CODE = "WF-34"
SOURCE_FIELDS = {"source_key", "source_visit_json", "content_hash", "branch_id", "network_id"}
WORKFLOW_DENIES = ("read", "update", "delete", "triggers.manage", "sessions.manage")
BASE_ROLE_HANDLES = (
    "epilaniya-manager", "epilaniya-administrator", "epilaniya-call-center",
    "epilaniya-master", "epilaniya-accountant", "epilaniya-marketer",
    "epilaniya-integration", "epilaniya-configurator", "epilaniya-auditor",
    "epilaniya-owner", "epilaniya-system", "epilaniya-online-booking",
    "epilaniya-migration-operator",
)


def require_id(value: object, label: str) -> str:
    result = str(value or "")
    if not result.isdigit() or int(result) <= 0:
        raise RuntimeError(f"Missing or invalid {label}")
    return result


def digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode()).hexdigest()


def scalar(row: dict, name: str) -> str | None:
    values = row.get("values", {}).get(name, [])
    return str(values[0]) if values else None


def response_set(value: object) -> list[dict]:
    if not isinstance(value, dict) or not isinstance(value.get("set"), list):
        raise RuntimeError("Unexpected native collection response")
    return value["set"]


def one(rows: list[dict], key: str, value: str, label: str) -> dict | None:
    found = [row for row in rows if str(row.get(key)) == value]
    if len(found) > 1:
        raise RuntimeError(f"Duplicate {label}")
    return found[0] if found else None


def field_semantics(field: dict) -> dict:
    keys = ("fieldID", "name", "kind", "label", "isRequired", "isMulti",
            "options", "config", "expressions", "defaultValue")
    return {key: field.get(key) for key in keys}


def correction_field_matches(native_field: dict, template_field: dict) -> bool:
    wanted = {**template_field, "fieldID": native_field.get("fieldID")}
    native = field_semantics(native_field)
    expected = field_semantics(wanted)
    config = copy.deepcopy(native.get("config") or {})
    if config.pop("privacy", {}) not in ({}, {"usageDisclosure": ""}):
        return False
    if config.pop("recordRevisions", {}) not in ({}, {"enabled": False}):
        return False
    native["config"] = config
    expressions = native.get("expressions") or {}
    if any(expressions.get(name, []) != [] for name in
           ("validators", "sanitizers", "formatters")) or \
            set(expressions) - {"validators", "sanitizers", "formatters"}:
        return False
    native["expressions"] = expected["expressions"]
    return native == expected


def workflow_semantics(row: dict) -> dict:
    # Corteza fills harmless defaults and sets ownedBy to the creator on POST.
    # Compare the execution graph, arguments (including the private bridge
    # credential), and all user-visible descriptions exactly after normalization.
    steps = [{"stepID": step.get("stepID"), "kind": step.get("kind"),
              "ref": step.get("ref") or "",
              "meta": {"name": (step.get("meta") or {}).get("name"),
                       "description": (step.get("meta") or {}).get("description") or "",
                       "visual": (step.get("meta") or {}).get("visual")},
              "arguments": step.get("arguments") or [],
              "results": step.get("results") or []}
             for step in row.get("steps", [])]
    paths = [{"parentID": path.get("parentID"), "childID": path.get("childID"),
              "expr": path.get("expr") or "",
              "meta": {"name": (path.get("meta") or {}).get("name") or "",
                       "description": (path.get("meta") or {}).get("description") or "",
                       "visual": (path.get("meta") or {}).get("visual")}}
             for path in row.get("paths", [])]
    return {key: row.get(key) for key in ("handle", "meta", "enabled", "trace",
                                          "keepSessions", "runAs", "scope")} | {
        "steps": steps, "paths": paths,
    }


def workflow_payload(blueprint: dict, secret: str) -> dict:
    payload = copy.deepcopy(blueprint["workflowNative"])
    values = [argument for step in payload["steps"] for argument in step.get("arguments", [])
              if argument.get("target") == "headerAuthBearer"]
    if len(values) != 1 or values[0].get("value") != "__RUNTIME_DOMAIN_WORKFLOW_SECRET__":
        raise RuntimeError("WF-34 template bridge secret placeholder differs from approved form")
    values[0]["value"] = secret
    callbacks = [argument.get("value") for step in payload["steps"] for argument in step.get("arguments", [])
                 if argument.get("target") == "url"]
    if callbacks != ["http://127.0.0.1:18083/internal/workflows/WF-34"]:
        raise RuntimeError("WF-34 bridge callback URL differs from approved loopback target")
    return payload


def exact_rules(component: str, role_id: str, resource: str) -> list[dict]:
    rows = api(f"/{component}/permissions/{role_id}/rules?" + urlencode({"resource": resource}))
    if not isinstance(rows, list):
        raise RuntimeError("Unexpected permission readback")
    return sorted(({"roleID": str(row["roleID"]), "resource": row["resource"],
                    "operation": row["operation"], "access": row["access"]}
                   for row in rows if row.get("resource") == resource),
                  key=lambda item: (item["operation"], item["roleID"]))


def reject_unmanaged_allows(resource: str, operations: tuple[str, ...], managed_role_ids: list[str]) -> None:
    ids = ",".join(require_id(role_id, "managed role ID") for role_id in managed_role_ids)
    if not resource.startswith(("corteza::compose:module-field/", "corteza::automation:workflow/")):
        raise RuntimeError("Unsupported resource for native allow audit")
    if not all(character.isalnum() or character in ":/_-*" for character in resource):
        raise RuntimeError("Invalid native resource identifier")
    ops = ",".join("'" + operation + "'" for operation in operations)
    count = query("SELECT count(*) FROM rbac_rules WHERE resource='" + resource +
                  "' AND operation IN (" + ops + ") AND access=1 AND rel_role NOT IN (" + ids + ")")
    if int(count or "0"):
        raise RuntimeError("WF-34 target has an unexpected native allow outside managed roles")


def records(module: dict, network_id: str, code: str) -> list[dict]:
    # All interpolated identifiers are decimal IDs, and code is a fixed literal.
    module_id = require_id(module["moduleID"], "record module ID")
    table = module["table"]
    if not re.fullmatch(r"[a-z][a-z0-9_]*", table):
        raise RuntimeError("Invalid native table identifier")
    network_id = require_id(network_id, "setup network ID")
    if code not in {"EPILANIYA_SETUP", "legacy_visits", WORKFLOW_CODE}:
        raise RuntimeError("Unsupported setup record lookup")
    sql = (
        "SELECT coalesce(json_agg(json_build_object('recordID',id::text,'values',values)), '[]'::json) "
        "FROM " + table + " WHERE rel_module=" + module_id +
        " AND deleted_at IS NULL AND values #>> '{network_id,0}'='" + network_id +
        "' AND values #>> '{code,0}'='" + code + "'"
    )
    return json.loads(query(sql) or "[]")


def setup_field_rows(registry: dict, network_id: str, view_id: str) -> list[dict]:
    entry = registry["modules"]["ui_fields"]
    module_id = require_id(entry["moduleID"], "ui_fields module ID")
    network_id = require_id(network_id, "setup network ID")
    view_id = require_id(view_id, "setup legacy_visits view ID")
    table = entry["table"]
    if not re.fullmatch(r"[a-z][a-z0-9_]*", table):
        raise RuntimeError("Invalid ui_fields table identifier")
    sql = (
        "SELECT coalesce(json_agg(json_build_object('recordID',id::text,'values',values)), '[]'::json) "
        "FROM " + table + " WHERE rel_module=" + module_id +
        " AND deleted_at IS NULL AND values #>> '{network_id,0}'='" + network_id +
        "' AND values #>> '{view_id,0}'='" + view_id + "'"
    )
    return json.loads(query(sql) or "[]")


def setup_data(registry: dict) -> dict:
    network_entry = registry["modules"]["networks"]
    network_module = require_id(network_entry["moduleID"], "networks module")
    network_table = network_entry["table"]
    if not re.fullmatch(r"[a-z][a-z0-9_]*", network_table):
        raise RuntimeError("Invalid networks table identifier")
    sql = (
        "SELECT coalesce(json_agg(json_build_object('recordID',id::text,'values',values)), '[]'::json) "
        "FROM " + network_table + " WHERE rel_module=" + network_module +
        " AND deleted_at IS NULL AND values #>> '{code,0}'='EPILANIYA_SETUP'"
    )
    networks = json.loads(query(sql) or "[]")
    if len(networks) > 1:
        raise RuntimeError("Duplicate setup networks")
    if not networks:
        return {"network": None, "view": None, "fields": [], "action": None}
    network = networks[0]
    if scalar(network, "active") not in {"0", "false", "False"}:
        raise RuntimeError("Setup network is not inactive")
    network_id = require_id(network["recordID"], "setup network ID")
    view_rows = records(registry["modules"]["ui_views"], network_id, "legacy_visits")
    action_rows = records(registry["modules"]["ui_actions"], network_id, WORKFLOW_CODE)
    if len(view_rows) > 1 or len(action_rows) > 1:
        raise RuntimeError("Duplicate setup view/action")
    view = view_rows[0] if view_rows else None
    fields = setup_field_rows(registry, network_id, view["recordID"]) if view else []
    names = [scalar(row, "field_name") for row in fields]
    if len(names) != len(set(names)):
        raise RuntimeError("Duplicate setup ui_fields for legacy_visits")
    return {"network": network, "view": view, "fields": fields,
            "action": action_rows[0] if action_rows else None}


def expected(args: argparse.Namespace) -> tuple[dict, dict, dict, dict]:
    settings = config()
    if Path(str(settings.get("project_root", ""))).resolve() != ROOT.resolve():
        raise RuntimeError("Project root does not match runtime")
    if int(settings.get("corteza_port", 0)) != 18082:
        raise RuntimeError("Unexpected Corteza port")
    if settings.get("database") != args.expect_database or query("SELECT current_database()") != args.expect_database:
        raise RuntimeError("Database identity differs from the approved target")
    registry = read_json(REGISTRY)
    template = read_json(args.template)
    if template.get("format") != "epilaniya-wf34-template-v1" or \
            template.get("workflowDefinition", {}).get("code") != WORKFLOW_CODE or \
            template.get("legacyModule", {}).get("handle") != "legacy_visits" or \
            template.get("correctionField", {}).get("name") != FIELD_NAME:
        raise RuntimeError("WF-34 portable template identity mismatch")
    if template.get("correctionField") != next(
        (f for f in template["nativeLegacyFields"] if f.get("name") == FIELD_NAME), None
    ):
        raise RuntimeError("WF-34 correction field template mismatch")
    if set(template.get("allowedRoleHandles", [])) != {
        "epilaniya-manager", "epilaniya-administrator", "epilaniya-configurator"
    }:
        raise RuntimeError("WF-34 allowed role template mismatch")
    blueprint = {"namespace_handle": template["namespaceSlug"],
                 "workflows": [template["workflowDefinition"]],
                 "module_definitions": [template["legacyModule"]],
                 "workflowNative": template["workflowNative"],
                 "allowedRoleHandles": template["allowedRoleHandles"],
                 "registryWorkflowTemplate": template["registryWorkflowTemplate"],
                 "registryCorrectionField": template["registryCorrectionField"]}
    native = {"modules": {"legacy_visits": {"fields": template["nativeLegacyFields"]}}}
    contracts = {WORKFLOW_CODE: template["actionContract"]}
    ns = require_id(registry.get("namespaceID"), "namespace ID")
    if ns != args.expect_namespace_id:
        raise RuntimeError("Namespace ID differs from the approved target")
    namespace = api(f"/compose/namespace/{ns}")
    if namespace.get("slug") != blueprint.get("namespace_handle") or namespace.get("namespaceID") != ns:
        raise RuntimeError("Native namespace identity mismatch")
    entry = registry["modules"]["legacy_visits"]
    if entry.get("table") != "epilaniya_legacy_visits":
        raise RuntimeError("Unexpected legacy_visits table")
    live_modules = response_set(api(f"/compose/namespace/{ns}/module/?limit=200"))
    live_module = one(live_modules, "handle", "legacy_visits", "legacy_visits module")
    if not live_module:
        raise RuntimeError("Native legacy_visits module is absent")
    module_id = require_id(live_module.get("moduleID"), "legacy_visits module ID")
    if entry.get("moduleID") not in (None, module_id):
        raise RuntimeError("Native legacy_visits module ID differs from registry")
    entry["moduleID"] = module_id
    if query("SELECT to_regclass('epilaniya_legacy_visits') IS NOT NULL") != "t":
        raise RuntimeError("Authoritative legacy_visits table is absent")
    if len([w for w in blueprint["workflows"] if w["code"] == WORKFLOW_CODE]) != 1:
        raise RuntimeError("WF-34 blueprint is ambiguous")
    workflow_payload(blueprint, settings["domain_workflow_secret"])
    return registry, blueprint, native, contracts


def collect(args: argparse.Namespace) -> dict:
    registry, blueprint, native, contracts = expected(args)
    ns = registry["namespaceID"]
    entry = registry["modules"]["legacy_visits"]
    module_id = entry["moduleID"]
    module = api(f"/compose/namespace/{ns}/module/{module_id}")
    if module.get("handle") != "legacy_visits" or module.get("moduleID") != module_id:
        raise RuntimeError("Native legacy_visits identity mismatch")
    if module.get("config", {}).get("dal", {}).get("ident") != entry["table"] or module.get("issues"):
        raise RuntimeError("Native legacy_visits DAL drift")
    module_fields = {field["name"]: field for field in module.get("fields", [])}
    desired_fields = {field["name"]: field for field in native["modules"]["legacy_visits"]["fields"]}
    if len(module_fields) != len(module["fields"]) or set(module_fields) not in (
        set(desired_fields) - {FIELD_NAME}, set(desired_fields)
    ):
        raise RuntimeError("Unexpected native legacy_visits field set")
    for name in SOURCE_FIELDS:
        if name not in module_fields or module_fields[name].get("kind") != desired_fields[name]["kind"]:
            raise RuntimeError(f"Source field drift: {name}")
    if FIELD_NAME in module_fields:
        if not correction_field_matches(module_fields[FIELD_NAME], desired_fields[FIELD_NAME]):
            raise RuntimeError("Existing correction field is incompatible")
        registered = next((f for f in entry["fields"] if f["name"] == FIELD_NAME), None)
        if registered and registered.get("fieldID") not in (None, module_fields[FIELD_NAME]["fieldID"]):
            raise RuntimeError("Correction field registry ID mismatch")
    for field in entry["fields"]:
        if field["name"] in module_fields and field.get("fieldID") not in (None, module_fields[field["name"]]["fieldID"]):
            raise RuntimeError(f"Registry field ID mismatch: {field['name']}")

    wf_definition = next(w for w in blueprint["workflows"] if w["code"] == WORKFLOW_CODE)
    workflows = response_set(api("/automation/workflows/?limit=200&disabled=1"))
    wf_list = one(workflows, "handle", wf_definition["handle"], "WF-34 workflow handle")
    wf = api("/automation/workflows/" + wf_list["workflowID"]) if wf_list else None
    registered_wid = registry.get("workflows", {}).get(WORKFLOW_CODE, {}).get("workflowID")
    if registered_wid and (not wf or wf["workflowID"] != registered_wid):
        raise RuntimeError("WF-34 registry ID mismatch")
    if wf:
        wanted_wf = workflow_payload(blueprint, config()["domain_workflow_secret"])
        if workflow_semantics(wf) != workflow_semantics(wanted_wf) or wf.get("issues"):
            raise RuntimeError("Existing WF-34 workflow differs from generated contract")
    all_triggers = response_set(api("/automation/triggers/?limit=300&disabled=1"))
    triggers = [item for item in all_triggers if wf and item.get("workflowID") == wf["workflowID"]]
    if len(triggers) > 1:
        raise RuntimeError("Unexpected multiple WF-34 triggers")
    trigger = triggers[0] if triggers else None
    if trigger:
        wanted_trigger = trigger_payload(wf["workflowID"], wf_definition, blueprint)
        if not trigger_matches(trigger, wanted_trigger):
            raise RuntimeError("Existing WF-34 trigger differs from expected")
        if registry.get("workflows", {}).get(WORKFLOW_CODE, {}).get("triggerID") not in (None, trigger["triggerID"]):
            raise RuntimeError("WF-34 trigger registry ID mismatch")

    page_id = require_id(registry.get("pages", {}).get("operations"), "operations page ID")
    page = api(f"/compose/namespace/{ns}/page/{page_id}")
    if page.get("handle") != "operations" or page.get("pageID") != page_id:
        raise RuntimeError("Native operations page identity mismatch")
    if len([block for block in page.get("blocks", []) if block.get("kind") == "Automation"]) != 1:
        raise RuntimeError("Expected one operations Automation block")
    page_rows = response_set(api(f"/compose/namespace/{ns}/page/?limit=300"))
    list_page = one(page_rows, "handle", "list-legacy_visits", "legacy_visits list page")
    record_page = one(page_rows, "handle", "record-legacy_visits", "legacy_visits record page")
    if not list_page or not record_page:
        raise RuntimeError("Native legacy_visits metadata pages are missing")
    if record_page.get("moduleID") != module_id:
        raise RuntimeError("Native legacy_visits record page targets another module")
    for handle, native_page in (("list-legacy_visits", list_page), ("record-legacy_visits", record_page)):
        registered = registry.get("pages", {}).get(handle)
        if registered not in (None, native_page["pageID"]):
            raise RuntimeError(f"Native page registry drift: {handle}")

    role_rows = response_set(api("/system/roles/?limit=200"))
    guard = one(role_rows, "handle", GUARD_HANDLE, "application guard role")
    if not guard:
        raise RuntimeError("Application guard role is missing")
    guard_id = require_id(guard.get("roleID"), "application guard role ID")
    authenticated = one(role_rows, "handle", "authenticated", "authenticated role")
    if not authenticated:
        raise RuntimeError("Native authenticated role is missing")
    authenticated_id = require_id(authenticated.get("roleID"), "authenticated role ID")
    authenticated_rules = exact_rules("automation", authenticated_id,
                                      "corteza::automation:workflow/*")
    if not any(item["operation"] == "execute" and item["access"] == "deny"
               for item in authenticated_rules):
        raise RuntimeError("Native authenticated wildcard workflow execute deny is missing")
    role_ids = {handle: require_id(role_id, handle) for handle, role_id in registry["roles"].items()}
    if not set(BASE_ROLE_HANDLES) <= set(role_ids):
        raise RuntimeError("One or more protected project roles are missing")
    for handle, role_id in role_ids.items():
        role = one(role_rows, "handle", handle, "project role")
        if not role or role.get("roleID") != role_id:
            raise RuntimeError(f"Project role identity mismatch: {handle}")
    dynamic_prefix = f"epilaniya-role-{ns}-"
    dynamic_roles = {role["handle"]: require_id(role.get("roleID"), "dynamic role ID")
                     for role in role_rows if str(role.get("handle", "")).startswith(dynamic_prefix)
                     and not role.get("deletedAt") and not role.get("archivedAt")}
    for handle, role_id in dynamic_roles.items():
        if handle in role_ids and role_ids[handle] != role_id:
            raise RuntimeError("Dynamic role identity mismatch")
    managed_roles = {**role_ids, **dynamic_roles}
    # The application guard is a dedicated service role, not a membership of
    # human operators. Field denies are installed on every project role below.

    field_id = module_fields.get(FIELD_NAME, {}).get("fieldID")
    field_acl = {}
    if field_id:
        field_resource = f"corteza::compose:module-field/{ns}/{module_id}/{field_id}"
        reject_unmanaged_allows(field_resource, ("record.value.read", "record.value.update"),
                                [*managed_roles.values(), guard_id])
        for role_id in [*managed_roles.values(), guard_id]:
            field_acl[role_id] = exact_rules("compose", role_id, field_resource)
    wf_acl = {}
    if wf:
        wf_resource = "corteza::automation:workflow/" + wf["workflowID"]
        reject_unmanaged_allows(wf_resource, ("execute",), [*managed_roles.values(), guard_id])
        for role_id in [*managed_roles.values(), guard_id]:
            wf_acl[role_id] = exact_rules("automation", role_id, wf_resource)
        if any(item["operation"] == "execute" and item["access"] == "allow"
               for item in wf_acl[guard_id]):
            raise RuntimeError("Application guard must not allow WF-34 execute")
    setup = setup_data(registry)
    return {"target": {"root": str(ROOT), "database": args.expect_database,
                       "namespaceID": ns, "namespaceSlug": blueprint["namespace_handle"],
                       "moduleID": module_id, "guardRoleID": guard_id},
            "module": module, "workflow": wf, "trigger": trigger, "page": page,
            "legacyPages": {"list": list_page["pageID"], "record": record_page["pageID"]},
            "managedRoles": managed_roles,
            "fieldACL": field_acl, "workflowACL": wf_acl, "setup": setup,
            "registry": registry, "registrySHA256": hashlib.sha256(REGISTRY.read_bytes()).hexdigest(),
            "templateSHA256": hashlib.sha256(args.template.read_bytes()).hexdigest()}


def trigger_payload(wid: str, definition: dict, blueprint: dict) -> dict:
    return {"workflowID": wid, "workflowStepID": "10", "enabled": True,
            "resourceType": "compose:page", "eventType": "onManual",
            "meta": {"description": definition["title"], "visual": {}},
            "constraints": [{"name": "namespace.slug", "op": "eq",
                             "values": [blueprint["namespace_handle"]]}],
            "input": {}, "ownedBy": "0"}


def trigger_matches(native: dict, expected: dict) -> bool:
    # Corteza persists the initial step as null and owner as the POST creator;
    # existing working WF-01/WF-04/WF-27 manual triggers use the same form.
    if native.get("workflowStepID") not in (None, expected["workflowStepID"]):
        return False
    try:
        require_id(native.get("ownedBy"), "native trigger owner")
    except RuntimeError:
        return False
    return all(native.get(key) == value for key, value in expected.items()
               if key not in {"workflowStepID", "ownedBy"})


def plan_summary(snapshot: dict) -> dict:
    field_exists = any(f.get("name") == FIELD_NAME for f in snapshot["module"]["fields"])
    wf_exists = bool(snapshot["workflow"])
    buttons = next(b for b in snapshot["page"]["blocks"] if b["kind"] == "Automation")["options"].get("buttons", [])
    button_exists = any(b.get("workflowID") == (snapshot["workflow"] or {}).get("workflowID") and
                        b.get("label") == "Скорректировать запись YCLIENTS" for b in buttons)
    return {"target": snapshot["target"], "field": "verify" if field_exists else "add",
            "workflow": "verify" if wf_exists else "create",
            "trigger": "verify" if snapshot["trigger"] else "create",
            "operationsButton": "verify" if button_exists else "add",
            "setupView": "verify" if snapshot["setup"]["view"] else
            ("create" if snapshot["setup"]["network"] else "skip_no_setup_network"),
            "setupFieldsPresent": len(snapshot["setup"]["fields"]),
            "setupAction": "verify" if snapshot["setup"]["action"] else
            ("create" if snapshot["setup"]["network"] else "skip_no_setup_network"),
            "baselineDigest": digest(snapshot)}


def backup() -> dict:
    result = subprocess.run([sys.executable, str(ROOT / "scripts/deploy/backup.py")],
                            cwd=ROOT, capture_output=True, text=True, check=True)
    paths = [line.removeprefix("Backup directory: ").strip()
             for line in result.stdout.splitlines() if line.startswith("Backup directory: ")]
    if len(paths) != 1:
        raise RuntimeError("Backup script did not identify one destination")
    folder = Path(paths[0]).resolve()
    if ROOT / ".runtime/backups" not in folder.parents:
        raise RuntimeError("Backup directory is outside this project")
    hashes = {}
    for name in ("database.dump", "runtime-private.tar.gz"):
        path = folder / name
        if not path.is_file() or not path.stat().st_size or path.stat().st_mode & 0o077:
            raise RuntimeError("Backup artifact missing, empty or not private")
        with path.open("rb") as stream:
            hashes[name] = hashlib.file_digest(stream, "sha256").hexdigest()
    subprocess.run([str(PG_BIN / "pg_restore"), "--list", str(folder / "database.dump")],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    return {"directory": str(folder), "sha256": hashes}


def patch_rule(component: str, role_id: str, resource: str, operation: str, access: str) -> None:
    before = exact_rules(component, role_id, resource)
    old = next((row["access"] for row in before if row["operation"] == operation), "inherit")
    if old == access:
        return
    api(f"/{component}/permissions/{role_id}/rules", "PATCH",
        {"rules": [rule(role_id, resource, operation, access)]})
    after = exact_rules(component, role_id, resource)
    saved = next((row["access"] for row in after if row["operation"] == operation), "inherit")
    if saved != access:
        raise RuntimeError(f"Native {component} ACL readback failed: {role_id}/{operation}")


def set_registry(snapshot: dict, blueprint: dict, field_id: str, wf_id: str, trigger_id: str) -> None:
    if hashlib.sha256(REGISTRY.read_bytes()).hexdigest() != snapshot["registrySHA256"]:
        raise RuntimeError("Registry changed during provisioning")
    registry = copy.deepcopy(snapshot["registry"])
    entry = registry["modules"]["legacy_visits"]
    if not any(field["name"] == FIELD_NAME for field in entry["fields"]):
        entry["fields"].append(copy.deepcopy(blueprint["registryCorrectionField"]))
    for field in entry["fields"]:
        if field["name"] == FIELD_NAME:
            if field.get("fieldID") not in (None, field_id):
                raise RuntimeError("Correction field registry conflict")
            field["fieldID"] = field_id
    workflow_entry = registry.setdefault("workflows", {}).setdefault(
        WORKFLOW_CODE, copy.deepcopy(blueprint["registryWorkflowTemplate"]))
    if workflow_entry.get("workflowID") not in (None, wf_id) or workflow_entry.get("triggerID") not in (None, trigger_id):
        raise RuntimeError("WF-34 registry conflict")
    workflow_entry.update({"workflowID": wf_id, "triggerID": trigger_id,
                           "executePolicySource": "corteza"})
    registry.setdefault("pages", {}).setdefault("list-legacy_visits", snapshot["legacyPages"]["list"])
    registry["pages"].setdefault("record-legacy_visits", snapshot["legacyPages"]["record"])
    original_stat = REGISTRY.stat()
    fd, temporary = tempfile.mkstemp(prefix=".registry-wf34-", suffix=".json", dir=REGISTRY.parent)
    try:
        os.fchown(fd, original_stat.st_uid, original_stat.st_gid)
        with os.fdopen(fd, "w") as stream:
            json.dump(registry, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, original_stat.st_mode & 0o777)
        os.replace(temporary, REGISTRY)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    saved = read_json(REGISTRY)
    if saved["modules"]["legacy_visits"]["moduleID"] != snapshot["target"]["moduleID"] or \
            saved["workflows"][WORKFLOW_CODE]["workflowID"] != wf_id:
        raise RuntimeError("Registry readback mismatch")


def apply(snapshot: dict, args: argparse.Namespace) -> dict:
    current = collect(args)
    if digest(current) != digest(snapshot):
        raise RuntimeError("Native/runtime baseline changed; create a new plan")
    backup_info = backup()
    registry, blueprint, native, contracts = expected(args)
    ns = registry["namespaceID"]
    module_id = registry["modules"]["legacy_visits"]["moduleID"]
    module_path = f"/compose/namespace/{ns}/module/{module_id}"
    existing = api(module_path)
    if digest(existing) != digest(snapshot["module"]):
        raise RuntimeError("Module changed after backup")
    fields = {field["name"]: field for field in existing["fields"]}
    if FIELD_NAME not in fields:
        new_field = next(f for f in native["modules"]["legacy_visits"]["fields"] if f["name"] == FIELD_NAME)
        payload = {key: copy.deepcopy(existing[key]) for key in
                   ("handle", "name", "meta", "config", "fields", "updatedAt") if key in existing}
        payload["fields"].append(new_field)
        saved = api(module_path, "POST", payload)
        if saved.get("issues"):
            raise RuntimeError("Native module reports issues after field add")
    checked = api(module_path)
    old_fields = {field["name"]: field_semantics(field) for field in existing["fields"]}
    new_fields = {field["name"]: field_semantics(field) for field in checked["fields"]}
    if {name: new_fields.get(name) for name in old_fields} != old_fields:
        raise RuntimeError("Module update changed an existing field")
    field_id = require_id(next(f["fieldID"] for f in checked["fields"] if f["name"] == FIELD_NAME), "correction field ID")
    desired_field = next(f for f in native["modules"]["legacy_visits"]["fields"] if f["name"] == FIELD_NAME)
    if not correction_field_matches(next(f for f in checked["fields"] if f["name"] == FIELD_NAME), desired_field):
        raise RuntimeError("Correction field native readback mismatch")
    field_resource = f"corteza::compose:module-field/{ns}/{module_id}/{field_id}"
    all_role_ids = [*snapshot["managedRoles"].values(), snapshot["target"]["guardRoleID"]]
    reject_unmanaged_allows(field_resource, ("record.value.read", "record.value.update"), all_role_ids)
    for role_id in all_role_ids:
        for operation in ("record.value.read", "record.value.update"):
            patch_rule("compose", role_id, field_resource, operation, "deny")
    for role_id in all_role_ids:
        got = exact_rules("compose", role_id, field_resource)
        if {r["operation"]: r["access"] for r in got}.get("record.value.read") != "deny" or \
                {r["operation"]: r["access"] for r in got}.get("record.value.update") != "deny":
            raise RuntimeError("Correction field ACL incomplete")

    definition = next(w for w in blueprint["workflows"] if w["code"] == WORKFLOW_CODE)
    wf = snapshot["workflow"]
    if not wf:
        wf = api("/automation/workflows/", "POST", workflow_payload(blueprint, config()["domain_workflow_secret"]))
    wf_id = require_id(wf.get("workflowID"), "WF-34 workflow ID")
    wf = api("/automation/workflows/" + wf_id)
    if wf.get("issues") or workflow_semantics(wf) != workflow_semantics(workflow_payload(blueprint, config()["domain_workflow_secret"])):
        raise RuntimeError("WF-34 native readback mismatch")
    trigger = snapshot["trigger"]
    if not trigger:
        trigger = api("/automation/triggers/", "POST", trigger_payload(wf_id, definition, blueprint))
    trigger_id = require_id(trigger.get("triggerID"), "WF-34 trigger ID")
    trigger = api("/automation/triggers/" + trigger_id)
    if not trigger_matches(trigger, trigger_payload(wf_id, definition, blueprint)):
        raise RuntimeError("WF-34 trigger readback mismatch")

    wf_resource = "corteza::automation:workflow/" + wf_id
    reject_unmanaged_allows(wf_resource, ("execute",), all_role_ids)
    for handle, role_id in snapshot["managedRoles"].items():
        for operation in WORKFLOW_DENIES:
            patch_rule("automation", role_id, wf_resource, operation, "deny")
        desired_execute = "allow" if handle in blueprint["allowedRoleHandles"] else "inherit"
        patch_rule("automation", role_id, wf_resource, "execute", desired_execute)
    guard_id = snapshot["target"]["guardRoleID"]
    for operation in WORKFLOW_DENIES:
        patch_rule("automation", guard_id, wf_resource, operation, "deny")
    for handle, role_id in snapshot["managedRoles"].items():
        actual = {r["operation"]: r["access"] for r in exact_rules("automation", role_id, wf_resource)}
        if any(actual.get(op) != "deny" for op in WORKFLOW_DENIES) or \
                actual.get("execute", "inherit") != ("allow" if handle in blueprint["allowedRoleHandles"] else "inherit"):
            raise RuntimeError(f"WF-34 execute/definition ACL readback mismatch: {handle}")

    page_path = f"/compose/namespace/{ns}/page/{registry['pages']['operations']}"
    page = api(page_path)
    if digest(page) != digest(snapshot["page"]):
        raise RuntimeError("Operations page changed during provisioning")
    block = next(b for b in page["blocks"] if b["kind"] == "Automation")
    button = {"label": definition["title"], "workflowID": wf_id, "stepID": "10",
              "resourceType": "compose:page", "enabled": True}
    buttons = block["options"].setdefault("buttons", [])
    matching = [b for b in buttons if b.get("label") == button["label"] or b.get("workflowID") == wf_id]
    if matching and matching != [button]:
        raise RuntimeError("Operations button collides with WF-34")
    if not matching:
        buttons.append(button)
        payload = {key: page[key] for key in ("handle", "title", "visible", "weight",
                   "selfID", "moduleID", "blocks", "config", "meta", "updatedAt") if key in page}
        api(page_path, "POST", payload)
    page_after = api(page_path)
    native_buttons = next(b for b in page_after["blocks"] if b["kind"] == "Automation")["options"].get("buttons", [])
    if native_buttons.count(button) != 1:
        raise RuntimeError("WF-34 button readback mismatch")
    baseline_buttons = next(b for b in snapshot["page"]["blocks"] if b["kind"] == "Automation")["options"].get("buttons", [])
    expected_buttons = baseline_buttons if button in baseline_buttons else [*baseline_buttons, button]
    if native_buttons != expected_buttons:
        raise RuntimeError("Operations page changed another button")

    if digest(setup_data(registry)) != digest(snapshot["setup"]):
        raise RuntimeError("Setup metadata changed during provisioning")
    view_id = ensure_setup_view(snapshot, registry, blueprint)
    action_id = ensure_setup_action(snapshot["setup"], registry, contracts, definition,
                                    blueprint["allowedRoleHandles"], wf_id, view_id)
    set_registry(snapshot, blueprint, field_id, wf_id, trigger_id)
    return {"backup": backup_info, "moduleID": module_id, "fieldID": field_id,
            "workflowID": wf_id, "triggerID": trigger_id, "setupViewID": view_id,
            "setupActionID": action_id,
            "applied": True}


def encode_value(name: str, value: object, json_fields: set[str]) -> str:
    if name in json_fields:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, bool):
        return "1" if value else "0"
    return str(value)


def ensure_metadata_record(registry: dict, handle: str, values: dict,
                           json_fields: set[str], existing: dict | None) -> str:
    expected = {name: encode_value(name, value, json_fields) for name, value in values.items()}
    if existing:
        current = {name: scalar(existing, name) for name in expected}
        if current != expected or set(existing.get("values", {})) != set(expected):
            raise RuntimeError(f"Existing setup {handle} record differs from expected")
        return require_id(existing["recordID"], f"setup {handle} record ID")
    native_values = [{"name": name, "value": value, "place": 0}
                     for name, value in expected.items()]
    base = f"/compose/namespace/{registry['namespaceID']}/module/{registry['modules'][handle]['moduleID']}/record/"
    created = api(base, "POST", {"values": native_values})
    record_id = require_id(created.get("recordID"), f"setup {handle} record ID")
    checked = api(base + record_id)
    got = {value.get("name"): value.get("value") for value in checked.get("values", [])}
    if got != expected:
        raise RuntimeError(f"Setup {handle} record readback mismatch")
    return record_id


def ensure_setup_view(snapshot: dict, registry: dict, blueprint: dict) -> str | None:
    setup = snapshot["setup"]
    if not setup["network"]:
        return None
    source = next(m for m in blueprint["module_definitions"] if m["handle"] == "legacy_visits")
    network_id = setup["network"]["recordID"]
    columns = [f["name"] for f in source["fields"] if f["name"] not in
               {"network_id", "content_hash", "published_by", "published_at"}][:7]
    view_values = {"network_id": network_id, "code": "legacy_visits", "name": source["label"],
                   "module_handle": "legacy_visits", "kind": "form",
                   "component_key": "MetadataRecordForm", "columns_json": columns,
                   "filters_json": {}, "sort_json": {"field": "createdAt", "direction": "desc"},
                   "layout_json": {"nativeListPageID": snapshot["legacyPages"]["list"],
                                   "nativeRecordPageID": snapshot["legacyPages"]["record"]},
                   "allowed_role_ids_json": list(registry["roles"].values()), "active": True}
    view_id = ensure_metadata_record(
        registry, "ui_views", view_values,
        {"columns_json", "filters_json", "sort_json", "layout_json", "allowed_role_ids_json"},
        setup["view"])
    current_fields = {scalar(row, "field_name"): row for row in setup["fields"]}
    expected_names = {f["name"] for f in source["fields"]}
    if set(current_fields) - expected_names:
        raise RuntimeError("Unexpected extra setup ui_fields for legacy_visits")
    components = {"String": "TextField", "Number": "NumberField", "Bool": "BooleanField",
                  "Select": "SelectField", "Record": "RecordSelect", "User": "UserSelect",
                  "DateTime": "DateTimeField", "File": "FileField"}
    for index, field in enumerate(source["fields"]):
        values = {"network_id": network_id, "view_id": view_id,
                  "field_name": field["name"],
                  "component_key": "JSONField" if field.get("json_encoded") else components[field["corteza_kind"]],
                  "label": field["label"], "sort_order": index, "visible_when_json": {},
                  "readonly_when_json": {"commandOnly": source["write_mode"] not in {"crud", "config"},
                                         "readOnly": field["read_only"], "serverAuthoritative": True},
                  "format_json": {"logicalType": field["logical_type"],
                                  "precision": field.get("precision"), "multi": field.get("multi", False),
                                  "reference": field.get("reference"), "required": field["required"],
                                  "requiredOnPublish": field["required_on_publish"]}}
        ensure_metadata_record(registry, "ui_fields", values,
                               {"visible_when_json", "readonly_when_json", "format_json"},
                               current_fields.get(field["name"]))
    verified = setup_field_rows(registry, network_id, view_id)
    if {scalar(row, "field_name") for row in verified} != expected_names or len(verified) != len(expected_names):
        raise RuntimeError("Setup legacy_visits fields readback mismatch")
    return view_id


def ensure_setup_action(setup: dict, registry: dict, contracts: dict, definition: dict,
                        allowed_handles: list[str], wf_id: str, view_id: str | None) -> str | None:
    if not setup["network"]:
        return None
    if not view_id:
        raise RuntimeError("Missing setup legacy_visits view")
    network_id = setup["network"]["recordID"]
    role_ids = [rid for handle, rid in registry["roles"].items() if handle in allowed_handles]
    action_contract = {**contracts[WORKFLOW_CODE], "nativeWorkflowID": wf_id}
    values = {"network_id": network_id, "code": WORKFLOW_CODE, "name": definition["title"],
              "view_id": view_id, "kind": "workflow",
              "target_key": definition["handle"], "input_schema_json": action_contract,
              "allowed_role_ids_json": role_ids, "visible_when_json": {}, "requires_reason": True}
    return ensure_metadata_record(
        registry, "ui_actions", values,
        {"input_schema_json", "allowed_role_ids_json", "visible_when_json"}, setup["action"])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("plan", "apply"))
    parser.add_argument("--expect-database", required=True)
    parser.add_argument("--expect-namespace-id", required=True)
    parser.add_argument("--template", type=Path, default=TEMPLATE_DEFAULT,
                        help="Portable secret-free WF-34 template; defaults beside this script")
    parser.add_argument("--baseline", type=Path, help="Private plan snapshot required for apply")
    args = parser.parse_args()
    args.template = args.template.resolve()
    if not args.template.is_file():
        raise RuntimeError("Portable WF-34 template is missing")
    require_id(args.expect_namespace_id, "expected namespace ID")
    if args.mode == "plan":
        if args.baseline:
            parser.error("--baseline is only used for apply")
        snapshot = collect(args)
        stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        path = SNAPSHOTS / f"wf34-{stamp}.json"
        private_json(path, snapshot)
        print(json.dumps({**plan_summary(snapshot), "baseline": str(path)}, ensure_ascii=False, indent=2))
        return
    if not args.baseline:
        parser.error("apply requires --baseline")
    baseline_path = args.baseline.resolve()
    if SNAPSHOTS.resolve() not in baseline_path.parents or baseline_path.stat().st_mode & 0o077:
        raise RuntimeError("Baseline must be a private snapshot in this project's .runtime/snapshots")
    snapshot = read_json(baseline_path)
    result = apply(snapshot, args)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
