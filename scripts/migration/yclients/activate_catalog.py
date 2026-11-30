#!/usr/bin/env python3
"""Activate the verified YCLIENTS catalog as the Epilaniya working network.

Only configuration flags and the network display name change. No client,
appointment, finance, payroll, retail, or provider records are created.
Preview is read-only; --apply backs up first and uses revision-checked domain API
edits. A partial run can be repeated after inspecting the failure.
"""

import argparse
import json
from pathlib import Path
import sys
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from scripts.config.common import config, read_json
from scripts.migration.yclients.live_catalog import (
    BRANCH_IDS, NETWORK_CODE, TIMEZONE, backup, in_network,
    mapping, one_by_code, planned_rows, source, value,
)

NETWORK_ID = "515236727552475137"
SOURCE_ROOT = ROOT / ".runtime/handoff-20260925"
OLD_NAME = "Эпилания — изолированная миграция"
NEW_NAME = "Эпилания"
EXPECTED = {"branches": 4, "services": 86, "service_offers": 326}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def state():
    source(SOURCE_ROOT)  # verifies original source files and SHA-256 checksums
    network = one_by_code("networks", NETWORK_CODE)
    require(network and network["id"] == NETWORK_ID, "Working network identity changed")
    require(value(network, "name") in (OLD_NAME, NEW_NAME), "Network display name collision")
    require(value(network, "base_currency") == "RUB" and value(network, "timezone") == TIMEZONE,
            "Network currency or timezone changed")
    city = one_by_code("cities", "MIGRATION_VOLGOGRAD", NETWORK_ID)
    require(city and value(city, "name") == "Волгоград" and value(city, "timezone") == TIMEZONE,
            "Working city configuration changed")
    selected = {kind: in_network(kind, NETWORK_ID) for kind in EXPECTED}
    for kind, count in EXPECTED.items():
        require(len(selected[kind]) == count and len(mapping(NETWORK_ID, kind)) == count,
                f"{kind}: count or source mappings changed")
        require(all(value(row, "active") in (True, False, "1", "0") for row in selected[kind]),
                f"{kind}: unexpected active value")
    require(set(mapping(NETWORK_ID, "branches")) == BRANCH_IDS,
            "Source branch mapping changed")
    require(len(in_network("external_ids", NETWORK_ID)) == sum(EXPECTED.values()),
            "Unexpected external mapping in working network")
    for kind in ("employees", "clients", "visits", "sales", "money_movements", "refunds"):
        require(not in_network(kind, NETWORK_ID), f"Unexpected business facts in {kind}")
    for row in selected["branches"]:
        require(value(row, "city_id") == city["id"] and value(row, "timezone") == TIMEZONE,
                "Branch city or timezone changed")
    for row in selected["service_offers"]:
        require(value(row, "online_available") in (False, "0"),
                "Online catalog access unexpectedly enabled")
    for phase, kind in (("branches", "branches"), ("services", "services"),
                        ("offers", "service_offers")):
        expected_rows, _ = planned_rows(phase, SOURCE_ROOT, NETWORK_ID)
        linked = mapping(NETWORK_ID, kind)
        actual = {row["id"]: row for row in selected[kind]}
        for item in expected_rows:
            row = actual.get(linked.get(item["externalId"]))
            require(row is not None, f"{kind}: source row lost")
            for field, expected in item["data"].items():
                if field == "active":
                    continue
                found = value(row, field)
                if isinstance(expected, bool):
                    matched = found in (expected, "1" if expected else "0")
                elif isinstance(expected, (dict, list)):
                    try:
                        matched = (json.loads(found) if isinstance(found, str) else found) == expected
                    except ValueError:
                        matched = False
                else:
                    matched = str(found) == str(expected)
                require(matched, f"{kind}.{field}: verified source value changed")
    require(value(network, "active") in (True, False, "1", "0"),
            "Unexpected network active value")
    require(value(city, "active") in (True, False, "1", "0"),
            "Unexpected city active value")
    return network, city, selected


def patch(handle, row, fields):
    token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
    url = (f"http://127.0.0.1:{config()['domain_port']}/v1/records/"
           f"{handle}/{row['id']}?networkId={NETWORK_ID}")
    data = json.dumps({"values": fields, "expectedRevision": row["revision"]},
                      ensure_ascii=False).encode()
    request = urllib.request.Request(url, data=data, method="PATCH", headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/json",
        "Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        body = error.read().decode("utf-8", errors="replace")[:600]
        raise RuntimeError(f"{handle} PATCH failed HTTP {error.code}: {body}") from None
    require(result.get("recordID") == row["id"], f"{handle}: update receipt mismatch")


def summary(network, city, selected):
    return {"networkId": network["id"], "displayName": value(network, "name"),
            "networkActive": value(network, "active"), "cityActive": value(city, "active"),
            "branches": len(selected["branches"]),
            "activeBranches": sum(value(row, "active") in (True, "1") for row in selected["branches"]),
            "services": len(selected["services"]),
            "activeServices": sum(value(row, "active") in (True, "1") for row in selected["services"]),
            "offers": len(selected["service_offers"]),
            "activeOffers": sum(value(row, "active") in (True, "1") for row in selected["service_offers"]),
            "onlineOffers": sum(value(row, "online_available") in (True, "1") for row in selected["service_offers"])}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    network, city, selected = state()
    before = summary(network, city, selected)
    if not args.apply:
        print(json.dumps({"mode": "preview", "before": before,
                          "toActivate": {kind: sum(value(row, "active") in (False, "0") for row in rows)
                                         for kind, rows in selected.items()}}, ensure_ascii=False))
        return
    require(value(network, "active") in (False, "0") or
            (value(network, "active") in (True, "1") and value(network, "name") == NEW_NAME),
            "Active network name is unexpected")
    backup_reference = backup()
    if value(city, "active") in (False, "0"):
        patch("cities", city, {"active": True})
    for kind in ("branches", "services", "service_offers"):
        for row in sorted(selected[kind], key=lambda item: int(item["id"])):
            if value(row, "active") in (False, "0"):
                patch(kind, row, {"active": True})
    # Make the network visible only after every catalog row has been updated.
    network, city, selected = state()
    interim = summary(network, city, selected)
    require(interim["cityActive"] in (True, "1") and interim["activeBranches"] == 4
            and interim["activeServices"] == 86 and interim["activeOffers"] == 326
            and interim["onlineOffers"] == 0, "Catalog activation readback incomplete")
    if value(network, "name") != NEW_NAME or value(network, "active") in (False, "0"):
        patch("networks", network, {"name": NEW_NAME, "active": True})
    network, city, selected = state()
    after = summary(network, city, selected)
    require(after["networkActive"] in (True, "1") and after["displayName"] == NEW_NAME,
            "Network cutover readback incomplete")
    print(json.dumps({"mode": "applied", "before": before, "after": after,
                      "backupReference": backup_reference}, ensure_ascii=False))


if __name__ == "__main__":
    main()
