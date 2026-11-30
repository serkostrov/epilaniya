#!/usr/bin/env python3
"""Independently reconcile the four pinned cash XLS files with native CRM facts.

Read-only. The output contains aggregate counts and minor-unit sums, never source
counterparties, comments, phone numbers, or individual financial rows.
"""
from __future__ import annotations

from collections import defaultdict
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts/migration"))

from scripts.config.common import query, read_json
from scripts.migration.yclients.run_yclients_finance import load_bundle, NETWORK, TRANSFER
from scripts.migration.yclients.stage_legacy_xls import money_minor

SOURCE_DIR = ROOT / ".runtime/finance-source-20260928"
MAPPING = ROOT / ".runtime/yclients-finance-wf38/mapping.json"
MAPPING_SHA = "e11ebb16b1c1f140e6288f2cfacf989d50b5b91ce914643b5a2c23441488d33f"


def _value(record: dict, field: str):
    return next(iter(record["values"].get(field, [])), None)


def _digest(keys: list[str]) -> str:
    return hashlib.md5(",".join(sorted(keys)).encode()).hexdigest()


def _sql_json(sql: str):
    return json.loads(query(sql))


def main() -> int:
    bundle = load_bundle({tenant: SOURCE_DIR / f"{tenant}.xls"
                          for tenant in ("1039752", "641454", "705004", "710247")},
                         MAPPING, MAPPING_SHA)
    registry = read_json(ROOT / "config/generated/registry.json")["modules"]
    hashes = ",".join("'" + item + "'" for item in sorted(bundle["sha"].values()))
    movement = registry["money_movements"]
    links = registry["external_ids"]
    account = registry["cash_accounts"]
    expected_branch = defaultdict(lambda: {"rows": 0, "signed": 0, "kinds": defaultdict(int),
                                         "keys": [], "movementKeys": [], "kindKeys": defaultdict(list)})
    expected_account = defaultdict(lambda: {"signed": 0, "opening": None,
                                             "closing": None, "groups": defaultdict(list)})
    incoming_transfer = bundle["transferKeys"][0]
    for packet in bundle["packets"]:
        tenant = packet["tenant"]
        mapped = bundle["mapping"]["tenants"][tenant]
        account_ids = {item["sourceName"]: item["cashAccountId"] for item in mapped["accounts"]}
        for row in packet["rows"]:
            branch = expected_branch[tenant]
            branch["rows"] += 1
            branch["signed"] += row["amountMinor"]
            branch["keys"].append(row["sourceKey"])
            kind = ("transfer" if row["sourceKey"] in bundle["transferKeys"] else
                    "receipt" if row["amountMinor"] > 0 else "expense")
            if row["sourceKey"] != incoming_transfer:
                branch["kinds"][kind] += 1
                branch["movementKeys"].append(row["sourceKey"])
                branch["kindKeys"][kind].append(row["sourceKey"])
            source_account = expected_account[account_ids[row["fields"]["cashbox"]]]
            source_account["signed"] += row["amountMinor"]
            when = row["fields"]["occurred_at_local"]
            opening = money_minor(row["fields"]["cash_balance_rub"]) - row["amountMinor"]
            source_account["groups"][when].append((opening, row["amountMinor"]))
    if sum(value["rows"] for value in expected_branch.values()) != 41022:
        raise ValueError("SOURCE_COVERAGE_INVALID")
    for expected in expected_account.values():
        prior_closing = None
        for when in sorted(expected["groups"]):
            group = expected["groups"][when]
            bases = {base for base, _ in group}
            if len(bases) != 1:
                raise ValueError("SOURCE_BALANCE_GROUP_AMBIGUOUS")
            base = bases.pop()
            if prior_closing is not None and base != prior_closing:
                raise ValueError("SOURCE_BALANCE_DISCONTINUITY")
            if expected["opening"] is None:
                expected["opening"] = base
            prior_closing = base + sum(amount for _, amount in group)
        expected["closing"] = prior_closing

    link_rows = _sql_json(f"""SELECT coalesce(json_agg(x), '[]'::json) FROM (
        SELECT "values"->'source_tenant'->>0 AS tenant, count(*)::int AS count,
          count(DISTINCT "values"->'external_id'->>0)::int AS distinct_keys,
          count(DISTINCT "values"->'target_record_id'->>0)::int AS distinct_movements,
          md5(string_agg("values"->'external_id'->>0, ',' ORDER BY "values"->'external_id'->>0)) AS key_digest
        FROM {links['table']} WHERE rel_module={int(links['moduleID'])} AND deleted_at IS NULL
          AND "values"->'network_id'->>0='{NETWORK}'
          AND "values"->'source_system'->>0='yclients'
          AND "values"->'entity_kind'->>0='money_movements'
        GROUP BY "values"->'source_tenant'->>0) x""")
    money_rows = _sql_json(f"""SELECT coalesce(json_agg(x), '[]'::json) FROM (
        SELECT "values"->'cash_branch_id'->>0 AS branch_id,
          "values"->'source_file_sha256'->>0 AS source_sha,
          "values"->'kind'->>0 AS kind, count(*)::int AS count,
          sum(("values"->'amount_minor'->>0)::numeric)::text AS absolute_minor,
          md5(string_agg("values"->'source_key'->>0, ',' ORDER BY "values"->'source_key'->>0)) AS key_digest
        FROM {movement['table']} WHERE rel_module={int(movement['moduleID'])} AND deleted_at IS NULL
          AND "values"->'network_id'->>0='{NETWORK}'
          AND "values"->'source_file_sha256'->>0 IN ({hashes})
        GROUP BY "values"->'cash_branch_id'->>0, "values"->'source_file_sha256'->>0,
                 "values"->'kind'->>0) x""")
    account_rows = _sql_json(f"""SELECT coalesce(json_agg(json_build_object('id',id::text,'values',"values")), '[]'::json)
        FROM {account['table']} WHERE rel_module={int(account['moduleID'])} AND deleted_at IS NULL
          AND "values"->'network_id'->>0='{NETWORK}'""")
    delta_rows = _sql_json(f"""WITH m AS (
        SELECT "values"->'cash_account_id'->>0 AS source_id,
          "values"->'destination_account_id'->>0 AS destination_id,
          "values"->'kind'->>0 AS kind,
          ("values"->'amount_minor'->>0)::numeric AS amount
        FROM {movement['table']} WHERE rel_module={int(movement['moduleID'])} AND deleted_at IS NULL
          AND "values"->'network_id'->>0='{NETWORK}'
          AND "values"->'source_file_sha256'->>0 IN ({hashes})
      ), deltas AS (
        SELECT source_id AS account_id,
          CASE kind WHEN 'receipt' THEN amount ELSE -amount END AS delta FROM m
        UNION ALL SELECT destination_id AS account_id, amount AS delta FROM m WHERE kind='transfer'
      ) SELECT coalesce(json_agg(x), '[]'::json) FROM (
        SELECT account_id, sum(delta)::text AS signed_minor FROM deltas GROUP BY account_id) x""")
    actual_links = {row["tenant"]: row for row in link_rows}
    actual_accounts = {row["id"]: row for row in account_rows}
    actual_deltas = {row["account_id"]: int(row["signed_minor"]) for row in delta_rows}
    if set(actual_links) != set(expected_branch):
        raise ValueError("LINK_BRANCH_SET_MISMATCH")
    if set(actual_deltas) != set(expected_account):
        raise ValueError("ACCOUNT_DELTA_SET_MISMATCH")
    for tenant, expected in expected_branch.items():
        actual = actual_links[tenant]
        if (actual["count"] != expected["rows"] or actual["distinct_keys"] != expected["rows"]
                or actual["key_digest"] != _digest(expected["keys"])):
            raise ValueError("SOURCE_LINK_MISMATCH")
        mapped = bundle["mapping"]["tenants"][tenant]
        rows = [row for row in money_rows if row["branch_id"] == mapped["branchId"]
                and row["source_sha"] == bundle["sha"][tenant]]
        if len(rows) != len(expected["kinds"]) or sum(row["count"] for row in rows) != len(expected["movementKeys"]):
            raise ValueError("MOVEMENT_COUNT_MISMATCH")
        if {row["kind"]: row["count"] for row in rows} != dict(expected["kinds"]):
            raise ValueError("MOVEMENT_KIND_MISMATCH")
        if any(row["key_digest"] != _digest(expected["kindKeys"][row["kind"]]) for row in rows):
            raise ValueError("MOVEMENT_SOURCE_KEYS_MISMATCH")
        if actual["distinct_movements"] != len(expected["movementKeys"]):
            raise ValueError("MOVEMENT_LINK_COUNT_MISMATCH")
        actual_signed = sum((1 if row["kind"] == "receipt" else -1 if row["kind"] == "expense" else 0)
                            * int(row["absolute_minor"]) for row in rows)
        if actual_signed != expected["signed"]:
            raise ValueError("BRANCH_SIGNED_TOTAL_MISMATCH")
    if sum(row["count"] for row in money_rows) != 41021:
        raise ValueError("MOVEMENT_TOTAL_MISMATCH")
    for account_id, expected in expected_account.items():
        actual = actual_accounts.get(account_id)
        if (actual is None or _value(actual, "active") not in (True, "1", "true", 1)
                or int(_value(actual, "opening_balance_minor")) != expected["opening"]
                or actual_deltas[account_id] != expected["signed"]
                or expected["opening"] + actual_deltas[account_id] != expected["closing"]):
            raise ValueError("ACCOUNT_BALANCE_MISMATCH")
    print(json.dumps({"ok": True, "sourceRows": 41022, "nativeMovements": 41021,
                      "sourceLinks": sum(row["count"] for row in link_rows),
                      "accounts": len(expected_account),
                      "branches": {tenant: {"rows": value["rows"], "signedMinor": value["signed"]}
                                   for tenant, value in sorted(expected_branch.items())}},
                     ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
