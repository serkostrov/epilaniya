#!/usr/bin/env python3
"""Read-only API proof for the activated Epilaniya catalog and TEST isolation."""

import json
from pathlib import Path
import sys
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.config.common import config, read_json
from scripts.migration.yclients.live_catalog import in_network, value

NETWORK_ID = "515236727552475137"
EXPECTED = {"branches": 4, "services": 86, "service_offers": 326}
BASE = f"http://127.0.0.1:{config()['domain_port']}"


def get(path, token=None):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    request = urllib.request.Request(BASE + path, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def main():
    admin = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
    guest_status, _ = get(f"/v1/schema?networkId={NETWORK_ID}")
    require(guest_status == 401, "Anonymous schema access was not rejected")
    status, identity = get("/v1/me", admin)
    require(status == 200 and NETWORK_ID in identity["networks"], "Admin cannot select Epilaniya")
    options = [row for row in identity["networkOptions"] if row["recordID"] == NETWORK_ID]
    require(len(options) == 1 and options[0]["name"] == "Эпилания", "Network selector name differs")
    status, network = get(f"/v1/records/networks/{NETWORK_ID}?networkId={NETWORK_ID}", admin)
    require(status == 200 and network["active"] is True and network["name"] == "Эпилания",
            "Working network not active")
    result = {"networkId": NETWORK_ID, "name": network["name"],
              "anonymousSchemaStatus": guest_status, "moduleCounts": {}}
    for handle, expected in EXPECTED.items():
        status, page = get(f"/v1/records/{handle}?networkId={NETWORK_ID}&limit=500", admin)
        require(status == 200 and page["total"] == expected and len(page["records"]) == expected,
                f"{handle}: API count mismatch")
        require(all(row["active"] is True for row in page["records"]),
                f"{handle}: inactive row in working catalog")
        if handle == "service_offers":
            require(all(row["online_available"] is False for row in page["records"]),
                    "Online catalog access unexpectedly enabled")
        result["moduleCounts"][handle] = expected
    for handle in ("clients", "employees", "visits", "sales", "money_movements",
                   "payroll_runs", "retail_items"):
        require(not in_network(handle, NETWORK_ID), f"{handle}: unexpected imported records")
    connections = in_network("integration_connections", NETWORK_ID)
    require(all(value(row, "enabled") in (False, "0") for row in connections),
            "External integration became enabled")
    result["businessFactsImported"] = 0
    result["enabledIntegrations"] = 0
    status, _ = get(f"/v1/schema?networkId={NETWORK_ID}", admin)
    require(status == 200, "Working network schema unavailable")
    operator_path = ROOT / ".runtime/frontend-operator-token.json"
    if operator_path.is_file():
        operator = read_json(operator_path)["access_token"]
        status, operator_identity = get("/v1/me", operator)
        require(status == 200 and NETWORK_ID not in operator_identity["networks"],
                "TEST operator can select working network")
        status, _ = get(f"/v1/records/branches?networkId={NETWORK_ID}", operator)
        require(status == 403, "TEST operator can read working branches")
        result["testOperatorForeignNetworkStatus"] = status
    else:
        result["testOperatorForeignNetworkStatus"] = "not_checked_token_absent"
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
