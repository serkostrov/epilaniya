#!/usr/bin/env python3
"""Address-only native WF-36 workflow and ACL provisioning; no product writes.

Requires the ten retail metadata fields to have been independently provisioned
and read back first. ``plan`` is GET/SELECT only plus a private baseline file;
``apply`` rechecks that exact baseline, makes a restorable backup and touches
only WF-36 workflow, trigger, scoped ACL and its registry entry.
"""
from __future__ import annotations

import argparse
import copy
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts/config"))
sys.path.insert(0, str(ROOT))
from common import BLUEPRINT, REGISTRY, api, config, read_json  # noqa: E402
from scripts.runtime.runtime import private_json  # noqa: E402
from scripts.migration import provision_amocrm_budget as existing  # noqa: E402

TEMPLATE_DEFAULT = Path(__file__).with_name("wf36-template.json")
NATIVE_API = ROOT / "config/generated/native-api.json"
SNAPSHOTS = ROOT / ".runtime/snapshots"
CODE = "WF-36"
HANDLE = "epilaniya_wf_36"
ALLOWED_HANDLES = {"epilaniya-migration-operator", "epilaniya-configurator"}
BASE_FIELDS = ("network_id", "code", "name", "price_minor", "branch_ids", "active")
METADATA_FIELDS = ("source_category_tenant", "source_category_id",
                   "source_category_name", "receipt_name", "sku", "barcode",
                   "sale_unit", "writeoff_unit", "writeoff_per_sale_unit",
                   "net_mass_g")


def digest(value: object) -> str:
    return existing.digest(value)


def workflow_payload(template: dict, secret: str) -> dict:
    payload = copy.deepcopy(template["workflowNative"])
    secrets = [arg for step in payload.get("steps", [])
               for arg in step.get("arguments", [])
               if arg.get("target") == "headerAuthBearer"]
    urls = [arg.get("value") for step in payload.get("steps", [])
            for arg in step.get("arguments", []) if arg.get("target") == "url"]
    if (len(secrets) != 1 or
            secrets[0].get("value") != "__RUNTIME_DOMAIN_WORKFLOW_SECRET__" or
            urls != ["http://127.0.0.1:18083/internal/workflows/WF-36"] or
            payload.get("handle") != HANDLE or payload.get("trace") is not False or
            payload.get("runAs") != "0" or payload.get("enabled") is not True):
        raise RuntimeError("WF-36 native bridge security drift")
    steps = {step.get("stepID"): step for step in payload.get("steps", [])}
    if steps.get("10", {}).get("kind") != "gateway" or \
            steps.get("20", {}).get("ref") != "httpRequestSend":
        raise RuntimeError("WF-36 native bridge steps differ")
    secrets[0]["value"] = secret
    return payload


