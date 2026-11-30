#!/usr/bin/env python3
"""Private, restart-safe WF-38 runner for the four reviewed YCLIENTS cash XLS files.

Inspect is local. Preview uploads native owned attachments and executes WF-38
preview for every packet. Apply requires that complete preview checkpoint and
refreshes each packet preview immediately before its immutable apply command.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
from typing import Any
import uuid

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts/migration"))

from scripts.migration.yclients.stage_legacy_xls import _load_sheet, parse_finance
from scripts.migration.yclients.verify_finance_source import SOURCE_ALLOWED
from scripts.migration.yclients.run_yclients_products import LiveAdapter as BaseAdapter
from scripts.migration.yclients.run_yclients_products import save_state, verify_backup

NETWORK = "515236727552475137"
BRANCHES = {"1039752": "8000000000000001344", "641454": "8000000000000001335",
            "705004": "8000000000000001338", "710247": "8000000000000001341"}
STATE_FORMAT = "epilaniya.yclients-finance-wf38-runner.v1"
MAPPING_FORMAT = "epilaniya.yclients-finance-wf38-mapping.v1"
STATE_DEFAULT = ROOT / ".runtime/yclients-finance-wf38/state.json"
HASH = re.compile(r"[a-f0-9]{64}\Z")
ID = re.compile(r"[1-9][0-9]{0,18}\Z")
TRANSFER = {"tenant": "641454", "rows": (14057, 14058),
            "purpose": "Перевод средств", "at": "2022-05-04 07:35:13",
            "cashboxes": ("Основная касса", "Расчетный счет"),
            "amounts": (450000, -450000)}


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def canonical(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def digest(value: Any) -> str:
    return sha(canonical(value))


def private_file(path: Path) -> None:
    if path.is_symlink() or not path.is_file() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("PRIVATE_FILE_REQUIRED")


def private_dir(path: Path) -> None:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.is_symlink() or not path.is_dir() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("PRIVATE_STATE_DIRECTORY_REQUIRED")


def _exact_mapping(data: Any, rows: dict[str, list[dict]]) -> dict:
    if (not isinstance(data, dict) or set(data) != {"format", "networkId", "tenants"}
            or data["format"] != MAPPING_FORMAT or data["networkId"] != NETWORK
            or not isinstance(data["tenants"], dict)
            or set(data["tenants"]) != set(SOURCE_ALLOWED)):
        raise ValueError("FINANCE_MAPPING_CONTEXT_INVALID")
    all_account_ids = set()
    for tenant, mapping in data["tenants"].items():
        if (not isinstance(mapping, dict) or set(mapping) != {"branchId", "accounts", "categories"}
                or mapping["branchId"] != BRANCHES[tenant]):
            raise ValueError("FINANCE_MAPPING_BRANCH_INVALID")
        for field, id_field, source_field in (("accounts", "cashAccountId", "cashbox"),
                                              ("categories", "categoryId", "purpose")):
            items = mapping[field]
            if not isinstance(items, list) or not items or len(items) > 100:
                raise ValueError("FINANCE_MAPPING_ITEMS_INVALID")
            seen_names, seen_ids = set(), set()
            for item in items:
                allowed = {"sourceName", id_field, "expectedRevision"}
                if field == "categories":
                    allowed.add("kind")
                if (not isinstance(item, dict) or set(item) != allowed
                        or not isinstance(item["sourceName"], str) or not item["sourceName"]
                        or not isinstance(item[id_field], str) or not ID.fullmatch(item[id_field])
                        or type(item["expectedRevision"]) is not int or item["expectedRevision"] < 1
                        or item["sourceName"] in seen_names
                        or field == "accounts" and item[id_field] in seen_ids):
                    raise ValueError("FINANCE_MAPPING_ITEM_INVALID")
                if field == "categories" and item["kind"] not in {"income", "expense", "transfer"}:
                    raise ValueError("FINANCE_MAPPING_CATEGORY_KIND_INVALID")
                seen_names.add(item["sourceName"])
                seen_ids.add(item[id_field])
            if seen_names != {row["fields"][source_field] for row in rows[tenant]}:
                raise ValueError("FINANCE_MAPPING_NAMES_INCOMPLETE")
            if field == "accounts":
                if seen_ids & all_account_ids:
                    raise ValueError("FINANCE_ACCOUNT_SHARED_BETWEEN_BRANCHES")
                all_account_ids.update(seen_ids)
        kinds = {item["sourceName"]: item["kind"] for item in mapping["categories"]}
        for row in rows[tenant]:
            expected = ("transfer" if tenant == TRANSFER["tenant"] and
                        row["fields"]["purpose"] == TRANSFER["purpose"] else
                        "income" if row["amountMinor"] > 0 else "expense")
            if kinds[row["fields"]["purpose"]] != expected:
                raise ValueError("FINANCE_CATEGORY_SIGN_AMBIGUOUS")
    return data


def _check_transfer(rows: dict[str, list[dict]]) -> tuple[str, str]:
    found = [(tenant, row) for tenant, items in rows.items() for row in items
             if row["fields"]["purpose"] == TRANSFER["purpose"]]
    if len(found) != 2 or {tenant for tenant, _ in found} != {TRANSFER["tenant"]}:
        raise ValueError("FINANCE_TRANSFER_PAIR_INVALID")
    ordered = sorted((row for _, row in found), key=lambda row: row["excelRow"])
    for index, row in enumerate(ordered):
        if (row["excelRow"] != TRANSFER["rows"][index]
                or row["fields"]["occurred_at_local"] != TRANSFER["at"]
                or row["fields"]["cashbox"] != TRANSFER["cashboxes"][index]
                or row["amountMinor"] != TRANSFER["amounts"][index]):
            raise ValueError("FINANCE_TRANSFER_PAIR_INVALID")
    return ordered[0]["sourceKey"], ordered[1]["sourceKey"]


def partition(rows: dict[str, list[dict]], transfer_keys: tuple[str, str]) -> list[dict]:
    packets, seen = [], set()
    for tenant in sorted(rows):
        ordered = sorted(rows[tenant], key=lambda row: row["excelRow"])
        units, index = [], 0
        while index < len(ordered):
            row = ordered[index]
            if row["sourceKey"] == transfer_keys[0]:
                if index + 1 >= len(ordered) or ordered[index + 1]["sourceKey"] != transfer_keys[1]:
                    raise ValueError("FINANCE_TRANSFER_PAIR_SPLIT")
                units.append([row, ordered[index + 1]])
                index += 2
            elif row["sourceKey"] == transfer_keys[1]:
                raise ValueError("FINANCE_TRANSFER_PAIR_SPLIT")
            else:
                units.append([row])
                index += 1
        current = []
        for unit in units:
            if len(current) + len(unit) > 100:
                packets.append({"tenant": tenant, "rows": current})
                current = []
            current.extend(unit)
        if current:
            packets.append({"tenant": tenant, "rows": current})
    for index, packet in enumerate(packets):
        packet["id"] = f"{packet['tenant']}-{index:04d}"
        keys = [row["sourceKey"] for row in packet["rows"]]
        if len(keys) != len(set(keys)) or len(keys) > 100 or seen.intersection(keys):
            raise ValueError("FINANCE_PACKET_DUPLICATE_OR_LIMIT")
        seen.update(keys)
    if seen != {row["sourceKey"] for items in rows.values() for row in items}:
        raise ValueError("FINANCE_PACKET_COVERAGE_INVALID")
    if not any(set(transfer_keys) <= {row["sourceKey"] for row in packet["rows"]}
               for packet in packets):
        raise ValueError("FINANCE_TRANSFER_PAIR_SPLIT")
    return packets


# One of 13 provisioned native accounts has no row in the pinned XLS files.
def load_bundle(sources: dict[str, Path], mapping_path: Path, mapping_sha256: str,
                *, allowed: dict[str, str] = SOURCE_ALLOWED,
                expected_rows: int = 41022, expected_accounts: int = 12,
                parser=parse_finance) -> dict:
    if set(sources) != set(allowed) or not HASH.fullmatch(mapping_sha256):
        raise ValueError("FINANCE_SOURCES_OR_MAPPING_SHA_INVALID")
    rows, paths, totals = {}, {}, {}
    for tenant in sorted(allowed):
        path = sources[tenant]
        private_file(path)
        if path.suffix.lower() != ".xls" or not 0 < path.stat().st_size <= 32 * 1024 * 1024:
            raise ValueError("FINANCE_SOURCE_FILE_INVALID")
        if sha(path.read_bytes()) != allowed[tenant]:
            raise ValueError("FINANCE_SOURCE_SHA_MISMATCH")
        parsed, total = parser(_load_sheet(path, "finance"), allowed[tenant])
        if not parsed or sum(row["amountMinor"] for row in parsed) != total:
            raise ValueError("FINANCE_SOURCE_TOTAL_INVALID")
        rows[tenant], paths[tenant], totals[tenant] = parsed, path, total
    if sum(map(len, rows.values())) != expected_rows:
        raise ValueError("FINANCE_SOURCE_ROW_COUNT_INVALID")
    transfer_keys = _check_transfer(rows)
    private_file(mapping_path)
    body = mapping_path.read_bytes()
    if sha(body) != mapping_sha256:
        raise ValueError("FINANCE_MAPPING_SHA_MISMATCH")
    mapping = _exact_mapping(json.loads(body), rows)
    if sum(len(item["accounts"]) for item in mapping["tenants"].values()) != expected_accounts:
        raise ValueError("FINANCE_ACCOUNT_COUNT_INVALID")
    packets = partition(rows, transfer_keys)
    return {"paths": paths, "sha": allowed, "mapping": mapping,
            "mappingSha256": mapping_sha256, "packets": packets,
            "transferKeys": transfer_keys, "rowCount": expected_rows,
            "fileRows": {tenant: len(items) for tenant, items in rows.items()},
            "fileTotals": totals,
            "packetDigest": digest([{"id": p["id"], "keys": [r["sourceKey"] for r in p["rows"]]}
                                    for p in packets])}


def _value(record: dict, field: str) -> Any:
    return next(iter(record["values"].get(field, [])), None)


def _truth(raw: Any) -> bool | None:
    if raw in (True, "1", "true", 1):
        return True
    if raw in (False, "0", "false", 0):
        return False
    return None


def _live_mapping(bundle: dict, snapshot: dict, revisions: dict[str, int]) -> None:
    def wrong_network(record: dict) -> bool:
        values = record.get("values", {})
        return "network_id" in values and _value(record, "network_id") != NETWORK

    network = [row for row in snapshot["networks"] if row["id"] == NETWORK]
    if len(network) != 1 or _truth(_value(network[0], "active")) is not True or _value(network[0], "base_currency") != "RUB":
        raise ValueError("FINANCE_NETWORK_NOT_READY")
    for tenant, mapped in bundle["mapping"]["tenants"].items():
        branch = [row for row in snapshot["branches"] if row["id"] == mapped["branchId"]]
        if (len(branch) != 1 or _value(branch[0], "code") != f"YC-{tenant}"
                or _truth(_value(branch[0], "active")) is not True):
            raise ValueError("FINANCE_BRANCH_NOT_READY")
        links = [row for row in snapshot["external_ids"] if _value(row, "source_system") == "yclients"
                 and _value(row, "entity_kind") == "branches" and _value(row, "external_id") == tenant]
        if len(links) != 1 or _value(links[0], "target_record_id") != mapped["branchId"]:
            raise ValueError("FINANCE_BRANCH_LINK_INVALID")
        for item in mapped["accounts"]:
            matches = [row for row in snapshot["cash_accounts"] if row["id"] == item["cashAccountId"]]
            if (len(matches) != 1 or _value(matches[0], "branch_id") != mapped["branchId"]
                    or _value(matches[0], "name") != item["sourceName"]
                    or wrong_network(matches[0])
                    or _value(matches[0], "currency") != "RUB"
                    or matches[0]["revision"] != revisions[item["cashAccountId"]]):
                raise ValueError("FINANCE_ACCOUNT_ID_OR_REVISION_CHANGED")
        for item in mapped["categories"]:
            matches = [row for row in snapshot["finance_categories"] if row["id"] == item["categoryId"]]
            if (len(matches) != 1 or _value(matches[0], "name") != item["sourceName"]
                    or wrong_network(matches[0]) or _value(matches[0], "kind") != item["kind"]
                    or _truth(_value(matches[0], "active")) is not True
                    or matches[0]["revision"] != item["expectedRevision"]):
                raise ValueError("FINANCE_CATEGORY_ID_OR_REVISION_CHANGED")


def _initial_revisions(bundle: dict) -> dict[str, int]:
    return {item["cashAccountId"]: item["expectedRevision"]
            for mapping in bundle["mapping"]["tenants"].values() for item in mapping["accounts"]}


def _request(bundle: dict, packet: dict, attachment_id: str, revisions: dict[str, int]) -> dict:
    mapping = bundle["mapping"]["tenants"][packet["tenant"]]
    accounts = {row["fields"]["cashbox"] for row in packet["rows"]}
    categories = {row["fields"]["purpose"] for row in packet["rows"]}
    return {"mode": "preview", "networkId": NETWORK, "branchId": mapping["branchId"],
            "sourceTenant": packet["tenant"], "sourceFileId": attachment_id,
            "sourceFileSha256": bundle["sha"][packet["tenant"]],
            "rows": [{"sourceKey": row["sourceKey"]} for row in packet["rows"]],
            "accounts": [{"sourceName": item["sourceName"], "cashAccountId": item["cashAccountId"],
                          "expectedRevision": revisions[item["cashAccountId"]]}
                         for item in mapping["accounts"] if item["sourceName"] in accounts],
            "categories": [{"sourceName": item["sourceName"], "categoryId": item["categoryId"],
                            "expectedRevision": item["expectedRevision"]}
                           for item in mapping["categories"] if item["sourceName"] in categories]}


def _envelope(request: dict) -> dict:
    return {"code": "WF-38", "operationKey": f"wf38:{uuid.uuid4().hex}",
            "request": request, "requestHash": digest({"code": "WF-38", "request": request})}


def _receipt_state(receipt: dict | None, envelope: dict, actor_id: str) -> tuple[str, dict | None]:
    if receipt is None:
        return "missing", None
    if (receipt.get("operationKey") != envelope["operationKey"]
            or receipt.get("actorId") != actor_id or receipt.get("command") != "WF-38"
            or receipt.get("requestHash") != envelope["requestHash"]):
        raise ValueError("FINANCE_RECEIPT_ENVELOPE_CONFLICT")
    response = receipt.get("response")
    if (receipt.get("status") == 409 and isinstance(response, dict)
            and response.get("ok") is False and isinstance(response.get("error"), dict)
            and response["error"].get("code") == "CONCURRENT_UPDATE"):
        # The command engine explicitly permits re-execution of this one
        # rejection under the same actor, request hash and operation key.
        return "concurrent_update", None
    if (receipt.get("status") != 200 or not isinstance(response, dict)
            or response.get("ok") is not True or not isinstance(response.get("result"), dict)):
        raise ValueError("FINANCE_COMMAND_REJECTED_REVIEW_REQUIRED")
    return "success", response["result"]


def _receipt_result(receipt: dict | None, envelope: dict, actor_id: str) -> dict | None:
    status, result = _receipt_state(receipt, envelope, actor_id)
    if status == "concurrent_update":
        raise ValueError("FINANCE_CONCURRENT_UPDATE_REVIEW_REQUIRED")
    return result


def execute(adapter: Any, state: dict, path: Path, entry: dict) -> dict:
    """Reconcile exact receipt, then retry only the saved immutable envelope."""
    envelope = entry["envelope"]
    if envelope["requestHash"] != digest({"code": "WF-38", "request": envelope["request"]}):
        raise ValueError("FINANCE_SAVED_ENVELOPE_CHANGED")
    for _ in range(4):
        status, result = _receipt_state(adapter.receipt(NETWORK, envelope["operationKey"]),
                                        envelope, state["actorId"])
        if status == "success":
            return result
        if status == "concurrent_update":
            retries = entry.get("concurrentUpdateRetries", 0)
            if type(retries) is not int or retries < 0 or retries >= 2:
                raise ValueError("FINANCE_CONCURRENT_UPDATE_REVIEW_REQUIRED")
            entry["concurrentUpdateRetries"] = retries + 1
            save_state(path, state)
            time.sleep(0.5)
        entry["attempts"] += 1
        save_state(path, state)
        try:
            adapter.command("WF-38", envelope["operationKey"], envelope["request"])
        except Exception as exc:
            raise RuntimeError("FINANCE_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE") from exc
    status, result = _receipt_state(adapter.receipt(NETWORK, envelope["operationKey"]),
                                    envelope, state["actorId"])
    if status == "success":
        return result
    if status == "concurrent_update":
        raise ValueError("FINANCE_CONCURRENT_UPDATE_REVIEW_REQUIRED")
    raise RuntimeError("FINANCE_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE")


def _journal(state: dict, path: Path, packet_state: dict, name: str, request: dict) -> dict:
    if name not in packet_state:
        packet_state[name] = {"envelope": _envelope(request), "attempts": 0}
        save_state(path, state)
    elif packet_state[name]["envelope"]["request"] != request:
        raise ValueError("FINANCE_SAVED_REQUEST_DRIFT")
    return packet_state[name]


def _check_result(result: dict, packet: dict, bundle: dict, mode: str) -> None:
    keys = {row["sourceKey"] for row in packet["rows"]}
    records = result.get("records")
    if (result.get("mode") != mode or result.get("sourceFileSha256") != bundle["sha"][packet["tenant"]]
            or result.get("selectedCount") != len(keys) or not HASH.fullmatch(str(result.get("previewHash", "")))
            or not isinstance(records, list) or len(records) != len(keys)
            or {row.get("sourceKey") for row in records if isinstance(row, dict)} != keys
            or sum(row["amountMinor"] for row in packet["rows"]) != int(result.get("signedTotalMinor", "invalid"))):
        raise ValueError("FINANCE_PACKET_RESULT_MISMATCH")
    if mode == "apply" and (not ID.fullmatch(str(result.get("runId", "")))
                            or any(not ID.fullmatch(str(row.get("recordID", ""))) for row in records)):
        raise ValueError("FINANCE_APPLY_RESULT_INCOMPLETE")
    source_totals = result.get("sourceTotals")
    if (not isinstance(source_totals, dict) or source_totals.get("ok") is not True
            or source_totals.get("rowCount") != bundle["fileRows"][packet["tenant"]]
            or source_totals.get("signedTotalMinor") != str(bundle["fileTotals"][packet["tenant"]])
            or source_totals.get("errors") != []
            or not isinstance(source_totals.get("accounts"), list)
            or len(source_totals["accounts"]) != len(bundle["mapping"]["tenants"][packet["tenant"]]["accounts"])):
        raise ValueError("FINANCE_SOURCE_RECONCILIATION_MISMATCH")
    selected_accounts = {row["fields"]["cashbox"] for row in packet["rows"]}
    mapped_accounts = {item["sourceName"]: item["cashAccountId"] for item in
                       bundle["mapping"]["tenants"][packet["tenant"]]["accounts"]}
    plans = result.get("accounts")
    if (not isinstance(plans, list) or len(plans) != len(selected_accounts)
            or {item.get("sourceName") for item in plans if isinstance(item, dict)} != selected_accounts
            or any(item.get("cashAccountId") != mapped_accounts[item["sourceName"]]
                   or type(item.get("initialize")) is not bool
                   or type(item.get("activate")) is not bool for item in plans)):
        raise ValueError("FINANCE_ACCOUNT_PLAN_MISMATCH")


class LiveAdapter(BaseAdapter):
    def snapshot(self) -> dict:
        from scripts.config.common import query, read_json
        from scripts.migration.yclients.live_catalog import in_network, records
        module = read_json(ROOT / "config/generated/registry.json")["modules"]["external_ids"]
        sql = ("SELECT coalesce(json_agg(json_build_object('id',id::text,'values',values,'revision',revision)), '[]'::json) "
               f"FROM {module['table']} WHERE rel_module={int(module['moduleID'])} AND deleted_at IS NULL "
               f"AND \"values\"->'network_id'->>0='{NETWORK}' AND \"values\"->'entity_kind'->>0='branches'")
        return {"networks": [row for row in records("networks") if row["id"] == NETWORK],
                **{handle: in_network(handle, NETWORK) for handle in
                   ("branches", "cash_accounts", "finance_categories")},
                "external_ids": json.loads(query(sql))}

    def readback(self, packet: dict) -> dict:
        """Read both exact source keys and their native money movement records."""
        from scripts.config.common import query, read_json
        registry = read_json(ROOT / "config/generated/registry.json")["modules"]
        keys = [row["sourceKey"] for row in packet["rows"]]
        if not keys or not all(HASH.fullmatch(key) for key in keys):
            raise ValueError("FINANCE_READBACK_KEYS_INVALID")
        quoted = ",".join("'" + key + "'" for key in keys)
        module = registry["external_ids"]
        sql = ("SELECT coalesce(json_agg(json_build_object('id',id::text,'values',values,'revision',revision)), '[]'::json) "
               f"FROM {module['table']} WHERE rel_module={int(module['moduleID'])} AND deleted_at IS NULL "
               f"AND \"values\"->'network_id'->>0='{NETWORK}' AND \"values\"->'external_id'->>0 IN ({quoted})")
        links = json.loads(query(sql))
        ids = [str(_value(row, "target_record_id")) for row in links]
        if not ids or not all(ID.fullmatch(item) for item in ids):
            return {"links": links, "movements": [], "accounts": self.snapshot()["cash_accounts"]}
        module = registry["money_movements"]
        sql = ("SELECT coalesce(json_agg(json_build_object('id',id::text,'values',values,'revision',revision)), '[]'::json) "
               f"FROM {module['table']} WHERE rel_module={int(module['moduleID'])} AND deleted_at IS NULL "
               f"AND \"values\"->'network_id'->>0='{NETWORK}' AND id::text IN ({','.join(chr(39)+i+chr(39) for i in set(ids))})")
        return {"links": links, "movements": json.loads(query(sql)),
                "accounts": self.snapshot()["cash_accounts"]}


def _verify_readback(packet: dict, result: dict, readback: dict, bundle: dict) -> None:
    expected = {row["sourceKey"]: row["recordID"] for row in result["records"]}
    links = [row for row in readback["links"] if _value(row, "source_system") == "yclients"
             and _value(row, "source_tenant") == packet["tenant"]
             and _value(row, "entity_kind") == "money_movements"]
    if len(links) != len(expected) or {_value(row, "external_id") for row in links} != set(expected):
        raise ValueError("FINANCE_READBACK_LINKS_INCOMPLETE")
    for link in links:
        key = _value(link, "external_id")
        if (_value(link, "target_module") != "money_movements"
                or _value(link, "target_record_id") != expected[key]
                or _value(link, "import_run_id") != result["runId"]):
            raise ValueError("FINANCE_READBACK_LINK_MISMATCH")
    movements = {row["id"]: row for row in readback["movements"]}
    if set(movements) != set(expected.values()):
        raise ValueError("FINANCE_READBACK_MOVEMENT_INCOMPLETE")
    mapped = bundle["mapping"]["tenants"][packet["tenant"]]
    accounts = {item["sourceName"]: item["cashAccountId"] for item in mapped["accounts"]}
    categories = {item["sourceName"]: item["categoryId"] for item in mapped["categories"]}
    pair = set(bundle["transferKeys"])
    for row in packet["rows"]:
        movement = movements[expected[row["sourceKey"]]]
        if (_value(movement, "source_file_sha256") != bundle["sha"][packet["tenant"]]
                or _value(movement, "state") != "posted"
                or _value(movement, "amount_minor") != str(abs(row["amountMinor"]))
                or _value(movement, "category_id") != categories[row["fields"]["purpose"]]
                or _value(movement, "cash_branch_id") != mapped["branchId"]):
            raise ValueError("FINANCE_READBACK_MOVEMENT_MISMATCH")
        if row["sourceKey"] not in pair:
            if (_value(movement, "source_key") != row["sourceKey"]
                    or _value(movement, "source_row_number") != str(row["excelRow"])
                    or _value(movement, "cash_account_id") != accounts[row["fields"]["cashbox"]]
                    or _value(movement, "kind") != ("receipt" if row["amountMinor"] > 0 else "expense")):
                raise ValueError("FINANCE_READBACK_MOVEMENT_MISMATCH")
    if pair <= set(expected):
        if len({expected[key] for key in pair}) != 1:
            raise ValueError("FINANCE_TRANSFER_READBACK_SPLIT")
        movement = movements[expected[bundle["transferKeys"][0]]]
        snapshot = _value(movement, "source_snapshot_json")
        if isinstance(snapshot, str):
            snapshot = json.loads(snapshot)
        incoming = next(row for row in packet["rows"] if row["sourceKey"] == bundle["transferKeys"][0])
        outgoing = next(row for row in packet["rows"] if row["sourceKey"] == bundle["transferKeys"][1])
        if (_value(movement, "kind") != "transfer"
                or _value(movement, "source_key") != outgoing["sourceKey"]
                or _value(movement, "source_row_number") != str(outgoing["excelRow"])
                or _value(movement, "cash_account_id") != accounts[outgoing["fields"]["cashbox"]]
                or _value(movement, "destination_account_id") != accounts[incoming["fields"]["cashbox"]]
                or not isinstance(snapshot, dict)
                or set(snapshot.get("sourceKeys", [])) != pair):
            raise ValueError("FINANCE_TRANSFER_READBACK_INVALID")


def _state_context(bundle: dict, actor_id: str) -> dict:
    return {"format": STATE_FORMAT, "networkId": NETWORK, "actorId": actor_id,
            "mappingSha256": bundle["mappingSha256"], "sourcesSha256": bundle["sha"],
            "rowCount": bundle["rowCount"], "packetDigest": bundle["packetDigest"]}


def _run(bundle: dict, adapter: Any, path: Path, mode: str) -> dict:
    private_dir(path.parent)
    lock_path = path.with_name(path.name + ".lock")
    if lock_path.is_symlink():
        raise ValueError("FINANCE_LOCK_SYMLINK")
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        private_file(lock_path)
        context = _state_context(bundle, adapter.actor_id())
        if path.exists() or path.is_symlink():
            private_file(path)
            state = json.loads(path.read_bytes())
            if any(state.get(key) != value for key, value in context.items()):
                raise ValueError("FINANCE_CHECKPOINT_CONTEXT_CHANGED")
        else:
            if mode == "apply":
                raise ValueError("FINANCE_FULL_PREVIEW_REQUIRED")
            state = {**context, "packets": {}, "accountRevisions": _initial_revisions(bundle)}
            save_state(path, state)
        if mode == "apply" and state.get("fullPreviewCount") != bundle["rowCount"]:
            raise ValueError("FINANCE_FULL_PREVIEW_REQUIRED")
        if mode == "preview":
            if state.get("appliedCount", 0):
                raise ValueError("FINANCE_PREVIEW_PHASE_CLOSED")
            # Check provisioning before creating a backup or native attachment.
            _live_mapping(bundle, adapter.snapshot(), _initial_revisions(bundle))
        if "backup" not in state:
            if mode == "apply":
                raise ValueError("FINANCE_BACKUP_REQUIRED")
            reference, checksums = verify_backup(adapter.backup())
            state["backup"] = {"reference": reference, "sha256": checksums}
            save_state(path, state)
        else:
            verify_backup(state["backup"]["reference"], state["backup"]["sha256"])
        if "attachments" not in state:
            state["attachments"] = {}
            save_state(path, state)
        # Upload is a native owned attachment write; the verified backup precedes it.
        for tenant in sorted(bundle["paths"]):
            if tenant not in state["attachments"]:
                if mode == "apply":
                    raise ValueError("FINANCE_ATTACHMENT_REQUIRED")
                body = bundle["paths"][tenant].read_bytes()
                if sha(body) != bundle["sha"][tenant]:
                    raise ValueError("FINANCE_SOURCE_SHA_CHANGED")
                attachment_id, uploaded_sha = adapter.upload(body, f"yclients-finance-{tenant}.xls")
                if not ID.fullmatch(str(attachment_id)) or uploaded_sha != bundle["sha"][tenant]:
                    raise ValueError("FINANCE_ATTACHMENT_UPLOAD_INVALID")
                state["attachments"][tenant] = str(attachment_id)
                save_state(path, state)
            elif not ID.fullmatch(str(state["attachments"][tenant])):
                raise ValueError("FINANCE_SAVED_ATTACHMENT_INVALID")
        if mode == "preview":
            covered = 0
            for packet in bundle["packets"]:
                item = state["packets"].setdefault(packet["id"], {})
                request = _request(bundle, packet, state["attachments"][packet["tenant"]],
                                   _initial_revisions(bundle))
                entry = _journal(state, path, item, "coveragePreview", request)
                result = execute(adapter, state, path, entry)
                _check_result(result, packet, bundle, "preview")
                totals_hash = digest(result["sourceTotals"])
                prior_hash = state.setdefault("sourceTotalsSha256", {}).setdefault(packet["tenant"], totals_hash)
                if prior_hash != totals_hash:
                    raise ValueError("FINANCE_SOURCE_TOTALS_CHANGED")
                item["coveragePreviewHash"] = result["previewHash"]
                save_state(path, state)
                covered += len(packet["rows"])
            if covered != bundle["rowCount"]:
                raise ValueError("FINANCE_COVERAGE_INCOMPLETE")
            state["fullPreviewCount"] = covered
            save_state(path, state)
            return {"phase": "preview", "selectedCount": covered, "packets": len(bundle["packets"])}
        # A private count alone is not a proof of coverage. Re-read every
        # successful native preview receipt before the first apply/resume.
        covered = 0
        for packet in bundle["packets"]:
            item = state["packets"].get(packet["id"], {})
            preview = item.get("coveragePreview", {}).get("envelope")
            if not isinstance(preview, dict) or preview.get("request") != _request(
                    bundle, packet, state["attachments"][packet["tenant"]],
                    _initial_revisions(bundle)):
                raise ValueError("FINANCE_PACKET_COVERAGE_MISSING")
            receipt = adapter.receipt(NETWORK, preview["operationKey"])
            result = _receipt_result(receipt, preview, state["actorId"])
            if result is None:
                raise ValueError("FINANCE_COVERAGE_RECEIPT_MISSING")
            _check_result(result, packet, bundle, "preview")
            if result["previewHash"] != item.get("coveragePreviewHash"):
                raise ValueError("FINANCE_COVERAGE_RECEIPT_CHANGED")
            if digest(result["sourceTotals"]) != state.get("sourceTotalsSha256", {}).get(packet["tenant"]):
                raise ValueError("FINANCE_SOURCE_TOTALS_CHANGED")
            covered += len(packet["rows"])
        if covered != bundle["rowCount"]:
            raise ValueError("FINANCE_COVERAGE_INCOMPLETE")
        # First reconcile any saved uncertain apply before reading new revisions.
        for packet in bundle["packets"]:
            item = state["packets"].get(packet["id"])
            if not item or "coveragePreview" not in item:
                raise ValueError("FINANCE_PACKET_COVERAGE_MISSING")
            if item.get("verified"):
                continue
            if "apply" in item:
                apply_request = item["apply"]["envelope"]["request"]
                fresh = item.get("freshPreview", {}).get("envelope", {}).get("request")
                if (not isinstance(fresh, dict) or apply_request != {
                        **fresh, "mode": "apply", "previewHash": item.get("freshPreviewHash"),
                        "confirm": True, "backupReference": state["backup"]["reference"]}):
                    raise ValueError("FINANCE_SAVED_APPLY_CONTEXT_INVALID")
                result = execute(adapter, state, path, item["apply"])
            else:
                _live_mapping(bundle, adapter.snapshot(), state["accountRevisions"])
                request = _request(bundle, packet, state["attachments"][packet["tenant"]],
                                   state["accountRevisions"])
                preview = _journal(state, path, item, "freshPreview", request)
                preview_result = execute(adapter, state, path, preview)
                _check_result(preview_result, packet, bundle, "preview")
                if digest(preview_result["sourceTotals"]) != state["sourceTotalsSha256"][packet["tenant"]]:
                    raise ValueError("FINANCE_SOURCE_TOTALS_CHANGED")
                item["freshPreviewHash"] = preview_result["previewHash"]
                save_state(path, state)
                apply_request = {**request, "mode": "apply", "previewHash": preview_result["previewHash"],
                                 "confirm": True, "backupReference": state["backup"]["reference"]}
                apply_entry = _journal(state, path, item, "apply", apply_request)
                result = execute(adapter, state, path, apply_entry)
            _check_result(result, packet, bundle, "apply")
            if result["previewHash"] != item["freshPreviewHash"]:
                raise ValueError("FINANCE_APPLY_PREVIEW_HASH_MISMATCH")
            if digest(result["sourceTotals"]) != state["sourceTotalsSha256"][packet["tenant"]]:
                raise ValueError("FINANCE_SOURCE_TOTALS_CHANGED")
            readback = adapter.readback(packet)
            _verify_readback(packet, result, readback, bundle)
            revisions = state["accountRevisions"].copy()
            plan_by_id = {item["cashAccountId"]: item for item in result["accounts"]}
            selected_account_ids = set(plan_by_id)
            found_account_ids = set()
            for row in readback["accounts"]:
                if row["id"] in revisions:
                    expected_revision = revisions[row["id"]] + (
                        1 if row["id"] in plan_by_id and
                        (plan_by_id[row["id"]]["initialize"] or plan_by_id[row["id"]]["activate"])
                        else 0)
                    if type(row["revision"]) is not int or row["revision"] != expected_revision:
                        raise ValueError("FINANCE_ACCOUNT_REVISION_READBACK_INVALID")
                    revisions[row["id"]] = row["revision"]
                    found_account_ids.add(row["id"])
            if not selected_account_ids <= found_account_ids:
                raise ValueError("FINANCE_ACCOUNT_READBACK_INCOMPLETE")
            state["accountRevisions"] = revisions
            item["verified"] = True
            state["appliedCount"] = state.get("appliedCount", 0) + len(packet["rows"])
            save_state(path, state)
        if state["appliedCount"] != bundle["rowCount"]:
            raise ValueError("FINANCE_APPLY_COVERAGE_INCOMPLETE")
        return {"phase": "apply", "verifiedCount": state["appliedCount"],
                "packets": len(bundle["packets"])}
    finally:
        os.close(fd)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    phase = parser.add_mutually_exclusive_group(required=True)
    for name in ("inspect", "preview", "apply"):
        phase.add_argument("--" + name, action="store_true")
    parser.add_argument("--source", action="append", required=True, metavar="TENANT=FILE")
    parser.add_argument("--mapping", type=Path, required=True)
    parser.add_argument("--mapping-sha256", required=True)
    parser.add_argument("--state", type=Path, default=STATE_DEFAULT)
    args = parser.parse_args()
    sources = {}
    for raw in args.source:
        tenant, sep, value = raw.partition("=")
        if not sep or tenant in sources or not value:
            raise ValueError("FINANCE_SOURCE_ARGUMENT_INVALID")
        sources[tenant] = Path(value)
    bundle = load_bundle(sources, args.mapping, args.mapping_sha256)
    if args.inspect:
        result = {"phase": "inspect", "selectedCount": bundle["rowCount"],
                  "packets": len(bundle["packets"]),
                  "sourceRows": {tenant: sum(packet["tenant"] == tenant and len(packet["rows"])
                                             for packet in bundle["packets"]) for tenant in sorted(sources)}}
    else:
        result = _run(bundle, LiveAdapter(), args.state, "preview" if args.preview else "apply")
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
