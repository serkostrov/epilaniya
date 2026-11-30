#!/usr/bin/env python3
"""Link verified remainder services to already mapped, bookable CRM masters."""

import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import urllib.error
import urllib.request

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.import_catalog_remainder import NETWORK_ID, ROOT, checked_source, source_mapping
from scripts.migration.yclients.live_catalog import backup, in_network, value
from scripts.config.common import config, read_json

STAFF_FILE = ROOT / ".runtime/widget-booking-20260928/staff-crosswalk.json"
STAFF_SHA = "b1bbb56b7415922f1fb33645b068632ba31e1dadd8ea1881d69cd91f9b7c4514"
STATE = ROOT / ".runtime/catalog-remainder-20260929/skills-state.json"
TODAY = "2026-09-29"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def key(row):
    return (str(value(row, "employee_id")), str(value(row, "branch_id")),
            str(value(row, "service_id")))


def planned():
    _, offers, _ = checked_source()
    source_bytes = STAFF_FILE.read_bytes()
    require(hashlib.sha256(source_bytes).hexdigest() == STAFF_SHA, "Staff crosswalk changed")
    staff = json.loads(source_bytes)
    require(staff["format"] == "epilaniya.widget.staff-crosswalk.v1" and staff["readOnly"] is True,
            "Unexpected staff crosswalk")
    by_source = {(row["sourceBranchId"], row["sourceStaffId"]): row for row in staff["rows"]}
    require(len(by_source) == len(staff["rows"]), "Duplicate staff crosswalk")
    branches = source_mapping("branches")
    services = source_mapping("services")
    employees = {row["id"]: row for row in in_network("employees", NETWORK_ID)}
    assignments = in_network("employee_branches", NETWORK_ID)
    current = in_network("employee_services", NETWORK_ID)
    existing = {}
    for row in current:
        record_key = key(row)
        require(record_key not in existing, "Duplicate existing employee skill")
        existing[record_key] = row
    wanted = set()
    unresolved = Counter()
    by_branch = Counter()
    for offer in offers:
        branch_id = branches[offer["sourceBranchId"]]
        service_id = services[offer["sourceServiceId"]]
        for source_staff_id in offer["sourceStaffIds"]:
            staff_row = by_source.get((offer["sourceBranchId"], source_staff_id))
            if not staff_row or not staff_row.get("crmEmployeeId"):
                unresolved["unmappedStaff"] += 1
                continue
            employee_id = staff_row["crmEmployeeId"]
            employee = employees.get(employee_id)
            if not employee or value(employee, "status") != "active":
                unresolved["inactiveEmployee"] += 1
                continue
            assignment = [row for row in assignments
                          if value(row, "employee_id") == employee_id
                          and value(row, "branch_id") == branch_id
                          and value(row, "active") in (True, "1")
                          and value(row, "can_receive_visits") in (True, "1")
                          and str(value(row, "valid_from") or "") <= TODAY
                          and (not value(row, "valid_to") or str(value(row, "valid_to")) >= TODAY)]
            if len(assignment) != 1:
                unresolved["branchNotBookable"] += 1
                continue
            wanted.add((employee_id, branch_id, service_id))
    for employee_id, branch_id, service_id in wanted:
        by_branch[branch_id] += 1
    require(len(wanted) == 130, "Staff skill plan changed; review before linking")
    return sorted(wanted), existing, dict(unresolved), dict(by_branch)


def save_state(data):
    STATE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temp = STATE.with_suffix(".tmp")
    with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as stream:
        json.dump(data, stream, ensure_ascii=False, sort_keys=True)
    os.replace(temp, STATE)


def create_skill(employee_id, branch_id, service_id):
    token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
    url = (f"http://127.0.0.1:{config()['domain_port']}/v1/records/employee_services"
           f"?networkId={NETWORK_ID}")
    payload = {"values": {"employee_id": employee_id, "branch_id": branch_id,
                          "service_id": service_id, "active": True}}
    request = urllib.request.Request(url, data=json.dumps(payload).encode(), method="POST",
                                     headers={"Authorization": "Bearer " + token,
                                              "Content-Type": "application/json",
                                              "Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            result = json.load(response)
            require(response.status == 201 and result.get("recordID"),
                    "Skill create response was not confirmed")
    except urllib.error.HTTPError as error:
        try:
            body = json.load(error)
            code = body.get("error", {}).get("code", "UNKNOWN")
        except (ValueError, AttributeError):
            code = "UNREADABLE"
        raise RuntimeError(f"Skill create rejected: HTTP {error.code}, {code}") from None


def verify(wanted):
    rows = in_network("employee_services", NETWORK_ID)
    found = {}
    for row in rows:
        record_key = key(row)
        require(record_key not in found, "Duplicate employee skill after import")
        found[record_key] = row
    require(all(record_key in found and value(found[record_key], "active") in (True, "1")
                for record_key in wanted), "Employee skill readback differs")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    wanted, existing, unresolved, by_branch = planned()
    fingerprint = hashlib.sha256(json.dumps(wanted, separators=(",", ":")).encode()).hexdigest()
    missing = [record_key for record_key in wanted if record_key not in existing]
    inactive = [record_key for record_key in wanted if record_key in existing
                and value(existing[record_key], "active") not in (True, "1")]
    require(not inactive, "Previously linked skill inactive; inspect before modifying")
    if not args.apply:
        print(json.dumps({"wanted": len(wanted), "missing": len(missing),
                          "unresolved": unresolved, "byBranch": by_branch,
                          "fingerprint": fingerprint}, ensure_ascii=False))
        return
    state = json.loads(STATE.read_text()) if STATE.exists() else None
    if state:
        require(state["fingerprint"] == fingerprint, "Saved skill plan changed")
    else:
        state = {"fingerprint": fingerprint, "backupReference": backup()}
        save_state(state)
    for record_key in missing:
        create_skill(*record_key)
    verify(wanted)
    print(json.dumps({"wanted": len(wanted), "created": len(missing),
                      "verified": len(wanted), "unresolved": unresolved,
                      "backupReference": state["backupReference"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
