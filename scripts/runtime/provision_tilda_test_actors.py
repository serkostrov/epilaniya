#!/usr/bin/env python3
"""Provision isolated TEST machine actors for the Tilda widget and form intake."""

import datetime as dt
import importlib.util
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts/config"))
from common import REGISTRY, api, config, grant, read_json, rule  # noqa: E402
from scripts.runtime.runtime import private_json  # noqa: E402

spec = importlib.util.spec_from_file_location("capability_helpers", ROOT / "scripts/runtime/provision-capability-reader.py")
helpers = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helpers)

ACTORS = {
    "widget": {
        "handle": "epilaniya-widget-tilda-test",
        "name": "TEST — виджет Tilda",
        "workflows": ("WF-04",),
        "credential": "widget-epilaniya-demo-client.json",
    },
    "form": {
        "handle": "epilaniya-tilda-form-test",
        "name": "TEST — форма Tilda",
        "workflows": ("WF-01", "WF-02"),
        "credential": "tilda-client.json",
    },
}


def exact_existing(handle):
    roles = helpers.response_set(api("/system/roles/?limit=1000&deleted=1&archived=1"))
    users = helpers.response_set(api("/system/users/?limit=1000&deleted=1&suspended=1"))
    users += helpers.response_set(api("/system/users/?limit=1000&deleted=1&suspended=1&kind=bot"))
    clients = helpers.response_set(api("/system/auth/clients/?limit=1000&deleted=1"))
    return {
        "role": helpers.one_exact(roles, handle, "role"),
        "user": helpers.one_exact(list({u["userID"]: u for u in users}.values()), handle, "user"),
        "client": helpers.one_exact(clients, handle, "OAuth client"),
    }


def permissions(role_id, registry, allowed):
    result = []
    for code, flow in registry["workflows"].items():
        resource = "corteza::automation:workflow/" + str(flow["workflowID"])
        for operation in ("execute", "read", "update", "delete", "triggers.manage", "sessions.manage"):
            result.append(rule(role_id, resource, operation, "allow" if code in allowed and operation == "execute" else "deny"))
    for component in ("system", "compose", "automation"):
        result.append(rule(role_id, f"corteza::{component}/", "grant", "deny"))
    ns = str(registry["namespaceID"])
    result.append(rule(role_id, f"corteza::compose:namespace/{ns}", "read", "deny"))
    for module in registry["modules"].values():
        module_id = str(module["moduleID"])
        module_resource = f"corteza::compose:module/{ns}/{module_id}"
        record_resource = f"corteza::compose:record/{ns}/{module_id}/*"
        for operation in ("read", "records.search", "record.create", "owned-record.create"):
            result.append(rule(role_id, module_resource, operation, "deny"))
        for operation in ("read", "update", "delete"):
            result.append(rule(role_id, record_resource, operation, "deny"))
    return result


