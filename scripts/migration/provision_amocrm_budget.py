#!/usr/bin/env python3
"""Address-only native provisioning for informational amoCRM lead budgets (WF-35).

``plan`` performs only GET/SELECT and writes a private baseline. ``apply``
requires that unchanged baseline and a verified restorable backup. This script
does not import any budget rows and never calls broad config apply/seed.
"""

from __future__ import annotations

import argparse
import copy
import datetime as dt
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/config"))
sys.path.insert(0, str(ROOT))

from common import REGISTRY, api, config, query, read_json, rule  # noqa: E402
from scripts.runtime.runtime import PG_BIN, private_json  # noqa: E402

TEMPLATE_DEFAULT = Path(__file__).with_name("wf35-template.json")
SNAPSHOTS = ROOT / ".runtime/snapshots"
FIELD_NAME = "source_planned_budget_minor"
WORKFLOW_CODE = "WF-35"
WORKFLOW_HANDLE = "epilaniya_wf_35"
GUARD_HANDLE = "epilaniya-application-guard"
WORKFLOW_DENIES = ("read", "update", "delete", "triggers.manage", "sessions.manage")
BASE_ROLE_HANDLES = (
    "epilaniya-manager", "epilaniya-administrator", "epilaniya-call-center",
    "epilaniya-master", "epilaniya-accountant", "epilaniya-marketer",
    "epilaniya-integration", "epilaniya-configurator", "epilaniya-auditor",
    "epilaniya-owner", "epilaniya-system", "epilaniya-online-booking",
    "epilaniya-migration-operator",
)
ALLOWED_HANDLES = {"epilaniya-migration-operator", "epilaniya-configurator"}


def require_id(value: object, label: str) -> str:
    result = str(value or "")
    if not result.isdigit() or int(result) <= 0:
        raise RuntimeError(f"Missing or invalid {label}")
    return result


def is_unset(value: object) -> bool:
    return value is None or str(value) in {"", "0"}


def digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode()).hexdigest()


def response_set(value: object) -> list[dict]:
    if not isinstance(value, dict) or not isinstance(value.get("set"), list):
        raise RuntimeError("Unexpected native collection response")
    return value["set"]


def one(rows: list[dict], key: str, value: str, label: str) -> dict | None:
    matches = [row for row in rows if str(row.get(key)) == value]
    if len(matches) > 1:
        raise RuntimeError(f"Duplicate {label}")
    return matches[0] if matches else None


def field_semantics(field: dict) -> dict:
    keys = ("fieldID", "name", "kind", "label", "isRequired", "isMulti",
            "options", "config", "expressions", "defaultValue")
    return {key: field.get(key) for key in keys}


def budget_field_matches(actual: dict, template: dict) -> bool:
    actual = field_semantics(actual)
    expected = field_semantics({**template, "fieldID": actual.get("fieldID")})
    config = copy.deepcopy(actual.get("config") or {})
    if config.pop("privacy", {}) not in ({}, {"usageDisclosure": ""}):
        return False
    if config.pop("recordRevisions", {}) not in ({}, {"enabled": False}):
        return False
    actual["config"] = config
    expressions = actual.get("expressions") or {}
    if any(expressions.get(name, []) != [] for name in
           ("validators", "sanitizers", "formatters")) or \
            set(expressions) - {"validators", "sanitizers", "formatters"}:
        return False
    actual["expressions"] = expected["expressions"]
    return actual == expected


