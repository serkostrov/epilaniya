#!/usr/bin/env python3
"""Import only unambiguous remainder of the verified YCLIENTS service exports.

The four original CSV files stay private. Each phase uses WF-27 with its own
backup, exact attached packet, preview, idempotency keys, and SQL readback.
Offers are active for manual CRM booking and remain unavailable online.
"""

import argparse
from collections import defaultdict
import hashlib
import json
import os
from pathlib import Path

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.live_catalog import (
    ROOT, NETWORK_CODE, SOURCE_TENANT,
    backup, canonical, in_network, one_by_code, source, upload, value,
    workflow,
)
from scripts.config.common import query, read_json

SOURCE_ROOT = ROOT / ".runtime/handoff-20260925"
STATE = ROOT / ".runtime/catalog-remainder-20260929/state.json"
NETWORK_ID = "515236727552475137"
MAPPING_VERSION = "catalog-remainder-20260929-v1"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def source_mapping(kind):
    """Read only this catalog's mappings; the working network has many other IDs."""
    registry = read_json(ROOT / "config/generated/registry.json")
    entry = registry["modules"]["external_ids"]
    module_id, table = entry["moduleID"], entry["table"]
    require(str(module_id).isdigit() and kind in ("branches", "services", "service_offers"),
            "Unexpected mapping query")
    require(table.replace("_", "").isalnum(), "Unexpected mapping table")
    sql = ("SELECT coalesce(json_object_agg(\"values\"->'external_id'->>0, "
           "\"values\"->'target_record_id'->>0), '{}'::json) "
           "FROM " + table + " WHERE rel_module=" + str(module_id) +
           " AND deleted_at IS NULL AND \"values\"->'network_id'->>0='" + NETWORK_ID +
           "' AND \"values\"->'source_system'->>0='yclients'"
           " AND \"values\"->'source_tenant'->>0='" + SOURCE_TENANT +
           "' AND \"values\"->'entity_kind'->>0='" + kind + "'")
    return json.loads(query(sql))


def save_state(data):
    STATE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = STATE.with_suffix(".tmp")
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as stream:
        json.dump(data, stream, ensure_ascii=False, sort_keys=True)
    os.replace(temporary, STATE)


def checked_source():
    _, old_services, old_offers, files = source(SOURCE_ROOT)
    draft = json.loads((SOURCE_ROOT / "yclients-services-draft.json").read_text())
    require(draft["summary"] == {
        "sourceRows": 928, "uniqueServices": 129, "branchOffers": 470,
        "reviewCounts": {"duration_review": 46, "price_review": 8,
                         "staff_mapping_required": 17},
    }, "Source inventory changed")
    old_ids = {row["externalId"] for row in old_services}
    old_offer_keys = {f"{row['sourceBranchId']}:{row['sourceServiceId']}" for row in old_offers}
    grouped = defaultdict(list)
    for offer in draft["offers"]:
        grouped[str(offer["sourceServiceId"])].append(offer)
    services, offers = [], []
    for service in draft["services"]:
        service_id = str(service["sourceServiceId"])
        if service_id in old_ids:
            continue
        require(not service["review"] and len(service["nameCandidates"]) == 1
                and len(service["categoryCandidates"]) <= 1,
                f"Ambiguous service name/category: {service_id}")
        clean = []
        for offer in grouped[service_id]:
            prices, durations = offer["priceCandidatesMinor"], offer["durationCandidatesMinutes"]
            if (offer["review"] or len(prices) != 1 or len(durations) != 1
                    or prices[0]["from"] is None or prices[0]["from"] != prices[0]["to"]
                    or prices[0]["from"] < 0 or durations[0] <= 0):
                continue
            clean.append(offer)
        if not clean:
            continue
        variants = {(row["priceCandidatesMinor"][0]["from"],
                     row["durationCandidatesMinutes"][0]) for row in clean}
        require(len(variants) == 1, f"Conflicting clean branch values: {service_id}")
        price, duration = next(iter(variants))
        services.append({"module": "services", "externalId": service_id, "data": {
            "code": f"YC-{service_id}", "name": service["nameCandidates"][0],
            "category": service["categoryCandidates"][0] if service["categoryCandidates"] else "",
            "base_price_minor": str(price), "duration_minutes": str(duration),
            "requires_resource": False, "is_promotion": False,
            "for_new_clients": False, "active": True,
        }})
        for offer in clean:
            key = f"{offer['sourceBranchId']}:{service_id}"
            require(key not in old_offer_keys, f"Already imported offer: {key}")
            offers.append(offer)
    require(len(services) == 35 and len(offers) == 75,
            "Remainder selection changed; inspect source before import")
    return services, offers, files[1:]


