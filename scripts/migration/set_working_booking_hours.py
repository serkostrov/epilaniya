#!/usr/bin/env python3
"""Set the four verified working YCLIENTS branches to the agreed online window.

Preview is read-only. Apply requires the original empty-hours revision, makes a
restorable backup, and uses the authenticated revision-checked domain API. It
does not publish booking policies, enable offers, or create employee shifts.
"""

import argparse
import json
from pathlib import Path
import sys
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.config.common import config, read_json
from scripts.migration.yclients.live_catalog import BRANCH_IDS, backup, in_network, mapping, value

NETWORK = "515236727552475137"
HOURS = {"weekdays": [1, 2, 3, 4, 5, 6, 7], "from": "11:00", "to": "20:00"}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def opening_hours(row):
    raw = value(row, "opening_hours_json")
    return json.loads(raw) if isinstance(raw, str) else raw


def state():
    links = mapping(NETWORK, "branches")
    require(set(links) == BRANCH_IDS and len(set(links.values())) == 4,
            "Expected four distinct source-mapped YCLIENTS branches")
    branches = {row["id"]: row for row in in_network("branches", NETWORK)}
    require(set(branches) == set(links.values()), "Working branch cohort changed")
    selected = []
    for source_id in sorted(BRANCH_IDS):
        row = branches[links[source_id]]
        require(value(row, "code") == "YC-" + source_id and
                value(row, "timezone") == "Europe/Volgograd" and
                value(row, "active") in (True, "1"),
                "Source branch identity, timezone, or active state changed")
        hours, revision = opening_hours(row), row["revision"]
        require((hours == {} and revision == 2) or
                (hours == HOURS and revision == 3),
                "Unexpected branch hours or revision; inspect before applying")
        selected.append((source_id, row))
    return selected


def domain_request(branch_id, method, body=None):
    token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
    url = (f"http://127.0.0.1:{config()['domain_port']}/v1/records/"
           f"branches/{branch_id}?networkId={NETWORK}")
    request = urllib.request.Request(
        url, data=None if body is None else json.dumps(body).encode(),
        method=method, headers={"Authorization": "Bearer " + token,
                                "Content-Type": "application/json",
                                "Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=40) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        text = error.read().decode("utf-8", errors="replace")[:500]
        raise RuntimeError(f"Branch {branch_id} {method} failed HTTP {error.code}: {text}") from None
    require(result.get("recordID") == branch_id and
            result.get("network_id") == NETWORK,
            "Authenticated domain response has wrong branch identity")
    return result


def verify(source_id, before, expected_revision):
    branch_id = before["id"]
    after = domain_request(branch_id, "GET")
    require(after.get("revision") == expected_revision and
            after.get("opening_hours_json") == HOURS and
            after.get("code") == "YC-" + source_id,
            "Domain readback did not confirm branch hours and revision")
    current = {row["id"]: row for row in in_network("branches", NETWORK)}[branch_id]
    require(current["revision"] == expected_revision and opening_hours(current) == HOURS,
            "Independent database readback did not confirm branch hours")
    previous_values = {key: val for key, val in before["values"].items()
                       if key != "opening_hours_json"}
    current_values = {key: val for key, val in current["values"].items()
                      if key != "opening_hours_json"}
    require(current_values == previous_values,
            "An unrelated branch field changed during the hours update")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    selected = state()
    pending = [(source_id, row) for source_id, row in selected
               if opening_hours(row) == {}]
    if not args.apply:
        print(json.dumps({"mode": "preview", "networkId": NETWORK,
                          "sourceBranchIds": [source_id for source_id, _ in selected],
                          "targetHours": HOURS, "pending": len(pending),
                          "alreadySet": len(selected) - len(pending)}, ensure_ascii=False))
        return
    backup_reference = backup() if pending else None
    for source_id, row in selected:
        if opening_hours(row) == {}:
            result = domain_request(row["id"], "PATCH", {
                "values": {"opening_hours_json": HOURS},
                "expectedRevision": row["revision"]})
            require(result.get("revision") == 3 and
                    result.get("opening_hours_json") == HOURS,
                    "PATCH receipt did not confirm branch hours")
        verify(source_id, row, 3)
    require(len(state()) == 4, "Final cohort readback failed")
    print(json.dumps({"mode": "applied", "networkId": NETWORK,
                      "branchesVerified": 4, "updated": len(pending),
                      "backupReference": backup_reference,
                      "targetHours": HOURS}, ensure_ascii=False))


if __name__ == "__main__":
    main()