def load_target(args: argparse.Namespace) -> tuple[dict, dict, dict]:
    settings = config()
    if (Path(str(settings.get("project_root", ""))).resolve() != ROOT.resolve() or
            int(settings.get("corteza_port", 0)) != 18082 or
            settings.get("database") != args.expect_database or
            existing.query("SELECT current_database()") != args.expect_database):
        raise RuntimeError("WF-36 target root, port or database differs")
    template = read_json(args.template)
    blueprint = read_json(BLUEPRINT)
    native = read_json(NATIVE_API)
    registry = read_json(REGISTRY)
    definition = [item for item in blueprint["workflows"] if item.get("code") == CODE]
    retail = [item for item in blueprint["module_definitions"]
              if item.get("handle") == "retail_items"]
    if len(definition) != 1 or len(retail) != 1:
        raise RuntimeError("WF-36 blueprint definition missing or duplicate")
    fields = retail[0]["fields"]
    names = tuple(field["name"] for field in fields)
    if names != BASE_FIELDS + METADATA_FIELDS:
        raise RuntimeError("WF-36 retail metadata blueprint fields changed")
    metadata = fields[len(BASE_FIELDS):]
    if any(field.get("required") or not field.get("read_only") for field in metadata):
        raise RuntimeError("WF-36 retail metadata must be optional and read-only")
    native_fields = [field for field in native["modules"]["retail_items"]["fields"]
                     if field["name"] in METADATA_FIELDS]
    registry_template = template.get("registryWorkflowTemplate") or {}
    if (template.get("format") != "epilaniya-wf36-template-v1" or
            template.get("namespaceSlug") != "epilaniya" or
            template.get("metadataFields") != metadata or
            template.get("nativeRetailFields") != native_fields or
            template.get("workflowDefinition") != definition[0] or
            template.get("workflowNative") != native["workflows"][CODE] or
            template.get("nativeExecuteOperation") != "execute" or
            set(template.get("allowedRoleHandles", [])) != ALLOWED_HANDLES or
            registry_template.get("handle") != HANDLE or
            registry_template.get("stepID") != "10" or
            registry_template.get("executePolicySource") != "corteza" or
            not existing.is_unset(registry_template.get("workflowID")) or
            not existing.is_unset(registry_template.get("triggerID"))):
        raise RuntimeError("WF-36 template differs from local blueprint/native contract")
    workflow_payload(template, settings["domain_workflow_secret"])
    ns = existing.require_id(registry.get("namespaceID"), "namespace ID")
    if ns != args.expect_namespace_id:
        raise RuntimeError("WF-36 namespace differs from target")
    namespace = api(f"/compose/namespace/{ns}")
    if namespace.get("namespaceID") != ns or namespace.get("slug") != "epilaniya":
        raise RuntimeError("WF-36 native namespace identity drift")
    module = registry["modules"]["retail_items"]
    if module.get("table") != "compose_record" or \
            tuple(field["name"] for field in module["fields"]) != names:
        raise RuntimeError("WF-36 registered retail schema incomplete")
    for field in module["fields"]:
        existing.require_id(field.get("fieldID"),
                            f"retail field {field['name']} ID")
    return registry, template, {"blueprintSHA256": hashlib.sha256(BLUEPRINT.read_bytes()).hexdigest(),
                                "nativeApiSHA256": hashlib.sha256(NATIVE_API.read_bytes()).hexdigest()}