def main():
    if sys.argv[1:] not in (["--dry-run"], ["--apply-approved"]):
        raise RuntimeError("Use --dry-run or --apply-approved")
    apply = sys.argv[1:] == ["--apply-approved"]
    environment = config()
    if Path(environment["project_root"]).resolve() != ROOT or int(environment["corteza_port"]) != 18082:
        raise RuntimeError("Unexpected Corteza runtime")
    fixture = read_json(ROOT / ".runtime/test-fixture.json")
    if not str(fixture["networkId"]).isdigit() or not all(str(fixture[key]).isdigit() for key in ("branchA", "branchB")):
        raise RuntimeError("Invalid TEST fixture")
    registry = read_json(REGISTRY)
    for spec in ACTORS.values():
        for code in spec["workflows"]:
            if code not in registry["workflows"]:
                raise RuntimeError(f"Missing workflow {code}")
    # The native network check is independent of the filename or saved fixture.
    sql = "SELECT coalesce(\"values\"->'code'->>0,'') FROM " + registry["modules"]["networks"]["table"] + " WHERE id=" + str(fixture["networkId"])
    from common import query
    if not query(sql).startswith("TEST_"):
        raise RuntimeError("Refusing to provision outside a TEST network")
    existing = {kind: exact_existing(spec["handle"]) for kind, spec in ACTORS.items()}
    if not apply:
        print(json.dumps({"dryRun": True, "networkId": fixture["networkId"], "actors": {kind: {"handle": spec["handle"], "workflows": spec["workflows"], "exists": {name: bool(row) for name, row in existing[kind].items()}} for kind, spec in ACTORS.items()}}, ensure_ascii=False))
        return
    access = {"readableModules": [], "editableModules": [], "operations": [], "allBranches": False, "ownEmployeeOnly": False, "allEmployees": False}
    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    result = {}
    for kind, spec in ACTORS.items():
        path = ROOT / ".runtime" / f"{spec['handle']}-state.json"
        state = read_json(path) if path.exists() else {}
        found = existing[kind]
        if not state and any(found.values()):
            raise RuntimeError(f"{kind}: existing native identity without checkpoint")
        if not state:
            snapshot = ROOT / ".runtime/snapshots" / f"{spec['handle']}-before-{stamp}.json"
            private_json(snapshot, {"networkId": fixture["networkId"], "role": None, "user": None, "client": None})
            state = {"snapshot": str(snapshot.relative_to(ROOT)), "stage": "started"}
            private_json(path, state)
        labels = {"epilaniya-namespace": str(registry["namespaceID"]), "epilaniya-access": json.dumps(access, separators=(",", ":"))}
        role = found["role"]
        if role is None:
            role = api("/system/roles/", "POST", {"handle": spec["handle"], "name": spec["name"], "meta": {"description": "Isolated TEST Tilda integration"}, "labels": labels})
            state["roleID"] = role["roleID"]
            private_json(path, state)
        if str(role.get("roleID")) != str(state.get("roleID")) or role.get("handle") != spec["handle"] or role.get("name") != spec["name"] or role.get("labels") != labels or role.get("deletedAt") or role.get("archivedAt"):
            raise RuntimeError(f"{kind}: unexpected role configuration")
        role_id = str(role["roleID"])
        expected = permissions(role_id, registry, spec["workflows"])
        before = helpers.read_role_grants(role_id)
        if any(item not in expected for item in before):
            raise RuntimeError(f"{kind}: unexpected permission rule")
        grant(role_id, expected)
        if sorted(helpers.read_role_grants(role_id), key=str) != sorted(expected, key=str):
            raise RuntimeError(f"{kind}: permission readback mismatch")
        user = found["user"]
        if user is None:
            user = api("/system/users/", "POST", {"handle": spec["handle"], "email": spec["handle"] + "@epilaniya.local", "name": spec["name"], "kind": "bot", "meta": {}})
            state["userID"] = user["userID"]
            private_json(path, state)
        if str(user.get("userID")) != str(state.get("userID")) or user.get("handle") != spec["handle"] or user.get("kind") != "bot" or user.get("suspendedAt") or user.get("deletedAt"):
            raise RuntimeError(f"{kind}: unexpected user configuration")
        helpers.ensure_membership(role_id, str(user["userID"]))
        helpers.CLIENT_HANDLE = spec["handle"]
        helpers.CLIENT_NAME = spec["name"]
        helpers.CLIENT_DESCRIPTION = "TEST Tilda " + kind
        if found["client"] and str(found["client"]["authClientID"]) != str(state.get("clientID")):
            raise RuntimeError(f"{kind}: unexpected OAuth client")
        client_id, secret = helpers.ensure_client(str(user["userID"]), role_id)
        state["clientID"] = client_id
        private_json(path, state)
        credential = ROOT / ".runtime" / spec["credential"]
        if credential.exists():
            prior = read_json(credential)
            if str(prior.get("clientID")) != client_id or prior.get("clientSecret") != secret:
                raise RuntimeError(f"{kind}: credential checkpoint mismatch")
        else:
            private_json(credential, {"clientID": client_id, "clientSecret": secret, "userID": str(user["userID"]), "roleID": role_id, "testOnly": True})
        helpers.oauth_token(environment, client_id, secret)
        state["stage"] = "complete"
        private_json(path, state)
        result[kind] = {"userID": str(user["userID"]), "roleID": role_id, "clientID": client_id, "workflowCount": len(spec["workflows"])}
    print(json.dumps({"networkId": fixture["networkId"], "actors": result}, ensure_ascii=False))


if __name__ == "__main__":
    main()
