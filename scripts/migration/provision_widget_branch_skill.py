#!/usr/bin/env python3
"""Add the branch reference to the existing native employee_services module."""

import argparse
import json
import os
from pathlib import Path
import sys

PROJECT_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(PROJECT_ROOT / "scripts/config"))
from common import ROOT, REGISTRY, BLUEPRINT, api, read_json, write_json
from generate import native_field


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    registry = read_json(REGISTRY)
    definition = next(
        m for m in read_json(BLUEPRINT)["module_definitions"]
        if m["handle"] == "employee_services"
    )
    wanted = {f["name"]: f for f in definition["fields"]}
    if list(wanted) != ["network_id", "employee_id", "branch_id", "service_id", "active"]:
        raise RuntimeError("Unexpected employee_services design")
    entry = registry["modules"]["employee_services"]
    ns, module_id = registry["namespaceID"], entry["moduleID"]
    route = f"/compose/namespace/{ns}/module/{module_id}"
    current = api(route)
    existing = {f["name"]: f for f in current["fields"]}
    if set(existing) - set(wanted) or set(wanted) - set(existing) - {"branch_id"}:
        raise RuntimeError("Native field set differs from the reviewed design")
    report = {
        "moduleID": module_id,
        "existingFields": len(existing),
        "branchFieldPresent": "branch_id" in existing,
        "plannedFieldCount": len(wanted),
        "apply": args.apply,
    }
    if not args.apply:
        print(json.dumps(report))
        return
    snapshot = ROOT / ".runtime/snapshots/widget-employee-services-native-before.json"
    if not snapshot.exists():
        snapshot.parent.mkdir(parents=True, exist_ok=True)
        descriptor = os.open(snapshot, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(descriptor, "w") as file:
            json.dump(current, file, ensure_ascii=False, indent=2)
            file.write("\n")
    if "branch_id" not in existing:
        payload = {
            "handle": definition["handle"],
            "name": definition["label"],
            "meta": current.get("meta", {}),
            "config": current.get("config", {}),
            "fields": [],
        }
        if current.get("updatedAt"):
            payload["updatedAt"] = current["updatedAt"]
        for field in definition["fields"]:
            rendered = native_field(field, registry)
            if field["name"] in existing:
                rendered["fieldID"] = existing[field["name"]]["fieldID"]
            payload["fields"].append(rendered)
        saved = api(route, "POST", payload)
        if saved.get("issues"):
            raise RuntimeError("Native module reported issues")
        existing = {f["name"]: f for f in saved["fields"]}
    if set(existing) != set(wanted):
        raise RuntimeError("Native field readback differs")
    for field in entry["fields"]:
        field["fieldID"] = existing[field["name"]]["fieldID"]
    write_json(REGISTRY, registry)
    print(json.dumps({**report, "branchFieldID": existing["branch_id"]["fieldID"]}))


if __name__ == "__main__":
    main()