def collect(args: argparse.Namespace) -> dict:
    registry, template, source_hashes = load_target(args)
    ns = registry["namespaceID"]
    module_id = existing.require_id(registry["modules"]["retail_items"]["moduleID"],
                                    "retail module ID")
    module_path = f"/compose/namespace/{ns}/module/{module_id}"
    module = api(module_path)
    if (module.get("moduleID") != module_id or module.get("handle") != "retail_items" or
            module.get("config", {}).get("dal", {}).get("ident") != "compose_record" or
            module.get("issues")):
        raise RuntimeError("WF-36 native retail module identity drift")
    expected = registry["modules"]["retail_items"]["fields"]
    fields = module.get("fields", [])
    if (len(fields) != len(expected) or
            set(field["name"] for field in fields) != set(field["name"] for field in expected)):
        raise RuntimeError("WF-36 native retail fields differ from registry")
    by_name = {field["name"]: field for field in fields}
    for mapped in expected:
        current = by_name[mapped["name"]]
        if current.get("fieldID") != mapped["fieldID"] or \
                current.get("kind") != mapped["corteza_kind"]:
            raise RuntimeError("WF-36 native retail field ID/kind drift")
    for desired in template["nativeRetailFields"]:
        current = by_name[desired["name"]]
        if (current.get("isRequired") or current.get("isMulti") or
                current.get("options") != desired["options"] or
                current.get("config", {}).get("dal") != desired["config"]["dal"]):
            raise RuntimeError("WF-36 native metadata field semantics drift")

    workflows = existing.response_set(api("/automation/workflows/?limit=200&disabled=1"))
    item = existing.one(workflows, "handle", HANDLE, "WF-36 workflow")
    workflow = api("/automation/workflows/" + item["workflowID"]) if item else None
    registered = registry.get("workflows", {}).get(CODE)
    if registered and not existing.is_unset(registered.get("workflowID")) and \
            (not workflow or workflow.get("workflowID") != registered["workflowID"]):
        raise RuntimeError("WF-36 registry workflow ID mismatch")
    if workflow and (workflow.get("issues") or
                     existing.workflow_semantics(workflow) !=
                     existing.workflow_semantics(workflow_payload(
                         template, config()["domain_workflow_secret"]))):
        raise RuntimeError("WF-36 existing native workflow differs")
    triggers = existing.response_set(api("/automation/triggers/?limit=300&disabled=1"))
    own = [row for row in triggers if workflow and
           row.get("workflowID") == workflow["workflowID"]]
    if len(own) > 1:
        raise RuntimeError("WF-36 has multiple native triggers")
    trigger = own[0] if own else None
    if trigger and not existing.trigger_matches(
            trigger, existing.trigger_payload(workflow["workflowID"], template)):
        raise RuntimeError("WF-36 existing native trigger differs")
    if trigger and registered and not existing.is_unset(registered.get("triggerID")) and \
            registered["triggerID"] != trigger["triggerID"]:
        raise RuntimeError("WF-36 registry trigger ID mismatch")

    roles = existing.response_set(api("/system/roles/?limit=200"))
    guard = existing.one(roles, "handle", existing.GUARD_HANDLE, "application guard")
    authenticated = existing.one(roles, "handle", "authenticated", "authenticated role")
    if not guard or not authenticated:
        raise RuntimeError("WF-36 native guard/authenticated roles missing")
    guard_id = existing.require_id(guard.get("roleID"), "application guard ID")
    auth_rules = existing.exact_rules("automation", existing.require_id(
        authenticated.get("roleID"), "authenticated role ID"),
        "corteza::automation:workflow/*")
    if not any(row["operation"] == "execute" and row["access"] == "deny"
               for row in auth_rules):
        raise RuntimeError("WF-36 authenticated wildcard execute deny missing")
    base_roles = {handle: existing.require_id(role_id, handle)
                  for handle, role_id in registry["roles"].items()}
    if not set(existing.BASE_ROLE_HANDLES) <= set(base_roles):
        raise RuntimeError("WF-36 managed role set incomplete")
    for handle, role_id in base_roles.items():
        row = existing.one(roles, "handle", handle, "project role")
        if not row or row.get("roleID") != role_id:
            raise RuntimeError("WF-36 project role identity drift")
    prefix = f"epilaniya-role-{ns}-"
    dynamic = {row["handle"]: existing.require_id(row.get("roleID"), "dynamic role")
               for row in roles if str(row.get("handle", "")).startswith(prefix)
               and not row.get("deletedAt") and not row.get("archivedAt")}
    managed = {**base_roles, **dynamic}
    if len(set(managed.values())) != len(managed):
        raise RuntimeError("WF-36 duplicate managed role ID")
    field_acl = {}
    all_role_ids = [*managed.values(), guard_id]
    for name in METADATA_FIELDS:
        field_id = by_name[name]["fieldID"]
        resource = f"corteza::compose:module-field/{ns}/{module_id}/{field_id}"
        existing.reject_unmanaged_allows(resource, "record.value.update", all_role_ids)
        existing.no_explicit_field_read(resource)
        field_acl[name] = {role_id: existing.exact_rules("compose", role_id, resource)
                           for role_id in all_role_ids}
    acl = {}
    if workflow:
        resource = "corteza::automation:workflow/" + workflow["workflowID"]
        existing.reject_unmanaged_allows(resource, "execute",
                                         [*managed.values(), guard_id])
        acl = {role_id: existing.exact_rules("automation", role_id, resource)
               for role_id in [*managed.values(), guard_id]}
        if any(row["operation"] == "execute" and row["access"] == "allow"
               for row in acl[guard_id]):
            raise RuntimeError("WF-36 application guard cannot execute")
    return {"target": {"root": str(ROOT), "database": args.expect_database,
                       "namespaceID": ns, "moduleID": module_id,
                       "guardRoleID": guard_id},
            "module": module, "workflow": workflow, "trigger": trigger,
            "managedRoles": managed, "fieldACL": field_acl, "workflowACL": acl,
            "registry": registry,
            "registrySHA256": hashlib.sha256(REGISTRY.read_bytes()).hexdigest(),
            "templateSHA256": hashlib.sha256(args.template.read_bytes()).hexdigest(),
            **source_hashes}


