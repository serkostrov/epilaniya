#!/usr/bin/env python3
"""Add only the legacy_visits technical module to an existing Corteza runtime.

This intentionally does not re-apply the other 85 modules or their pages. The
default inspect mode is read-only. Apply creates a verified backup first and
preserves the live role labels while adding read access only where visits were
already readable. No historical source rows are imported by this script.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts" / "config"))
from common import api, grant, query, read_json, rule, write_json  # noqa: E402
from generate import native_field  # noqa: E402
from apply import ensure_layout, upsert  # noqa: E402
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.live_catalog import backup  # noqa: E402


HANDLE = "legacy_visits"
TABLE = "epilaniya_legacy_visits"
REGISTRY = ROOT / "config/generated/registry.json"
BLUEPRINT = ROOT / "config/design/04-configuration-blueprint.json"


def desired() -> dict:
    blueprint = read_json(BLUEPRINT)
    return next(module for module in blueprint["module_definitions"]
                if module["handle"] == HANDLE)


def registry_entry(module: dict) -> dict:
    return {"moduleID": None, "table": TABLE, "writeMode": "technical",
            "fields": module["fields"], "uniqueKeys": module["unique_keys"],
            "versioned": False, "checks": module["checks"]}


def inspect() -> dict:
    registry = read_json(REGISTRY)
    module = desired()
    ns = registry["namespaceID"]
    native = {row["handle"]: row for row in api(
        f"/compose/namespace/{ns}/module/?limit=200")["set"]}.get(HANDLE)
    entry = registry["modules"].get(HANDLE)
    return {"nativeExists": bool(native), "nativeModuleId": native.get("moduleID") if native else None,
            "registryExists": bool(entry), "registryModuleId": entry.get("moduleID") if entry else None,
            "desiredFields": len(module["fields"]), "existingFields":
            len(api(f"/compose/namespace/{ns}/module/{native['moduleID']}")["fields"])
            if native else 0}


def create_table() -> None:
    query("\n".join([
        "BEGIN;",
        f"CREATE TABLE IF NOT EXISTS {TABLE} (LIKE compose_record INCLUDING ALL);",
        f"CREATE UNIQUE INDEX IF NOT EXISTS epilaniya_legacy_visits_source_key_unique ON {TABLE} ((values #>> '{{network_id,0}}'), (values #>> '{{source_key,0}}')) WHERE deleted_at IS NULL;",
        f"CREATE UNIQUE INDEX IF NOT EXISTS epilaniya_legacy_visits_candidate_key_unique ON {TABLE} ((values #>> '{{network_id,0}}'), (values #>> '{{branch_id,0}}'), (values #>> '{{logical_candidate_key,0}}')) WHERE deleted_at IS NULL;",
        "COMMIT;",
    ]))


def install_module(registry: dict, module: dict) -> dict:
    ns = registry["namespaceID"]
    path = f"/compose/namespace/{ns}/module/"
    found = {row["handle"]: row for row in api(path + "?limit=200")["set"]}
    existing = found.get(HANDLE)
    if not existing:
        existing = api(path, "POST", {"handle": HANDLE, "name": module["label"],
                                      "meta": {}, "config": {"dal": {"ident": TABLE}},
                                      "fields": []})
    entry = registry["modules"].get(HANDLE, registry_entry(module))
    if entry["table"] != TABLE:
        raise RuntimeError("Legacy table mapping mismatch")
    entry["moduleID"] = existing["moduleID"]
    registry["modules"][HANDLE] = entry
    actual = api(path + existing["moduleID"])
    old_fields = {field["name"]: field for field in actual["fields"]}
    payload = {"handle": HANDLE, "name": module["label"], "meta": {},
               "config": {"dal": {"ident": TABLE}, "recordRevisions": {"enabled": False}},
               "fields": []}
    for field in module["fields"]:
        native = native_field(field, registry)
        if field["name"] in old_fields:
            native["fieldID"] = old_fields[field["name"]]["fieldID"]
        payload["fields"].append(native)
    saved = upsert(path, actual, payload, "moduleID")
    if saved.get("issues") or len(saved["fields"]) != len(module["fields"]):
        raise RuntimeError("Legacy module has native issues or missing fields")
    ids = {field["name"]: field["fieldID"] for field in saved["fields"]}
    entry["fields"] = [{**field, "fieldID": ids[field["name"]]} for field in module["fields"]]
    entry["uniqueKeys"] = module["unique_keys"]
    write_json(REGISTRY, registry)
    return saved


def install_pages(registry: dict, module: dict) -> None:
    ns = registry["namespaceID"]
    path = f"/compose/namespace/{ns}/page/"
    pages = api(path + "?limit=300")["set"]
    found = {row["handle"]: row for row in pages}
    parent = next((row for row in pages if row["title"] == "Визиты" and
                   row.get("selfID") in (None, "0")), None)
    if parent is None:
        raise RuntimeError("Native visits group page is missing")
    mid = registry["modules"][HANDLE]["moduleID"]
    list_page = upsert(path, found.get("list-" + HANDLE), {
        "handle": "list-" + HANDLE, "title": module["label"], "visible": True,
        "weight": 999, "selfID": parent["pageID"], "moduleID": "0",
        "blocks": [{"blockID": "1", "kind": "RecordList", "title": "",
                    "options": {"moduleID": mid, "fields": [{"name": name} for name in
                               ("visit_date_local", "starts_at_local", "client_name",
                                "employee_name", "status", "review_state")],
                                "perPage": 25, "presort": "createdAt DESC",
                                "hideRecordEditButton": True, "hideRecordCloneButton": True,
                                "hideRecordDeleteButton": True, "hideAddButton": True,
                                "allowExport": False, "selectable": False},
                    "xywh": [0, 0, 48, 20]}], "config": {}, "meta": {}}, "pageID")
    ensure_layout(ns, list_page, False)
    fields = module["fields"]
    blocks = [{"blockID": str(index + 1), "kind": "Record", "title": "",
               "options": {"fields": [{"name": field["name"]} for field in chunk],
                           "horizontalFieldLayout": False},
               "xywh": [(index % 2) * 24, (index // 2) * 30, 24, 30]}
              for index, chunk in enumerate(fields[i:i + 10] for i in range(0, len(fields), 10))]
    detail = upsert(path, found.get("record-" + HANDLE), {
        "handle": "record-" + HANDLE, "title": module["label"], "visible": False,
        "selfID": list_page["pageID"], "moduleID": mid,
        "blocks": blocks, "config": {}, "meta": {}}, "pageID")
    ensure_layout(ns, detail, False)
    registry.setdefault("pages", {})["list-" + HANDLE] = list_page["pageID"]
    registry["pages"]["record-" + HANDLE] = detail["pageID"]
    write_json(REGISTRY, registry)


def install_access(registry: dict, module: dict) -> None:
    ns = registry["namespaceID"]
    mid = registry["modules"][HANDLE]["moduleID"]
    for handle, role_id in registry["roles"].items():
        role = api("/system/roles/" + str(role_id))
        labels = dict(role.get("labels") or {})
        if labels.get("epilaniya-namespace") == str(ns) and labels.get("epilaniya-access"):
            access = json.loads(labels["epilaniya-access"])
            readable = access.get("readableModules", [])
            if "visits" in readable and HANDLE not in readable:
                readable.insert(readable.index("visits") + 1, HANDLE)
                access["readableModules"] = readable
                labels["epilaniya-access"] = json.dumps(access, ensure_ascii=False,
                                                        separators=(",", ":"), sort_keys=True)
                payload = {"handle": role["handle"], "name": role["name"],
                           "meta": role.get("meta") or {}, "labels": labels,
                           "updatedAt": role["updatedAt"]}
                api("/system/roles/" + str(role_id), "PUT", payload)
        rid = str(role_id)
        module_res = f"corteza::compose:module/{ns}/{mid}"
        record_res = f"corteza::compose:record/{ns}/{mid}/*"
        rules = [rule(rid, module_res, op) for op in ("read", "records.search")]
        rules += [rule(rid, module_res, "record.create", "deny")]
        rules += [rule(rid, record_res, op, "deny") for op in ("update", "delete")]
        rules += [rule(rid, f"corteza::compose:module-field/{ns}/{mid}/{field['fieldID']}",
                       "record.value.update", "deny") for field in registry["modules"][HANDLE]["fields"]]
        grant(rid, rules)


def apply() -> dict:
    inspect()
    module = desired()
    reference = backup()
    create_table()
    registry = read_json(REGISTRY)
    install_module(registry, module)
    install_pages(registry, module)
    install_access(registry, module)
    return {"backupReference": reference, "moduleId": registry["modules"][HANDLE]["moduleID"],
            "fields": len(module["fields"]), "pageCount": 2}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("inspect", "apply"))
    args = parser.parse_args()
    print(json.dumps(inspect() if args.mode == "inspect" else apply(), ensure_ascii=False))


if __name__ == "__main__":
    main()