def workflow_semantics(row: dict) -> dict:
    # Corteza fills harmless defaults and changes ownedBy to the creator.
    steps = [{"stepID": step.get("stepID"), "kind": step.get("kind"),
              "ref": step.get("ref") or "",
              "meta": {"name": (step.get("meta") or {}).get("name"),
                       "description": (step.get("meta") or {}).get("description") or "",
                       "visual": (step.get("meta") or {}).get("visual")},
              "arguments": step.get("arguments") or [], "results": step.get("results") or []}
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


def workflow_payload(template: dict, secret: str) -> dict:
    payload = copy.deepcopy(template["workflowNative"])
    secrets = [argument for step in payload.get("steps", []) for argument in step.get("arguments", [])
               if argument.get("target") == "headerAuthBearer"]
    if len(secrets) != 1 or secrets[0].get("value") != "__RUNTIME_DOMAIN_WORKFLOW_SECRET__":
        raise RuntimeError("WF-35 bridge credential placeholder differs from approved form")
    secrets[0]["value"] = secret
    urls = [argument.get("value") for step in payload.get("steps", [])
            for argument in step.get("arguments", []) if argument.get("target") == "url"]
    if urls != ["http://127.0.0.1:18083/internal/workflows/WF-35"]:
        raise RuntimeError("WF-35 bridge callback URL differs from approved loopback target")
    if payload.get("handle") != WORKFLOW_HANDLE or payload.get("trace") is not False or \
            payload.get("runAs") != "0" or not payload.get("enabled"):
        raise RuntimeError("WF-35 workflow security settings differ from approved form")
    steps = {step.get("stepID"): step for step in payload["steps"]}
    if steps.get("10", {}).get("kind") != "gateway" or \
            steps.get("20", {}).get("ref") != "httpRequestSend":
        raise RuntimeError("WF-35 entry/bridge steps differ from approved form")
    return payload


def trigger_payload(workflow_id: str, template: dict) -> dict:
    return {"workflowID": workflow_id, "workflowStepID": "10", "enabled": True,
            "resourceType": "compose:page", "eventType": "onManual",
            "meta": {"description": template["workflowDefinition"]["title"], "visual": {}},
            "constraints": [{"name": "namespace.slug", "op": "eq",
                             "values": [template["namespaceSlug"]]}],
            "input": {}, "ownedBy": "0"}


def trigger_matches(actual: dict, expected: dict) -> bool:
    # Native API persists initial step as null and owner as POST creator.
    if actual.get("workflowStepID") not in (None, expected["workflowStepID"]):
        return False
    try:
        require_id(actual.get("ownedBy"), "native trigger owner")
    except RuntimeError:
        return False
    return all(actual.get(key) == value for key, value in expected.items()
               if key not in {"workflowStepID", "ownedBy"})


def exact_rules(component: str, role_id: str, resource: str) -> list[dict]:
    rows = api(f"/{component}/permissions/{role_id}/rules?" + urlencode({"resource": resource}))
    if not isinstance(rows, list):
        raise RuntimeError("Unexpected permission readback")
    return sorted(({"roleID": str(row["roleID"]), "resource": row["resource"],
                    "operation": row["operation"], "access": row["access"]}
                   for row in rows if row.get("resource") == resource),
                  key=lambda item: (item["operation"], item["roleID"]))


def reject_unmanaged_allows(resource: str, operation: str, managed_role_ids: list[str]) -> None:
    ids = ",".join(require_id(value, "managed role ID") for value in managed_role_ids)
    if not resource.startswith(("corteza::compose:module-field/", "corteza::automation:workflow/")) or \
            not all(character.isalnum() or character in ":/_-*" for character in resource):
        raise RuntimeError("Invalid native resource for allow audit")
    if operation not in {"record.value.update", "execute"}:
        raise RuntimeError("Invalid native operation for allow audit")
    count = query("SELECT count(*) FROM rbac_rules WHERE resource='" + resource +
                  "' AND operation='" + operation + "' AND access=1 AND rel_role NOT IN (" + ids + ")")
    if int(count or "0"):
        raise RuntimeError("WF-35 target has an unexpected native allow outside managed roles")


def no_explicit_field_read(resource: str) -> None:
    if not resource.startswith("corteza::compose:module-field/") or \
            not all(character.isalnum() or character in ":/_-*" for character in resource):
        raise RuntimeError("Invalid field resource for read audit")
    count = query("SELECT count(*) FROM rbac_rules WHERE resource='" + resource +
                  "' AND operation='record.value.read'")
    if int(count or "0"):
        raise RuntimeError("Budget field read must inherit lead-read; explicit field rule found")


def load_target(args: argparse.Namespace) -> tuple[dict, dict]:
    if not args.reader_user or not args.reader_user.replace("-", "").replace("_", "").isalnum():
        raise RuntimeError("Invalid registry reader user")
    settings = config()
    if Path(str(settings.get("project_root", ""))).resolve() != ROOT.resolve() or \
            int(settings.get("corteza_port", 0)) != 18082:
        raise RuntimeError("Unexpected Corteza project root or port")
    if settings.get("database") != args.expect_database or query("SELECT current_database()") != args.expect_database:
        raise RuntimeError("Database differs from approved target")
    template = read_json(args.template)
    if template.get("format") != "epilaniya-wf35-template-v1" or \
            template.get("namespaceSlug") != "epilaniya" or \
            template.get("leadField", {}).get("name") != FIELD_NAME or \
            template.get("nativeLeadField", {}).get("name") != FIELD_NAME or \
            template.get("workflowDefinition", {}).get("code") != WORKFLOW_CODE or \
            template.get("workflowDefinition", {}).get("handle") != WORKFLOW_HANDLE or \
            template.get("nativeExecuteOperation") != "execute" or \
            set(template.get("allowedRoleHandles", [])) != ALLOWED_HANDLES:
        raise RuntimeError("WF-35 portable template identity mismatch")
    if template["nativeLeadField"].get("kind") != "Number" or \
            template["nativeLeadField"].get("options") != {"precision": 0, "step": "1"} or \
            template["leadField"].get("read_only") is not True:
        raise RuntimeError("Budget field must be read-only integer minor units")
    workflow_entry = template.get("registryWorkflowTemplate") or {}
    if workflow_entry.get("handle") != WORKFLOW_HANDLE or workflow_entry.get("stepID") != "10" or \
            workflow_entry.get("executePolicySource") != "corteza" or \
            not is_unset(workflow_entry.get("workflowID")) or \
            not is_unset(workflow_entry.get("triggerID")):
        raise RuntimeError("WF-35 registry template must use Corteza policy and unassigned IDs")
    workflow_payload(template, settings["domain_workflow_secret"])
    registry = read_json(REGISTRY)
    ns = require_id(registry.get("namespaceID"), "namespace ID")
    if ns != args.expect_namespace_id:
        raise RuntimeError("Namespace differs from approved target")
    namespace = api(f"/compose/namespace/{ns}")
    if namespace.get("namespaceID") != ns or namespace.get("slug") != template["namespaceSlug"]:
        raise RuntimeError("Native namespace identity mismatch")
    lead_entry = registry["modules"]["leads"]
    if lead_entry.get("table") != "compose_record":
        raise RuntimeError("Unexpected authoritative leads table")
    modules = response_set(api(f"/compose/namespace/{ns}/module/?limit=200"))
    native_module = one(modules, "handle", "leads", "leads module")
    if not native_module:
        raise RuntimeError("Native leads module is absent")
    module_id = require_id(native_module.get("moduleID"), "leads module ID")
    if lead_entry.get("moduleID") != module_id:
        raise RuntimeError("Leads registry module ID differs from native")
    if len([f for f in lead_entry["fields"] if f["name"] != FIELD_NAME]) != 27:
        raise RuntimeError("Expected 27 existing leads field definitions")
    return registry, template


def collect(args: argparse.Namespace) -> dict:
    registry, template = load_target(args)
    ns = registry["namespaceID"]
    module_id = registry["modules"]["leads"]["moduleID"]
    module = api(f"/compose/namespace/{ns}/module/{module_id}")
    if module.get("handle") != "leads" or module.get("moduleID") != module_id or \
            module.get("config", {}).get("dal", {}).get("ident") != "compose_record" or module.get("issues"):
        raise RuntimeError("Native leads module identity/DAL drift")
    fields = {field["name"]: field for field in module.get("fields", [])}
    registered = {field["name"]: field for field in registry["modules"]["leads"]["fields"]}
    if len(fields) != len(module["fields"]) or len(registered) != len(registry["modules"]["leads"]["fields"]) or \
            set(fields) not in (set(registered) - {FIELD_NAME}, set(registered) | {FIELD_NAME}):
        raise RuntimeError("Unexpected native leads field set")
    for name in set(fields) & set(registered):
        registered_id = registered[name].get("fieldID")
        if not is_unset(registered_id) and registered_id != fields[name].get("fieldID"):
            raise RuntimeError(f"Leads registry field ID mismatch: {name}")
    if FIELD_NAME in fields and not budget_field_matches(fields[FIELD_NAME], template["nativeLeadField"]):
        raise RuntimeError("Existing native budget field differs from template")
    if FIELD_NAME in registered and FIELD_NAME not in fields and not is_unset(registered[FIELD_NAME].get("fieldID")):
        raise RuntimeError("Registry claims a missing native budget field")

    workflow_rows = response_set(api("/automation/workflows/?limit=200&disabled=1"))
    wf_item = one(workflow_rows, "handle", WORKFLOW_HANDLE, "WF-35 workflow")
    wf = api("/automation/workflows/" + wf_item["workflowID"]) if wf_item else None
    registry_wf = registry.get("workflows", {}).get(WORKFLOW_CODE)
    if registry_wf and not is_unset(registry_wf.get("workflowID")) and \
            (not wf or wf.get("workflowID") != registry_wf["workflowID"]):
        raise RuntimeError("WF-35 registry workflow ID mismatch")
    if wf and (wf.get("issues") or workflow_semantics(wf) !=
               workflow_semantics(workflow_payload(template, config()["domain_workflow_secret"]))):
        raise RuntimeError("Existing WF-35 workflow differs from template")
    triggers = response_set(api("/automation/triggers/?limit=300&disabled=1"))
    own_triggers = [item for item in triggers if wf and item.get("workflowID") == wf["workflowID"]]
    if len(own_triggers) > 1:
        raise RuntimeError("Multiple WF-35 native triggers")
    trigger = own_triggers[0] if own_triggers else None
    if trigger and not trigger_matches(trigger, trigger_payload(wf["workflowID"], template)):
        raise RuntimeError("Existing WF-35 trigger differs from template")
    if trigger and registry_wf and not is_unset(registry_wf.get("triggerID")) and \
            registry_wf["triggerID"] != trigger["triggerID"]:
        raise RuntimeError("WF-35 registry trigger ID mismatch")

    role_rows = response_set(api("/system/roles/?limit=200"))
    guard = one(role_rows, "handle", GUARD_HANDLE, "application guard role")
    authenticated = one(role_rows, "handle", "authenticated", "authenticated role")
    if not guard or not authenticated:
        raise RuntimeError("Native application guard or authenticated role is missing")
    guard_id = require_id(guard.get("roleID"), "application guard role ID")
    authenticated_rules = exact_rules("automation", require_id(authenticated.get("roleID"), "authenticated role ID"),
                                      "corteza::automation:workflow/*")
    if not any(row["operation"] == "execute" and row["access"] == "deny" for row in authenticated_rules):
        raise RuntimeError("Authenticated wildcard workflow execute deny is missing")
    registry_roles = {handle: require_id(value, handle) for handle, value in registry["roles"].items()}
    if not set(BASE_ROLE_HANDLES) <= set(registry_roles):
        raise RuntimeError("One or more base project roles are missing")
    for handle, role_id in registry_roles.items():
        role = one(role_rows, "handle", handle, "project role")
        if not role or role.get("roleID") != role_id:
            raise RuntimeError(f"Project role identity drift: {handle}")
    prefix = f"epilaniya-role-{ns}-"
    dynamic_roles = {row["handle"]: require_id(row.get("roleID"), "dynamic role ID")
                     for row in role_rows if str(row.get("handle", "")).startswith(prefix)
                     and not row.get("deletedAt") and not row.get("archivedAt")}
    for handle, role_id in dynamic_roles.items():
        if handle in registry_roles and registry_roles[handle] != role_id:
            raise RuntimeError("Dynamic role identity drift")
    managed_roles = {**registry_roles, **dynamic_roles}
    all_role_ids = [*managed_roles.values(), guard_id]

    field_acl = {}
    field_id = fields.get(FIELD_NAME, {}).get("fieldID")
    if field_id:
        resource = f"corteza::compose:module-field/{ns}/{module_id}/{field_id}"
        reject_unmanaged_allows(resource, "record.value.update", all_role_ids)
        no_explicit_field_read(resource)
        field_acl = {role_id: exact_rules("compose", role_id, resource) for role_id in all_role_ids}
    workflow_acl = {}
    if wf:
        resource = "corteza::automation:workflow/" + wf["workflowID"]
        reject_unmanaged_allows(resource, "execute", all_role_ids)
        workflow_acl = {role_id: exact_rules("automation", role_id, resource) for role_id in all_role_ids}
        if any(row["operation"] == "execute" and row["access"] == "allow"
               for row in workflow_acl[guard_id]):
            raise RuntimeError("Application guard must not allow WF-35 execute")
    return {"target": {"root": str(ROOT), "database": args.expect_database,
                       "namespaceID": ns, "moduleID": module_id, "guardRoleID": guard_id},
            "module": module, "workflow": wf, "trigger": trigger,
            "managedRoles": managed_roles, "fieldACL": field_acl, "workflowACL": workflow_acl,
            "registry": registry, "registrySHA256": hashlib.sha256(REGISTRY.read_bytes()).hexdigest(),
            "templateSHA256": hashlib.sha256(args.template.read_bytes()).hexdigest()}


def plan_summary(snapshot: dict) -> dict:
    field_exists = any(field.get("name") == FIELD_NAME for field in snapshot["module"]["fields"])
    return {"target": snapshot["target"], "field": "verify" if field_exists else "add",
            "workflow": "verify" if snapshot["workflow"] else "create",
            "trigger": "verify" if snapshot["trigger"] else "create",
            "managedRoleCount": len(snapshot["managedRoles"]), "baselineDigest": digest(snapshot)}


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
    previous = next((row["access"] for row in before if row["operation"] == operation), "inherit")
    if previous == access:
        return
    api(f"/{component}/permissions/{role_id}/rules", "PATCH",
        {"rules": [rule(role_id, resource, operation, access)]})
    after = exact_rules(component, role_id, resource)
    saved = next((row["access"] for row in after if row["operation"] == operation), "inherit")
    if saved != access:
        raise RuntimeError(f"Native {component} ACL readback failed: {role_id}/{operation}")


def set_registry(snapshot: dict, template: dict, field_id: str, workflow_id: str,
                 trigger_id: str, reader_user: str) -> None:
    if hashlib.sha256(REGISTRY.read_bytes()).hexdigest() != snapshot["registrySHA256"]:
        raise RuntimeError("Registry changed during provisioning")
    updated = copy.deepcopy(snapshot["registry"])
    lead_fields = updated["modules"]["leads"]["fields"]
    matching = [field for field in lead_fields if field["name"] == FIELD_NAME]
    if len(matching) > 1:
        raise RuntimeError("Duplicate budget field in registry")
    if not matching:
        lead_fields.append(copy.deepcopy(template["leadField"]))
        matching = [lead_fields[-1]]
    if not is_unset(matching[0].get("fieldID")) and matching[0]["fieldID"] != field_id:
        raise RuntimeError("Budget field registry ID conflict")
    matching[0]["fieldID"] = field_id
    workflow = updated.setdefault("workflows", {}).setdefault(
        WORKFLOW_CODE, copy.deepcopy(template["registryWorkflowTemplate"]))
    if (not is_unset(workflow.get("workflowID")) and workflow["workflowID"] != workflow_id) or \
            (not is_unset(workflow.get("triggerID")) and workflow["triggerID"] != trigger_id) or \
            workflow.get("handle") != WORKFLOW_HANDLE or workflow.get("stepID") != "10":
        raise RuntimeError("WF-35 registry identity conflict")
    workflow.update({"workflowID": workflow_id, "triggerID": trigger_id,
                     "executePolicySource": "corteza"})
    original_stat = REGISTRY.stat()
    fd, temporary = tempfile.mkstemp(prefix=".registry-wf35-", suffix=".json", dir=REGISTRY.parent)
    try:
        os.fchown(fd, original_stat.st_uid, original_stat.st_gid)
        with os.fdopen(fd, "w") as stream:
            json.dump(updated, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, original_stat.st_mode & 0o777)
        os.replace(temporary, REGISTRY)
        directory_fd = os.open(REGISTRY.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    saved = read_json(REGISTRY)
    final_stat = REGISTRY.stat()
    if final_stat.st_uid != original_stat.st_uid or final_stat.st_gid != original_stat.st_gid or \
            final_stat.st_mode & 0o777 != original_stat.st_mode & 0o777 or \
            saved["modules"]["leads"]["moduleID"] != snapshot["target"]["moduleID"] or \
            saved["workflows"][WORKFLOW_CODE]["workflowID"] != workflow_id or \
            next(f for f in saved["modules"]["leads"]["fields"] if f["name"] == FIELD_NAME)["fieldID"] != field_id:
        raise RuntimeError("Registry owner/mode/ID readback mismatch")
    if not reader_user or not reader_user.replace("-", "").replace("_", "").isalnum():
        raise RuntimeError("Invalid registry reader user")
    subprocess.run(["runuser", "-u", reader_user, "--", "test", "-r", str(REGISTRY)],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def apply(snapshot: dict, args: argparse.Namespace) -> dict:
    current = collect(args)
    if digest(current) != digest(snapshot):
        raise RuntimeError("Native/runtime baseline changed; create a new plan")
    subprocess.run(["runuser", "-u", args.reader_user, "--", "test", "-r", str(REGISTRY)],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    backup_info = backup()
    if digest(collect(args)) != digest(snapshot):
        raise RuntimeError("Native/runtime baseline changed during backup; create a new plan")
    registry, template = load_target(args)
    ns = registry["namespaceID"]
    module_id = registry["modules"]["leads"]["moduleID"]
    module_path = f"/compose/namespace/{ns}/module/{module_id}"
    before = api(module_path)
    if digest(before) != digest(snapshot["module"]):
        raise RuntimeError("Leads module changed after backup")
    fields_before = {field["name"]: field for field in before["fields"]}
    if FIELD_NAME not in fields_before:
        payload = {key: copy.deepcopy(before[key]) for key in
                   ("handle", "name", "meta", "config", "fields", "updatedAt") if key in before}
        payload["fields"].append(template["nativeLeadField"])
        saved = api(module_path, "POST", payload)
        if saved.get("issues"):
            raise RuntimeError("Native leads module reports issues after budget field add")
    after = api(module_path)
    old_semantics = {field["name"]: field_semantics(field) for field in before["fields"]}
    new_semantics = {field["name"]: field_semantics(field) for field in after["fields"]}
    if {name: new_semantics.get(name) for name in old_semantics} != old_semantics or \
            len(after["fields"]) != len(before["fields"]) + (0 if FIELD_NAME in fields_before else 1):
        raise RuntimeError("Budget field add changed existing leads fields")
    budget_field = next(field for field in after["fields"] if field["name"] == FIELD_NAME)
    if not budget_field_matches(budget_field, template["nativeLeadField"]) or after.get("issues"):
        raise RuntimeError("Budget field native readback mismatch")
    field_id = require_id(budget_field["fieldID"], "budget field ID")
    field_resource = f"corteza::compose:module-field/{ns}/{module_id}/{field_id}"
    all_role_ids = [*snapshot["managedRoles"].values(), snapshot["target"]["guardRoleID"]]
    reject_unmanaged_allows(field_resource, "record.value.update", all_role_ids)
    no_explicit_field_read(field_resource)
    for role_id in all_role_ids:
        patch_rule("compose", role_id, field_resource, "record.value.update", "deny")
    for role_id in all_role_ids:
        actual = {row["operation"]: row["access"] for row in exact_rules("compose", role_id, field_resource)}
        if actual.get("record.value.update") != "deny" or "record.value.read" in actual:
            raise RuntimeError("Budget field ACL readback mismatch")

    wf = snapshot["workflow"]
    if not wf:
        current_wf = one(response_set(api("/automation/workflows/?limit=200&disabled=1")),
                         "handle", WORKFLOW_HANDLE, "WF-35 workflow")
        if current_wf:
            raise RuntimeError("WF-35 appeared after baseline; create a new plan")
        wf = api("/automation/workflows/", "POST",
                 workflow_payload(template, config()["domain_workflow_secret"]))
    elif digest(api("/automation/workflows/" + wf["workflowID"])) != digest(wf):
        raise RuntimeError("WF-35 changed after baseline")
    wf_id = require_id(wf.get("workflowID"), "WF-35 workflow ID")
    wf = api("/automation/workflows/" + wf_id)
    if wf.get("issues") or workflow_semantics(wf) != \
            workflow_semantics(workflow_payload(template, config()["domain_workflow_secret"])):
        raise RuntimeError("WF-35 native workflow readback mismatch")
    trigger = snapshot["trigger"]
    if not trigger:
        current_triggers = response_set(api("/automation/triggers/?limit=300&disabled=1"))
        if any(item.get("workflowID") == wf_id for item in current_triggers):
            raise RuntimeError("WF-35 trigger appeared after baseline; create a new plan")
        trigger = api("/automation/triggers/", "POST", trigger_payload(wf_id, template))
    elif digest(api("/automation/triggers/" + trigger["triggerID"])) != digest(trigger):
        raise RuntimeError("WF-35 trigger changed after baseline")
    trigger_id = require_id(trigger.get("triggerID"), "WF-35 trigger ID")
    trigger = api("/automation/triggers/" + trigger_id)
    if not trigger_matches(trigger, trigger_payload(wf_id, template)):
        raise RuntimeError("WF-35 native trigger readback mismatch")

    wf_resource = "corteza::automation:workflow/" + wf_id
    reject_unmanaged_allows(wf_resource, "execute", all_role_ids)
    for handle, role_id in snapshot["managedRoles"].items():
        for operation in WORKFLOW_DENIES:
            patch_rule("automation", role_id, wf_resource, operation, "deny")
        patch_rule("automation", role_id, wf_resource, "execute",
                   "allow" if handle in ALLOWED_HANDLES else "inherit")
    guard_id = snapshot["target"]["guardRoleID"]
    for operation in WORKFLOW_DENIES:
        patch_rule("automation", guard_id, wf_resource, operation, "deny")
    for handle, role_id in snapshot["managedRoles"].items():
        actual = {row["operation"]: row["access"] for row in exact_rules("automation", role_id, wf_resource)}
        if any(actual.get(operation) != "deny" for operation in WORKFLOW_DENIES) or \
                actual.get("execute", "inherit") != ("allow" if handle in ALLOWED_HANDLES else "inherit"):
            raise RuntimeError(f"WF-35 native ACL readback mismatch: {handle}")
    guard_rules = {row["operation"]: row["access"] for row in exact_rules("automation", guard_id, wf_resource)}
    if any(guard_rules.get(operation) != "deny" for operation in WORKFLOW_DENIES) or \
            guard_rules.get("execute", "inherit") != "inherit":
        raise RuntimeError("WF-35 guard ACL readback mismatch")
    no_explicit_field_read(field_resource)
    set_registry(snapshot, template, field_id, wf_id, trigger_id, args.reader_user)
    return {"applied": True, "backup": backup_info, "fieldID": field_id,
            "workflowID": wf_id, "triggerID": trigger_id}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("plan", "apply"))
    parser.add_argument("--expect-database", required=True)
    parser.add_argument("--expect-namespace-id", required=True)
    parser.add_argument("--template", type=Path, default=TEMPLATE_DEFAULT)
    parser.add_argument("--baseline", type=Path, help="Private plan snapshot required for apply")
    parser.add_argument("--reader-user", default="epilaniya", help="Domain service account for registry readback")
    args = parser.parse_args()
    require_id(args.expect_namespace_id, "expected namespace ID")
    args.template = args.template.resolve()
    if not args.template.is_file():
        raise RuntimeError("WF-35 portable template is missing")
    if args.mode == "plan":
        if args.baseline:
            parser.error("--baseline is only used for apply")
        snapshot = collect(args)
        stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        path = SNAPSHOTS / f"wf35-{stamp}.json"
        private_json(path, snapshot)
        print(json.dumps({**plan_summary(snapshot), "baseline": str(path)}, ensure_ascii=False, indent=2))
        return
    if not args.baseline:
        parser.error("apply requires --baseline")
    baseline = args.baseline.resolve()
    if SNAPSHOTS.resolve() not in baseline.parents or baseline.stat().st_mode & 0o077:
        raise RuntimeError("Baseline must be a private snapshot in this project's .runtime/snapshots")
    result = apply(read_json(baseline), args)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