def set_registry(snapshot: dict, template: dict, workflow_id: str,
                 trigger_id: str, reader_user: str) -> None:
    if hashlib.sha256(REGISTRY.read_bytes()).hexdigest() != snapshot["registrySHA256"]:
        raise RuntimeError("WF-36 registry changed during provisioning")
    updated = copy.deepcopy(snapshot["registry"])
    entry = updated.setdefault("workflows", {}).setdefault(
        CODE, copy.deepcopy(template["registryWorkflowTemplate"]))
    if (entry.get("handle") != HANDLE or entry.get("stepID") != "10" or
            entry.get("executePolicySource") != "corteza" or
            not existing.is_unset(entry.get("workflowID")) and entry["workflowID"] != workflow_id or
            not existing.is_unset(entry.get("triggerID")) and entry["triggerID"] != trigger_id):
        raise RuntimeError("WF-36 registry workflow identity conflict")
    entry.update({"workflowID": workflow_id, "triggerID": trigger_id,
                  "executePolicySource": "corteza"})
    stat = REGISTRY.stat()
    fd, temporary = tempfile.mkstemp(prefix=".registry-wf36-", suffix=".json",
                                     dir=REGISTRY.parent)
    try:
        os.fchown(fd, stat.st_uid, stat.st_gid)
        with os.fdopen(fd, "w") as stream:
            json.dump(updated, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, stat.st_mode & 0o777)
        os.replace(temporary, REGISTRY)
        directory = os.open(REGISTRY.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    saved = read_json(REGISTRY)
    if (saved["workflows"][CODE]["workflowID"] != workflow_id or
            saved["workflows"][CODE]["triggerID"] != trigger_id or
            saved["modules"]["retail_items"] != snapshot["registry"]["modules"]["retail_items"] or
            REGISTRY.stat().st_uid != stat.st_uid or
            REGISTRY.stat().st_gid != stat.st_gid or
            REGISTRY.stat().st_mode & 0o777 != stat.st_mode & 0o777):
        raise RuntimeError("WF-36 registry readback/owner/mode mismatch")
    if not reader_user or not reader_user.replace("-", "").replace("_", "").isalnum():
        raise RuntimeError("WF-36 registry reader user invalid")
    subprocess.run(["runuser", "-u", reader_user, "--", "test", "-r", str(REGISTRY)],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def apply(snapshot: dict, args: argparse.Namespace) -> dict:
    current = collect(args)
    if digest(current) != digest(snapshot):
        raise RuntimeError("WF-36 native/runtime baseline changed; make a new plan")
    backup = existing.backup()
    if digest(collect(args)) != digest(snapshot):
        raise RuntimeError("WF-36 native/runtime baseline changed during backup")
    registry, template, _ = load_target(args)
    ns = registry["namespaceID"]
    module_id = snapshot["target"]["moduleID"]
    managed = [*snapshot["managedRoles"].values(), snapshot["target"]["guardRoleID"]]
    native_fields = {field["name"]: field for field in snapshot["module"]["fields"]}
    for name in METADATA_FIELDS:
        field_id = native_fields[name]["fieldID"]
        resource = f"corteza::compose:module-field/{ns}/{module_id}/{field_id}"
        existing.reject_unmanaged_allows(resource, "record.value.update", managed)
        existing.no_explicit_field_read(resource)
        for role_id in managed:
            existing.patch_rule("compose", role_id, resource, "record.value.update", "deny")
        for role_id in managed:
            rules = {row["operation"]: row["access"] for row in
                     existing.exact_rules("compose", role_id, resource)}
            if rules.get("record.value.update") != "deny" or "record.value.read" in rules:
                raise RuntimeError("WF-36 metadata field ACL readback mismatch")
    workflow = snapshot["workflow"]
    if workflow is None:
        current_workflows = existing.response_set(api("/automation/workflows/?limit=200&disabled=1"))
        if existing.one(current_workflows, "handle", HANDLE, "WF-36 workflow"):
            raise RuntimeError("WF-36 workflow appeared after baseline")
        workflow = api("/automation/workflows/", "POST",
                       workflow_payload(template, config()["domain_workflow_secret"]))
    workflow_id = existing.require_id(workflow.get("workflowID"), "WF-36 workflow ID")
    workflow = api("/automation/workflows/" + workflow_id)
    if workflow.get("issues") or existing.workflow_semantics(workflow) != \
            existing.workflow_semantics(workflow_payload(
                template, config()["domain_workflow_secret"])):
        raise RuntimeError("WF-36 native workflow readback mismatch")
    trigger = snapshot["trigger"]
    if trigger is None:
        current_triggers = existing.response_set(api("/automation/triggers/?limit=300&disabled=1"))
        if any(row.get("workflowID") == workflow_id for row in current_triggers):
            raise RuntimeError("WF-36 trigger appeared after baseline")
        trigger = api("/automation/triggers/", "POST",
                      existing.trigger_payload(workflow_id, template))
    trigger_id = existing.require_id(trigger.get("triggerID"), "WF-36 trigger ID")
    trigger = api("/automation/triggers/" + trigger_id)
    if not existing.trigger_matches(trigger,
                                    existing.trigger_payload(workflow_id, template)):
        raise RuntimeError("WF-36 native trigger readback mismatch")
    resource = "corteza::automation:workflow/" + workflow_id
    existing.reject_unmanaged_allows(resource, "execute", managed)
    for handle, role_id in snapshot["managedRoles"].items():
        for operation in existing.WORKFLOW_DENIES:
            existing.patch_rule("automation", role_id, resource, operation, "deny")
        existing.patch_rule("automation", role_id, resource, "execute",
                            "allow" if handle in ALLOWED_HANDLES else "inherit")
    guard_id = snapshot["target"]["guardRoleID"]
    for operation in existing.WORKFLOW_DENIES:
        existing.patch_rule("automation", guard_id, resource, operation, "deny")
    for handle, role_id in snapshot["managedRoles"].items():
        rules = {row["operation"]: row["access"] for row in
                 existing.exact_rules("automation", role_id, resource)}
        if (any(rules.get(operation) != "deny" for operation in existing.WORKFLOW_DENIES) or
                rules.get("execute", "inherit") !=
                ("allow" if handle in ALLOWED_HANDLES else "inherit")):
            raise RuntimeError("WF-36 managed role ACL readback mismatch")
    guard_rules = {row["operation"]: row["access"] for row in
                   existing.exact_rules("automation", guard_id, resource)}
    if (any(guard_rules.get(operation) != "deny" for operation in existing.WORKFLOW_DENIES) or
            guard_rules.get("execute", "inherit") != "inherit"):
        raise RuntimeError("WF-36 guard ACL readback mismatch")
    set_registry(snapshot, template, workflow_id, trigger_id, args.reader_user)
    return {"applied": True, "backup": backup,
            "workflowID": workflow_id, "triggerID": trigger_id}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("plan", "apply"))
    parser.add_argument("--expect-database", required=True)
    parser.add_argument("--expect-namespace-id", required=True)
    parser.add_argument("--template", type=Path, default=TEMPLATE_DEFAULT)
    parser.add_argument("--baseline", type=Path)
    parser.add_argument("--reader-user", default="epilaniya")
    args = parser.parse_args()
    existing.require_id(args.expect_namespace_id, "expected namespace ID")
    args.template = args.template.resolve()
    if not args.template.is_file():
        raise RuntimeError("WF-36 portable template missing")
    if args.mode == "plan":
        if args.baseline:
            parser.error("--baseline is only used for apply")
        snapshot = collect(args)
        stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        path = SNAPSHOTS / f"wf36-{stamp}.json"
        private_json(path, snapshot)
        print(json.dumps({"target": snapshot["target"],
                          "workflow": "verify" if snapshot["workflow"] else "create",
                          "managedRoleCount": len(snapshot["managedRoles"]),
                          "baselineDigest": digest(snapshot),
                          "baseline": str(path)}, ensure_ascii=False, indent=2))
        return
    if not args.baseline:
        parser.error("apply requires --baseline")
    baseline = args.baseline.resolve()
    if SNAPSHOTS.resolve() not in baseline.parents or baseline.stat().st_mode & 0o077:
        raise RuntimeError("WF-36 baseline must be private in this project's snapshots")
    print(json.dumps(apply(read_json(baseline), args), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