def working_network():
    network = one_by_code("networks", NETWORK_CODE)
    require(network and network["id"] == NETWORK_ID and value(network, "name") == "Эпилания"
            and value(network, "active") in (True, "1"), "Working network changed")
    require(set(source_mapping("branches")) == {"641454", "705004", "710247", "1039752"},
            "Branch source mappings changed")


def rows_for_phase(phase, services, offers):
    if phase == "services":
        return services
    branch_map = source_mapping("branches")
    service_map = source_mapping("services")
    require(all(row["externalId"] in service_map for row in services),
            "Import and verify services before offers")
    return [{"module": "service_offers",
             "externalId": f"{offer['sourceBranchId']}:{offer['sourceServiceId']}",
             "data": {"branch_id": branch_map[str(offer["sourceBranchId"])],
                      "service_id": service_map[str(offer["sourceServiceId"])],
                      "price_minor": str(offer["priceCandidatesMinor"][0]["from"]),
                      "duration_minutes": str(offer["durationCandidatesMinutes"][0]),
                      "online_available": False, "active": True}}
            for offer in offers]


def verify_rows(phase, rows):
    handle = "services" if phase == "services" else "service_offers"
    linked = source_mapping(handle)
    actual = {row["id"]: row for row in in_network(handle, NETWORK_ID)}
    for item in rows:
        record = actual.get(linked.get(item["externalId"]))
        require(record, f"Missing imported {handle}: {item['externalId']}")
        for field, expected in item["data"].items():
            found = value(record, field)
            if isinstance(expected, bool):
                equal = found in (expected, "1" if expected else "0", "true" if expected else "false")
            else:
                equal = str(found) == str(expected)
            require(equal, f"Imported {handle}.{field} differs: {item['externalId']}")


def apply(phase, rows, csv_files):
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    fingerprint = sha(canonical(rows).encode())
    entry = state.get(phase)
    if entry:
        require(entry["fingerprint"] == fingerprint, "Saved phase differs from current source")
    else:
        backup_reference = backup()
        files = [upload(file.read_bytes(), file.name) for file in csv_files]
        files.append(upload(canonical(rows).encode(), f"catalog-remainder-{phase}.json"))
        request = {"networkId": NETWORK_ID, "mode": "preview", "sourceSystem": "yclients",
                   "sourceTenant": SOURCE_TENANT, "sourceFileIds": [file[0] for file in files],
                   "checksums": {file[0]: file[1] for file in files},
                   "mappingVersion": MAPPING_VERSION, "records": rows}
        entry = {"fingerprint": fingerprint, "backupReference": backup_reference,
                 "previewRequest": request, "previewKey": f"catalog-remainder:{phase}:preview:{fingerprint[:16]}",
                 "applyKey": f"catalog-remainder:{phase}:apply:{fingerprint[:16]}"}
        state[phase] = entry
        save_state(state)
    if "applyRequest" not in entry:
        preview = workflow(entry["previewRequest"], entry["previewKey"])
        require(not preview["issues"] and preview["counts"].get(rows[0]["module"]) == len(rows),
                f"WF-27 preview rejected {phase}: {preview['issues']}")
        entry["applyRequest"] = {**entry["previewRequest"], "mode": "apply",
                                 "previewHash": preview["previewHash"], "confirm": True,
                                 "backupReference": entry["backupReference"]}
        save_state(state)
    result = workflow(entry["applyRequest"], entry["applyKey"])
    require(result["inserted"] + result["skipped"] == len(rows) and not result["issues"],
            f"WF-27 apply count mismatch: {phase}")
    verify_rows(phase, rows)
    print(json.dumps({"phase": phase, "inserted": result["inserted"],
                      "skipped": result["skipped"], "verified": len(rows),
                      "backupReference": entry["backupReference"]}, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("services", "offers"))
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    working_network()
    services, offers, csv_files = checked_source()
    rows = rows_for_phase(args.phase, services, offers)
    if args.apply:
        apply(args.phase, rows, csv_files)
    else:
        linked = source_mapping(rows[0]["module"])
        print(json.dumps({"phase": args.phase, "planned": len(rows),
                          "sourceSha256": sha((SOURCE_ROOT / "yclients-services-draft.json").read_bytes()),
                          "existingMappings": sum(row["externalId"] in linked for row in rows)},
                         ensure_ascii=False))


if __name__ == "__main__":
    main()
