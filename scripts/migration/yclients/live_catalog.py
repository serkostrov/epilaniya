#!/usr/bin/env python3
"""Bounded, restart-safe catalog migration into an inactive isolated CRM network.

Run on the CRM host as the project owner. Source files and state stay in .runtime.
The default inspect command is read-only. Each apply phase backs up before its
first write, submits WF-27 through the public/native action path, and reads back.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import uuid
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from scripts.config.common import api, config, query, read_json
from scripts.migration.yclients.catalog_safe import select_catalog

NETWORK_CODE = "EPILANIYA_MIGRATION_20260925"
SOURCE_TENANT = "epilaniya-catalog-20260925"
TIMEZONE = "Europe/Volgograd"
BRANCH_IDS = {"641454", "705004", "710247", "1039752"}
STATE = ROOT / ".runtime/catalog-migration-20260925/state.json"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def save_state(value):
    STATE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = STATE.with_suffix(".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as stream:
        json.dump(value, stream, ensure_ascii=False, sort_keys=True)
    os.replace(temporary, STATE)


def records(handle):
    module = read_json(ROOT / "config/generated/registry.json")["modules"][handle]
    raw = query(f"SELECT coalesce(json_agg(json_build_object('id',id::text,'values',values,'revision',revision)), '[]'::json) "
                f"FROM {module['table']} WHERE rel_module={int(module['moduleID'])} AND deleted_at IS NULL")
    return json.loads(raw)


def value(record, field):
    return next(iter(record["values"].get(field, [])), None)


def in_network(handle, network_id):
    return [record for record in records(handle) if value(record, "network_id") == network_id]


def one_by_code(handle, code, network_id=None):
    found = [record for record in records(handle) if value(record, "code") == code
             and (network_id is None or value(record, "network_id") == network_id)]
    if len(found) > 1:
        raise RuntimeError(f"{handle}: duplicate code")
    return found[0] if found else None


def migration_network():
    network = one_by_code("networks", NETWORK_CODE)
    if network and (value(network, "active") not in (False, "0") or value(network, "base_currency") != "RUB"
                    or value(network, "timezone") != TIMEZONE
                    or value(network, "name") != "Эпилания — изолированная миграция"):
        raise RuntimeError("Migration network configuration collision")
    return network


def source(root):
    branch_file = root / "branches-reference.json"
    draft_file = root / "yclients-services-draft.json"
    reference, draft = read_json(branch_file), read_json(draft_file)
    if reference.get("readOnlyReference") is not True or draft.get("readOnlyDraft") is not True:
        raise RuntimeError("Source provenance flags missing")
    branches = reference["branches"]
    if len(branches) != 4 or {str(row["yclientsId"]) for row in branches} != BRANCH_IDS:
        raise RuntimeError("Four exact physical YCLIENTS branch IDs are required")
    csv_files = []
    if set(draft["provenance"]) != BRANCH_IDS or draft["summary"]["sourceRows"] != 928:
        raise RuntimeError("Catalog source inventory changed")
    for branch_id, proof in sorted(draft["provenance"].items()):
        file = root / "yclients-services" / Path(proof["file"]).name
        if sha(file.read_bytes()) != proof["sha256"]:
            raise RuntimeError(f"Catalog SHA-256 mismatch for branch {branch_id}")
        csv_files.append(file)
    services, offers = select_catalog(draft)
    if (len(services), len(offers)) != (86, 326):
        raise RuntimeError("Safe catalog selection changed; review before migration")
    return branches, services, offers, [branch_file, *csv_files]


def mapping(network_id, kind):
    result = {}
    for row in in_network("external_ids", network_id):
        if value(row, "source_system") == "yclients" and value(row, "source_tenant") == SOURCE_TENANT and value(row, "entity_kind") == kind:
            key = value(row, "external_id")
            if key in result:
                raise RuntimeError(f"Duplicate external mapping: {kind}")
            result[key] = value(row, "target_record_id")
    return result


def planned_rows(phase, root, network_id):
    branches, services, offers, files = source(root)
    if phase == "branches":
        city = one_by_code("cities", "MIGRATION_VOLGOGRAD", network_id)
        if not city:
            raise RuntimeError("Run bootstrap before branches")
        rows = [{"module": "branches", "externalId": str(item["yclientsId"]),
                 "data": {"code": "YC-" + str(item["yclientsId"]), "name": item["name"],
                          "city_id": city["id"], "address": item["address"],
                          "timezone": TIMEZONE, "opening_hours_json": {}, "active": False}}
                for item in branches]
        return rows, [files[0]]
    if phase == "services":
        return services, files[1:]
    if phase == "offers":
        branch_map, service_map = mapping(network_id, "branches"), mapping(network_id, "services")
        if set(branch_map) != BRANCH_IDS or len(service_map) != 86:
            raise RuntimeError("Branch/service mappings must be verified before offers")
        rows = [{"module": "service_offers",
                 "externalId": f"{offer['sourceBranchId']}:{offer['sourceServiceId']}",
                 "data": {"branch_id": branch_map[offer["sourceBranchId"]],
                          "service_id": service_map[offer["sourceServiceId"]],
                          "price_minor": offer["priceMinor"],
                          "duration_minutes": offer["durationMinutes"],
                          "online_available": False, "active": False}}
                for offer in offers]
        return rows, files[1:]
    raise RuntimeError("Unknown phase")


def backup():
    result = subprocess.run([sys.executable, str(ROOT / "scripts/deploy/backup.py")],
                            cwd=ROOT, capture_output=True, text=True, check=True)
    folder = next((line.removeprefix("Backup directory: ").strip() for line in result.stdout.splitlines()
                   if line.startswith("Backup directory: ")), None)
    if not folder or not Path(folder, "database.dump").is_file() or not Path(folder, "runtime-private.tar.gz").is_file():
        raise RuntimeError("Backup not verified")
    return folder


def native_create(handle, data):
    registry = read_json(ROOT / "config/generated/registry.json")
    module = registry["modules"][handle]
    values = [{"name": key, "value": "1" if item is True else "0" if item is False else
               json.dumps(item, ensure_ascii=False) if isinstance(item, (dict, list)) else str(item), "place": 0}
              for key, item in data.items()]
    path = f"/compose/namespace/{registry['namespaceID']}/module/{module['moduleID']}/record/"
    return api(path, "POST", {"values": values})["recordID"]


def bootstrap(apply):
    network = migration_network()
    if network is None and apply:
        backup()
        native_create("networks", {"code": NETWORK_CODE, "name": "Эпилания — изолированная миграция",
                                   "base_currency": "RUB", "timezone": TIMEZONE, "active": False})
        network = migration_network()
    if network is None:
        return {"networkExists": False, "cityExists": False}
    city = one_by_code("cities", "MIGRATION_VOLGOGRAD", network["id"])
    if city is None and apply:
        backup()
        native_create("cities", {"network_id": network["id"], "code": "MIGRATION_VOLGOGRAD",
                                 "name": "Волгоград", "timezone": TIMEZONE, "active": False})
        city = one_by_code("cities", "MIGRATION_VOLGOGRAD", network["id"])
    if city and (value(city, "active") not in (False, "0") or value(city, "timezone") != TIMEZONE
                 or value(city, "name") != "Волгоград"):
        raise RuntimeError("Migration city configuration collision")
    return {"networkExists": network is not None, "cityExists": city is not None}


def upload(data, filename):
    registry = read_json(ROOT / "config/generated/registry.json")
    boundary = "Epilaniya" + uuid.uuid4().hex
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"fieldName\"\r\n\r\nsource_files\r\n"
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"upload\"; filename=\"{filename}\"\r\n"
            "Content-Type: application/octet-stream\r\n\r\n").encode() + data + f"\r\n--{boundary}--\r\n".encode()
    url = f"http://127.0.0.1:{config()['corteza_port']}/api/compose/namespace/{registry['namespaceID']}/module/{registry['modules']['import_runs']['moduleID']}/record/attachment"
    token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
    request = urllib.request.Request(url, data=body, method="POST", headers={
        "Authorization": "Bearer " + token, "Accept": "application/json",
        "Content-Type": "multipart/form-data; boundary=" + boundary})
    with urllib.request.urlopen(request, timeout=90) as response:
        payload = json.load(response)
    if payload.get("error") or not payload.get("response", {}).get("attachmentID"):
        raise RuntimeError("Native attachment upload failed")
    return str(payload["response"]["attachmentID"]), sha(data)


def workflow(request, key):
    token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
    url = f"http://127.0.0.1:{config()['domain_port']}/v1/actions/WF-27"
    data = json.dumps({"operationKey": key, "request": request}, ensure_ascii=False, separators=(",", ":")).encode()
    call = urllib.request.Request(url, data=data, method="POST", headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/json", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(call, timeout=130) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        result = json.load(error)
    if not result.get("ok"):
        code = result.get("error", {}).get("code", "UNKNOWN")
        raise RuntimeError(f"WF-27 rejected: {code}")
    return result["result"]


def verify_phase_rows(phase, network_id, planned):
    handle = {"branches": "branches", "services": "services", "offers": "service_offers"}[phase]
    links = mapping(network_id, handle)
    actual = {row["id"]: row for row in in_network(handle, network_id)}
    if len(links) != len(planned) or len(actual) != len(planned):
        raise RuntimeError(f"Independent readback count mismatch: {handle}")
    for item in planned:
        row = actual.get(links.get(item["externalId"]))
        if row is None:
            raise RuntimeError(f"Independent readback link missing: {handle}")
        for field, expected in item["data"].items():
            found = value(row, field)
            if isinstance(expected, bool):
                matched = found in (expected, "1" if expected else "0", "true" if expected else "false")
            elif isinstance(expected, (dict, list)):
                try:
                    matched = (json.loads(found) if isinstance(found, str) else found) == expected
                except ValueError:
                    matched = False
            else:
                matched = str(found) == str(expected)
            if not matched:
                raise RuntimeError(f"Independent readback field mismatch: {handle}.{field}")


def apply_phase(phase, root):
    network = migration_network()
    if not network:
        raise RuntimeError("Run bootstrap first")
    rows, source_files = planned_rows(phase, root, network["id"])
    fingerprint = sha(canonical(rows).encode())
    state = read_json(STATE) if STATE.exists() else {}
    entry = state.get(phase)
    if entry and entry["fingerprint"] != fingerprint:
        raise RuntimeError("Saved operation context differs; inspect private state before retry")
    if not entry:
        reference = backup()
        files = []
        for path in source_files:
            files.append(upload(path.read_bytes(), path.name))
        files.append(upload(canonical(rows).encode(), f"catalog-{phase}-records.json"))
        request = {"networkId": network["id"], "mode": "preview", "sourceSystem": "yclients",
                   "sourceTenant": SOURCE_TENANT, "sourceFileIds": [item[0] for item in files],
                   "checksums": {item[0]: item[1] for item in files},
                   "mappingVersion": "catalog-safe-20260925-v1", "records": rows}
        entry = {"fingerprint": fingerprint, "backupReference": reference,
                 "previewRequest": request, "previewKey": "catalog:" + phase + ":preview:" + uuid.uuid4().hex,
                 "applyKey": "catalog:" + phase + ":apply:" + uuid.uuid4().hex}
        state[phase] = entry
        save_state(state)
    if "applyRequest" not in entry:
        preview = workflow(entry["previewRequest"], entry["previewKey"])
        if preview["issues"]:
            raise RuntimeError(f"WF-27 preview found {len(preview['issues'])} issues; no apply")
        if preview["counts"].get({"branches":"branches","services":"services","offers":"service_offers"}[phase]) != len(rows):
            raise RuntimeError("WF-27 preview count mismatch")
        entry["applyRequest"] = {**entry["previewRequest"], "mode": "apply",
                                 "previewHash": preview["previewHash"], "confirm": True,
                                 "backupReference": entry["backupReference"]}
        save_state(state)
    handle = {"branches": "branches", "services": "services", "offers": "service_offers"}[phase]
    before = len(in_network(handle, network["id"]))
    result = workflow(entry["applyRequest"], entry["applyKey"])
    if result["inserted"] + result["skipped"] != len(rows):
        raise RuntimeError("WF-27 result count mismatch")
    verify_phase_rows(phase, network["id"], rows)
    after = len(in_network(handle, network["id"]))
    return {"phase": phase, "created": after - before, "alreadyPresent": before,
            "matched": after, "skipped": result["skipped"],
            "rejected": len(result["issues"]), "networkId": network["id"]}


def inspect(root, phase):
    branches, services, offers, _ = source(root)
    network = migration_network()
    result = {"networkExists": network is not None, "sourceBranches": len(branches),
              "sourceServices": 129, "sourceOffers": 470,
              "eligibleServices": len(services), "eligibleOffers": len(offers)}
    if network:
        result.update(networkId=network["id"], existingBranches=len(in_network("branches", network["id"])),
                      existingServices=len(in_network("services", network["id"])),
                      existingOffers=len(in_network("service_offers", network["id"])),
                      externalBranches=len(mapping(network["id"], "branches")),
                      externalServices=len(mapping(network["id"], "services")),
                      externalOffers=len(mapping(network["id"], "service_offers")))
        if phase in ("branches", "services", "offers"):
            rows, _ = planned_rows(phase, root, network["id"])
            result["plannedRows"] = len(rows)
    return result


def verify(root):
    network = migration_network()
    if not network:
        raise RuntimeError("Migration network absent")
    branches, services, offers, _ = source(root)
    network_id = network["id"]
    checks = [("branches", 4), ("services", len(services)), ("service_offers", len(offers))]
    for kind, expected in checks:
        if len(in_network(kind, network_id)) != expected or len(mapping(network_id, kind)) != expected:
            raise RuntimeError(f"Independent count mismatch: {kind}")
    for kind in ("employees", "clients", "visits", "sales", "money_movements", "receivables", "refunds"):
        if in_network(kind, network_id):
            raise RuntimeError(f"Unexpected non-catalog records in migration network: {kind}")
    if len(in_network("external_ids", network_id)) != sum(expected for _, expected in checks):
        raise RuntimeError("Unexpected external mappings in migration network")
    branch_map, service_map, offer_map = (mapping(network_id, kind) for kind, _ in checks)
    actual_branches = {row["id"]: row for row in in_network("branches", network_id)}
    actual_services = {row["id"]: row for row in in_network("services", network_id)}
    actual_offers = {row["id"]: row for row in in_network("service_offers", network_id)}
    for branch in branches:
        actual = actual_branches[branch_map[str(branch["yclientsId"])]]
        city = one_by_code("cities", "MIGRATION_VOLGOGRAD", network_id)
        if (value(actual, "code") != "YC-" + str(branch["yclientsId"]) or
            value(actual, "name") != branch["name"] or value(actual, "address") != branch["address"] or
            value(actual, "city_id") != city["id"] or value(actual, "timezone") != TIMEZONE or
            value(actual, "active") not in (False, "0")):
            raise RuntimeError("Branch readback mismatch")
    for service in services:
        actual = actual_services[service_map[service["externalId"]]]
        if (any(value(actual, field) != str(service["data"][field]) for field in
                ("code", "name", "base_price_minor", "duration_minutes")) or
            value(actual, "active") not in (False, "0")):
            raise RuntimeError("Service readback mismatch")
    by_branch = {}
    for offer in offers:
        key = f"{offer['sourceBranchId']}:{offer['sourceServiceId']}"
        actual = actual_offers[offer_map[key]]
        if (value(actual, "branch_id") != branch_map[offer["sourceBranchId"]] or
            value(actual, "service_id") != service_map[offer["sourceServiceId"]] or
            value(actual, "price_minor") != offer["priceMinor"] or
            value(actual, "duration_minutes") != offer["durationMinutes"] or
            value(actual, "active") not in (False, "0") or
            value(actual, "online_available") not in (False, "0")):
            raise RuntimeError("Offer readback mismatch")
        bucket = by_branch.setdefault(offer["sourceBranchId"], {"offers": 0, "catalogPriceSumMinor": 0})
        bucket["offers"] += 1
        bucket["catalogPriceSumMinor"] += int(offer["priceMinor"])
    return {"networkId": network_id, "branches": 4, "services": len(services),
            "offers": len(offers), "catalogBySourceBranch": by_branch,
            "financialFactsImported": 0}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("inspect", "bootstrap", "branches", "services", "offers", "verify"))
    parser.add_argument("--source-root", type=Path, required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    root = args.source_root.resolve()
    if not root.is_dir() or not root.is_relative_to(ROOT / ".runtime"):
        raise RuntimeError("Source root must be inside this project's private .runtime")
    source(root)
    if args.action == "bootstrap":
        output = bootstrap(args.apply)
    elif args.action == "verify":
        if args.apply:
            raise RuntimeError("verify is read-only")
        output = verify(root)
    elif args.action == "inspect" or not args.apply:
        output = inspect(root, args.action)
    else:
        output = apply_phase(args.action, root)
    print(json.dumps(output, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
