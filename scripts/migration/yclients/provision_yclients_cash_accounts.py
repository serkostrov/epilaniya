#!/usr/bin/env python3
"""Provision disabled YCLIENTS cash-account configuration from a pinned plan.

This does not post money, assert opening balances, or activate an account.
Ordinary configuration writes go through the authenticated domain records API.
Unknown POST outcomes are reconciled by exact live readback, never blindly retried.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from scripts.config.common import config, read_json
from scripts.migration.yclients.live_catalog import backup, in_network, records, value
from scripts.migration.yclients.run_yclients_products import save_state, verify_backup

NETWORK = "515236727552475137"
NETWORK_CODE = "EPILANIYA_MIGRATION_20260925"
PLAN_SHA256 = "b6c39f60430231595c4297ae36b93fba01e229a03c25bfd8e2700e9217b6d05b"
SOURCE_SHA256 = "8e61ce2bb1d61dc0481707cec67c6bb08083bbb09b4d47b0af531023b1d3b0e6"
BRANCHES = {"1039752": "8000000000000001344", "641454": "8000000000000001335",
            "705004": "8000000000000001338", "710247": "8000000000000001341"}
STATE = ROOT / ".runtime/yclients-finance-config-20260926/accounts-ledger.json"
FORMAT = "epilaniya.yclients-cash-accounts-provision.v1"


def sha(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


def private(path: Path) -> None:
    if path.is_symlink() or not path.is_file() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("PRIVATE_PLAN_REQUIRED")


def load_plan(path: Path) -> list[dict]:
    private(path)
    body = path.read_bytes()
    if sha(body) != PLAN_SHA256:
        raise ValueError("REVIEWED_ACCOUNT_PLAN_CHANGED")
    plan = json.loads(body)
    if (plan.get("format") != FORMAT or plan.get("networkId") != NETWORK or
            not isinstance(plan.get("items"), list) or len(plan["items"]) != 13):
        raise ValueError("ACCOUNT_PLAN_CONTEXT_INVALID")
    seen_codes, seen_ids = set(), set()
    for item in plan["items"]:
        tenant, source_id = item.get("sourceTenant"), item.get("sourceId")
        data = item.get("values")
        if (tenant not in BRANCHES or item.get("sourceSystem") != "yclients" or
                item.get("sourceSnapshotSha256") != SOURCE_SHA256 or
                not isinstance(source_id, str) or not re.fullmatch(r"[1-9][0-9]*", source_id) or
                not isinstance(data, dict) or
                set(data) != {"code", "name", "branch_id", "kind", "currency", "active"} or
                data["code"] != f"YC-{tenant}-ACCOUNT-{source_id}" or
                data["branch_id"] != BRANCHES[tenant] or
                data["kind"] not in {"cash", "bank", "acquiring"} or
                data["currency"] != "RUB" or data["active"] is not False or
                not isinstance(data["name"], str) or not data["name"].strip() or
                data["code"] in seen_codes or (tenant, source_id) in seen_ids):
            raise ValueError("ACCOUNT_PLAN_ROW_INVALID")
        seen_codes.add(data["code"])
        seen_ids.add((tenant, source_id))
    if list(seen_codes) == [] or [i["values"]["code"] for i in plan["items"]] != sorted(seen_codes):
        raise ValueError("ACCOUNT_PLAN_ORDER_INVALID")
    return plan["items"]


def _boolean(raw: object) -> bool | None:
    if raw in (True, "1", "true", 1):
        return True
    if raw in (False, "0", "false", 0):
        return False
    return None


def exact(record: dict, data: dict) -> bool:
    return (value(record, "network_id") == NETWORK and
            all(str(value(record, field)) == str(data[field]) for field in
                ("code", "name", "branch_id", "kind", "currency")) and
            _boolean(value(record, "active")) is False and
            value(record, "opening_balance_minor") is None and
            value(record, "opening_balance_at") is None)


def inspect(items: list[dict]) -> tuple[dict, dict[str, dict]]:
    networks = [row for row in records("networks") if row["id"] == NETWORK]
    if (len(networks) != 1 or value(networks[0], "code") != NETWORK_CODE or
            _boolean(value(networks[0], "active")) is not True or
            value(networks[0], "base_currency") != "RUB"):
        raise RuntimeError("WORKING_NETWORK_INVALID")
    branches = [row for row in in_network("branches", NETWORK)
                if row["id"] in BRANCHES.values()]
    mappings = in_network("external_ids", NETWORK)
    for tenant, branch_id in BRANCHES.items():
        actual = [row for row in branches if row["id"] == branch_id]
        links = [row for row in mappings if value(row, "source_system") == "yclients" and
                 value(row, "entity_kind") == "branches" and
                 value(row, "external_id") == tenant]
        if (len(actual) != 1 or value(actual[0], "code") != f"YC-{tenant}" or
                _boolean(value(actual[0], "active")) is not True or len(links) != 1 or
                value(links[0], "source_tenant") != "epilaniya-catalog-20260925" or
                value(links[0], "target_module") != "branches" or
                value(links[0], "target_record_id") != branch_id):
            raise RuntimeError("WORKING_BRANCH_MAPPING_INVALID")
    existing = in_network("cash_accounts", NETWORK)
    by_code: dict[str, list[dict]] = {}
    for row in existing:
        by_code.setdefault(str(value(row, "code")), []).append(row)
    planned = {item["values"]["code"] for item in items}
    if set(by_code) - planned or any(len(rows) != 1 for rows in by_code.values()):
        raise RuntimeError("UNEXPECTED_WORKING_ACCOUNT")
    mapped = {}
    for item in items:
        code, data = item["values"]["code"], item["values"]
        if code in by_code:
            row = by_code[code][0]
            if not exact(row, data):
                raise RuntimeError("ACCOUNT_CODE_COLLISION")
            mapped[code] = row
    return {"planned": len(items), "exact": len(mapped), "other": 0}, mapped


def post_exact(data: dict) -> None:
    token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
    request = urllib.request.Request(
        f"http://127.0.0.1:{config()['domain_port']}/v1/records/cash_accounts?networkId={NETWORK}",
        data=json.dumps({"values": data}, ensure_ascii=False,
                        separators=(",", ":")).encode(), method="POST",
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json",
                 "Accept": "application/json"})
    try:
        response = urllib.request.urlopen(request, timeout=60)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        status = response.status
        result = json.load(response)
    if status != 201 or not isinstance(result, dict) or not result.get("recordID"):
        raise RuntimeError("ACCOUNT_CONFIG_WRITE_REJECTED")


def apply(items: list[dict]) -> dict:
    if ROOT.resolve() != Path("/srv/epilaniya"):
        raise RuntimeError("APPLY_REQUIRES_CRM_HOST")
    before, mapped = inspect(items)
    if STATE.exists():
        private(STATE)
        state = json.loads(STATE.read_bytes())
        if (state.get("format") != FORMAT or state.get("planSha256") != PLAN_SHA256 or
                state.get("networkId") != NETWORK or
                not isinstance(state.get("entries"), dict)):
            raise RuntimeError("SAVED_ACCOUNT_CONTEXT_CHANGED")
    else:
        if mapped:
            raise RuntimeError("UNLEDGERED_ACCOUNT_RECORDS_PRESENT")
        state = {"format": FORMAT, "planSha256": PLAN_SHA256,
                 "networkId": NETWORK, "entries": {}}
        save_state(STATE, state)
    if "backup" not in state:
        reference, sums = verify_backup(backup())
        state["backup"] = {"reference": reference, "sha256": sums}
        save_state(STATE, state)
    else:
        verify_backup(state["backup"]["reference"], state["backup"]["sha256"])
    for item in items:
        data = item["values"]
        code = data["code"]
        entry = state["entries"].get(code)
        if entry is None:
            if code in mapped:
                raise RuntimeError("UNLEDGERED_ACCOUNT_RECORD_PRESENT")
            entry = {"request": {"values": data}, "attempts": 0, "verified": False}
            state["entries"][code] = entry
            save_state(STATE, state)
        elif entry.get("request") != {"values": data}:
            raise RuntimeError("SAVED_ACCOUNT_INTENT_CHANGED")
        _, current = inspect(items)
        if code not in current:
            if entry["attempts"]:
                raise RuntimeError("UNCERTAIN_ACCOUNT_WRITE_REVIEW_REQUIRED")
            entry["attempts"] += 1
            save_state(STATE, state)
            try:
                post_exact(data)
            except Exception as exc:
                # A lost reply may still have committed. A new run must first
                # inspect the same code and exact values, never POST again.
                raise RuntimeError("ACCOUNT_WRITE_OUTCOME_UNCERTAIN_RECHECK") from exc
            _, current = inspect(items)
        if code not in current:
            raise RuntimeError("ACCOUNT_READBACK_MISSING")
        entry["verified"] = True
        entry["recordID"] = current[code]["id"]
        save_state(STATE, state)
    final, _ = inspect(items)
    if final["exact"] != len(items):
        raise RuntimeError("ACCOUNT_FINAL_READBACK_INCOMPLETE")
    return {"mode": "apply", "verified": final["exact"], "active": 0,
            "openingBalancesSpecified": 0, "moneyMovementsCreated": 0}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    items = load_plan(args.plan)
    if args.apply:
        result = apply(items)
    else:
        result, _ = inspect(items)
        result = {"mode": "inspect", **result}
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
