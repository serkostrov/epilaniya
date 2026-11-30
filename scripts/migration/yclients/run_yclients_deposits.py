#!/usr/bin/env python3
"""Restart-safe WF-39 runner for the two pinned YCLIENTS deposit XLS files.

Default phase previews all source operations. Apply requires the completed
preview checkpoint, the same source bytes, and an explicitly named backup.
Only WF-39 may write domain facts; the runner never posts cash movements.
"""
from __future__ import annotations

import argparse
from collections import Counter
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

from scripts.migration.yclients.parse_yclients_deposits import (  # noqa: E402
    ACCOUNTS_SHA256, OPERATIONS_SHA256, parse_files,
)
from scripts.migration.yclients.run_yclients_products import (  # noqa: E402
    LiveAdapter as BaseAdapter, save_state, verify_backup,
)

NETWORK = "515236727552475137"
SOURCE_TENANT = "624783"
STATE_FORMAT = "epilaniya.yclients-deposits-wf39-runner.v1"
STATE_DEFAULT = ROOT / ".runtime/yclients-deposits-wf39/state.json"
HASH = re.compile(r"[a-f0-9]{64}\Z")
ID = re.compile(r"[1-9][0-9]{0,18}\Z")
EXPECTED = {"operationCount": 17524, "accountCount": 2424, "phoneCount": 2417,
            "openingCount": 2424, "topupCount": 7732, "debitCount": 7368,
            "topupMinor": 2790960484, "debitMinor": 2712077401,
            "balanceMinor": 78883083, "multipleSourceAccountPhones": 7}


def digest(value: Any) -> str:
    body = json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(body).hexdigest()


def private_file(path: Path) -> None:
    if path.is_symlink() or not path.is_file() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("DEPOSIT_PRIVATE_FILE_REQUIRED")


def private_dir(path: Path) -> None:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.is_symlink() or not path.is_dir() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("DEPOSIT_PRIVATE_DIRECTORY_REQUIRED")


def load_bundle(operations: Path, accounts: Path, operations_sha: str, accounts_sha: str,
                *, allowed_shas: tuple[str, str] = (OPERATIONS_SHA256, ACCOUNTS_SHA256),
                expected: dict[str, int] = EXPECTED, parser=parse_files) -> dict:
    if (operations_sha, accounts_sha) != allowed_shas or operations == accounts:
        raise ValueError("DEPOSIT_PINNED_SHAS_REQUIRED")
    for source in (operations, accounts):
        private_file(source)
    parsed = parser(operations, accounts, operations_sha, accounts_sha)
    summary = parsed["summary"]
    if (summary.get("operationFileSha256") != operations_sha
            or summary.get("accountFileSha256") != accounts_sha
            or any(summary.get(key) != value for key, value in expected.items())):
        raise ValueError("DEPOSIT_SOURCE_RECONCILIATION_INVALID")
    events = sorted(parsed["operationRecords"], key=lambda row: row["excelRow"])
    snapshots = parsed["accountRecords"]
    keys = [row["sourceKey"] for row in events]
    if (len(events) != expected["operationCount"] or len(keys) != len(set(keys))
            or any(not HASH.fullmatch(key) for key in keys)):
        raise ValueError("DEPOSIT_SOURCE_KEYS_INVALID")
    packets = []
    for offset in range(0, len(events), 100):
        batch = events[offset:offset + 100]
        phones = {row["phoneNormalized"] for row in batch}
        selected_snapshots = [row for row in snapshots if row["phoneNormalized"] in phones]
        packets.append({"id": f"deposit-{offset // 100:04d}", "events": batch,
                        "snapshots": selected_snapshots})
    if sum(len(packet["events"]) for packet in packets) != len(events):
        raise ValueError("DEPOSIT_PACKET_COVERAGE_INVALID")
    return {"paths": {"operations": operations, "accounts": accounts},
            "sha": {"operations": operations_sha, "accounts": accounts_sha},
            "summary": summary, "packets": packets,
            "packetDigest": digest([{"id": packet["id"],
                                     "keys": [row["sourceKey"] for row in packet["events"]]}
                                    for packet in packets])}


def _request(bundle: dict, packet: dict, attachments: dict) -> dict:
    return {"mode": "preview", "networkId": NETWORK, "sourceTenant": SOURCE_TENANT,
            "operationsFileId": attachments["operations"],
            "operationsFileSha256": bundle["sha"]["operations"],
            "accountsFileId": attachments["accounts"],
            "accountsFileSha256": bundle["sha"]["accounts"],
            "rows": [{"sourceKey": row["sourceKey"]} for row in packet["events"]]}


def _envelope(request: dict) -> dict:
    return {"code": "WF-39", "operationKey": f"wf39:{uuid.uuid4().hex}",
            "request": request,
            "requestHash": digest({"code": "WF-39", "request": request})}


def _receipt_state(receipt: dict | None, envelope: dict, actor_id: str) -> tuple[str, dict | None]:
    if receipt is None:
        return "missing", None
    if (receipt.get("operationKey") != envelope["operationKey"]
            or receipt.get("actorId") != actor_id or receipt.get("command") != "WF-39"
            or receipt.get("requestHash") != envelope["requestHash"]):
        raise ValueError("DEPOSIT_RECEIPT_ENVELOPE_CONFLICT")
    response = receipt.get("response")
    if (receipt.get("status") == 409 and isinstance(response, dict)
            and response.get("ok") is False and isinstance(response.get("error"), dict)
            and response["error"].get("code") == "CONCURRENT_UPDATE"):
        return "concurrent_update", None
    if (receipt.get("status") != 200 or not isinstance(response, dict)
            or response.get("ok") is not True or not isinstance(response.get("result"), dict)):
        raise ValueError("DEPOSIT_COMMAND_REJECTED_REVIEW_REQUIRED")
    return "success", response["result"]


def execute(adapter: Any, state: dict, path: Path, entry: dict) -> dict:
    """After uncertain delivery, recheck the exact receipt and replay one saved envelope."""
    envelope = entry["envelope"]
    if envelope["requestHash"] != digest({"code": "WF-39", "request": envelope["request"]}):
        raise ValueError("DEPOSIT_SAVED_ENVELOPE_CHANGED")
    for _ in range(4):
        status, result = _receipt_state(adapter.receipt(NETWORK, envelope["operationKey"]),
                                        envelope, state["actorId"])
        if status == "success":
            return result
        if status == "concurrent_update":
            retries = entry.get("concurrentUpdateRetries", 0)
            if type(retries) is not int or retries < 0 or retries >= 2:
                raise ValueError("DEPOSIT_CONCURRENT_UPDATE_REVIEW_REQUIRED")
            entry["concurrentUpdateRetries"] = retries + 1
            save_state(path, state)
            time.sleep(0.5)
        entry["attempts"] += 1
        save_state(path, state)
        try:
            adapter.command("WF-39", envelope["operationKey"], envelope["request"])
        except Exception as exc:
            raise RuntimeError("DEPOSIT_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE") from exc
    status, result = _receipt_state(adapter.receipt(NETWORK, envelope["operationKey"]),
                                    envelope, state["actorId"])
    if status == "success":
        return result
    if status == "concurrent_update":
        raise ValueError("DEPOSIT_CONCURRENT_UPDATE_REVIEW_REQUIRED")
    raise RuntimeError("DEPOSIT_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE")


def _journal(state: dict, path: Path, item: dict, phase: str, request: dict) -> dict:
    if phase not in item:
        item[phase] = {"envelope": _envelope(request), "attempts": 0}
        save_state(path, state)
    elif item[phase]["envelope"]["request"] != request:
        raise ValueError("DEPOSIT_SAVED_REQUEST_DRIFT")
    return item[phase]


def _archive_receipt(adapter: Any, state: dict, path: Path, packet_id: str,
                     phase: str, entry: dict) -> None:
    receipt = adapter.receipt(NETWORK, entry["envelope"]["operationKey"])
    status, _ = _receipt_state(receipt, entry["envelope"], state["actorId"])
    if status != "success":
        raise ValueError("DEPOSIT_RECEIPT_MISSING")
    directory = path.parent / "receipts"
    private_dir(directory)
    save_state(directory / f"{packet_id}-{phase}.json", receipt)


def _check_result(result: dict, packet: dict, bundle: dict, mode: str) -> None:
    selected_events = len(packet["events"])
    selected_snapshots = len(packet["snapshots"])
    counts = [result.get(key) for key in ("selectedEvents", "newEvents", "existingEvents",
                                          "selectedSnapshots", "newSnapshots", "existingSnapshots")]
    if (not HASH.fullmatch(str(result.get("previewHash", "")))
            or any(type(count) is not int or count < 0 for count in counts)
            or counts[0] != selected_events or counts[1] + counts[2] != selected_events
            or counts[3] != selected_snapshots or counts[4] + counts[5] != selected_snapshots
            or result.get("sourceTotals") != bundle["summary"]):
        raise ValueError("DEPOSIT_PACKET_RESULT_MISMATCH")
    statuses = result.get("linkStatusCounts")
    if (not isinstance(statuses, dict)
            or set(statuses) != {"matched", "missing", "multi_account"}
            or any(type(value) is not int or value < 0 for value in statuses.values())
            or sum(statuses.values()) != selected_events):
        raise ValueError("DEPOSIT_LINK_STATUS_COUNTS_INVALID")
    if mode == "apply" and (not ID.fullmatch(str(result.get("runId", "")))
                            or not isinstance(result.get("backupReference"), str)):
        raise ValueError("DEPOSIT_APPLY_RESULT_INCOMPLETE")


def _value(record: dict, field: str) -> Any:
    return next(iter(record.get("values", {}).get(field, [])), None)


class LiveAdapter(BaseAdapter):
    def readback(self, packet: dict) -> dict:
        from scripts.config.common import query, read_json
        registry = read_json(ROOT / "config/generated/registry.json")["modules"]
        event_keys = {row["sourceKey"] for row in packet["events"]}
        snapshot_keys = {row["sourceKey"] for row in packet["snapshots"]}
        keys = event_keys | snapshot_keys
        if not keys or any(not HASH.fullmatch(key) for key in keys):
            raise ValueError("DEPOSIT_READBACK_KEYS_INVALID")
        quoted = ",".join(f"'{key}'" for key in sorted(keys))
        module = registry["external_ids"]
        sql = ("SELECT coalesce(json_agg(json_build_object('id',id::text,'values',values)), '[]'::json) "
               f"FROM {module['table']} WHERE rel_module={int(module['moduleID'])} "
               "AND deleted_at IS NULL "
               f"AND \"values\"->'network_id'->>0='{NETWORK}' "
               f"AND \"values\"->'external_id'->>0 IN ({quoted})")
        links = json.loads(query(sql))
        result = {"links": links}
        for kind, handle in (("events", "source_client_account_events"),
                             ("snapshots", "source_client_account_snapshots")):
            ids = [_value(link, "target_record_id") for link in links
                   if _value(link, "entity_kind") == handle]
            if not ids or any(not ID.fullmatch(str(item)) for item in ids):
                result[kind] = []
                continue
            module = registry[handle]
            values = ",".join(f"'{item}'" for item in sorted(set(ids)))
            sql = ("SELECT coalesce(json_agg(json_build_object('id',id::text,'values',values)), '[]'::json) "
                   f"FROM {module['table']} WHERE rel_module={int(module['moduleID'])} "
                   "AND deleted_at IS NULL "
                   f"AND \"values\"->'network_id'->>0='{NETWORK}' "
                   f"AND id::text IN ({values})")
            result[kind] = json.loads(query(sql))
        return result


def _verify_readback(packet: dict, readback: dict, bundle: dict) -> None:
    expected = {"source_client_account_events": {row["sourceKey"]: row for row in packet["events"]},
                "source_client_account_snapshots": {row["sourceKey"]: row for row in packet["snapshots"]}}
    keys = set(expected["source_client_account_events"]) | set(expected["source_client_account_snapshots"])
    # Every snapshot for a selected phone is included by load_bundle. Derive
    # account multiplicity from those rows, independent of optional flags.
    account_counts = Counter(row["phoneNormalized"] for row in packet["snapshots"])
    if (any(account_counts[event["phoneNormalized"]] not in (1, 2)
            for event in packet["events"])
            or any("multipleSourceAccounts" in row and
                   row["multipleSourceAccounts"] != (account_counts[row["phoneNormalized"]] > 1)
                   for row in packet["snapshots"])):
        raise ValueError("DEPOSIT_READBACK_ACCOUNT_GROUP_INVALID")
    multi_account_phones = {phone for phone, count in account_counts.items() if count > 1}
    links = [row for row in readback["links"] if _value(row, "source_system") == "yclients"
             and _value(row, "source_tenant") == SOURCE_TENANT]
    if len(links) != len(keys) or {_value(row, "external_id") for row in links} != keys:
        raise ValueError("DEPOSIT_READBACK_LINKS_INCOMPLETE")
    records = {"source_client_account_events": {row["id"]: row for row in readback["events"]},
               "source_client_account_snapshots": {row["id"]: row for row in readback["snapshots"]}}
    for link in links:
        key, handle = _value(link, "external_id"), _value(link, "entity_kind")
        if (handle not in expected or key not in expected[handle]
                or _value(link, "target_module") != handle
                or not ID.fullmatch(str(_value(link, "import_run_id")))):
            raise ValueError("DEPOSIT_READBACK_LINK_MISMATCH")
        record_id = str(_value(link, "target_record_id"))
        record = records[handle].get(record_id)
        if record is None or _value(record, "import_run_id") != _value(link, "import_run_id"):
            raise ValueError("DEPOSIT_READBACK_RECORD_MISSING")
        source = expected[handle][key]
        file_kind = "operations" if handle.endswith("events") else "accounts"
        if (_value(record, "source_file_sha256") != bundle["sha"][file_kind]
                or _value(record, "source_row_number") != str(source["excelRow"])
                or _value(record, "normalized_phone") != "+" + source["phoneNormalized"]):
            raise ValueError("DEPOSIT_READBACK_SOURCE_MISMATCH")
        snapshot = _value(record, "source_snapshot_json")
        if isinstance(snapshot, str):
            snapshot = json.loads(snapshot)
        if not isinstance(snapshot, dict) or snapshot.get("sourceKey") != key:
            raise ValueError("DEPOSIT_READBACK_SOURCE_MISMATCH")
        if handle.endswith("events"):
            kind = {"Открытие": "open", "Пополнение": "topup", "Списание": "debit"}[source["operationType"]]
            if (_value(record, "source_fingerprint") != source["canonicalFingerprint"]
                    or _value(record, "kind") != kind
                    or _value(record, "amount_minor") != str(abs(source["amountMinor"]))
                    or _value(record, "source_branch_label") != source["sourceAddress"]):
                raise ValueError("DEPOSIT_READBACK_EVENT_MISMATCH")
        else:
            if (_value(record, "source_key") != key
                    or _value(record, "account_type") != source["accountType"]
                    or _value(record, "balance_minor") != str(source["balanceMinor"])
                    or _value(record, "topups_minor") != str(source["topupMinor"])
                    or _value(record, "debits_minor") != str(source["debitMinor"])):
                raise ValueError("DEPOSIT_READBACK_SNAPSHOT_MISMATCH")
        link_status = _value(record, "link_status")
        client_id = _value(record, "client_id")
        if (link_status not in {"matched", "missing", "multi_account"}
                or (link_status == "matched" and not client_id)
                or (link_status == "missing" and bool(client_id))
                or (link_status == "multi_account") !=
                    (source["phoneNormalized"] in multi_account_phones)):
            raise ValueError("DEPOSIT_READBACK_CLIENT_LINK_INVALID")


def _state_context(bundle: dict, actor_id: str) -> dict:
    return {"format": STATE_FORMAT, "networkId": NETWORK, "sourceTenant": SOURCE_TENANT,
            "actorId": actor_id, "sourceSha256": bundle["sha"],
            "sourceTotals": bundle["summary"], "packetDigest": bundle["packetDigest"]}


def _run(bundle: dict, adapter: Any, path: Path, mode: str,
         backup_reference: str | None = None) -> dict:
    private_dir(path.parent)
    lock_path = path.with_name(path.name + ".lock")
    if lock_path.is_symlink():
        raise ValueError("DEPOSIT_LOCK_SYMLINK")
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        private_file(lock_path)
        context = _state_context(bundle, adapter.actor_id())
        if path.exists() or path.is_symlink():
            private_file(path)
            state = json.loads(path.read_bytes())
            if any(state.get(key) != value for key, value in context.items()):
                raise ValueError("DEPOSIT_CHECKPOINT_CONTEXT_CHANGED")
        else:
            if mode == "apply":
                raise ValueError("DEPOSIT_FULL_PREVIEW_REQUIRED")
            state = {**context, "packets": {}}
            save_state(path, state)
        if mode == "apply" and state.get("fullPreviewCount") != bundle["summary"]["operationCount"]:
            raise ValueError("DEPOSIT_FULL_PREVIEW_REQUIRED")
        if mode == "preview" and state.get("appliedCount", 0):
            raise ValueError("DEPOSIT_PREVIEW_PHASE_CLOSED")
        if "backup" not in state:
            if mode == "apply":
                raise ValueError("DEPOSIT_BACKUP_REQUIRED")
            reference, checksums = verify_backup(adapter.backup())
            state["backup"] = {"reference": reference, "sha256": checksums}
            save_state(path, state)
        else:
            verify_backup(state["backup"]["reference"], state["backup"]["sha256"])
        if mode == "apply" and backup_reference != state["backup"]["reference"]:
            raise ValueError("DEPOSIT_BACKUP_REFERENCE_REQUIRED")
        state.setdefault("attachments", {})
        for kind in ("operations", "accounts"):
            if kind not in state["attachments"]:
                if mode == "apply":
                    raise ValueError("DEPOSIT_ATTACHMENT_REQUIRED")
                body = bundle["paths"][kind].read_bytes()
                if hashlib.sha256(body).hexdigest() != bundle["sha"][kind]:
                    raise ValueError("DEPOSIT_SOURCE_SHA_CHANGED")
                attachment_id, uploaded_sha = adapter.upload(body, f"yclients-deposits-{kind}.xls")
                if not ID.fullmatch(str(attachment_id)) or uploaded_sha != bundle["sha"][kind]:
                    raise ValueError("DEPOSIT_ATTACHMENT_UPLOAD_INVALID")
                state["attachments"][kind] = str(attachment_id)
                save_state(path, state)
            elif not ID.fullmatch(str(state["attachments"][kind])):
                raise ValueError("DEPOSIT_SAVED_ATTACHMENT_INVALID")
        if mode == "preview":
            covered = 0
            for packet in bundle["packets"]:
                item = state["packets"].setdefault(packet["id"], {})
                request = _request(bundle, packet, state["attachments"])
                entry = _journal(state, path, item, "coveragePreview", request)
                result = execute(adapter, state, path, entry)
                _check_result(result, packet, bundle, "preview")
                _archive_receipt(adapter, state, path, packet["id"], "coveragePreview", entry)
                item["coveragePreviewHash"] = result["previewHash"]
                save_state(path, state)
                covered += len(packet["events"])
            if covered != bundle["summary"]["operationCount"]:
                raise ValueError("DEPOSIT_COVERAGE_INCOMPLETE")
            state["fullPreviewCount"] = covered
            save_state(path, state)
            return {"phase": "preview", "selectedCount": covered, "packets": len(bundle["packets"]),
                    "backupReference": state["backup"]["reference"]}

        covered = 0
        for packet in bundle["packets"]:
            item = state["packets"].get(packet["id"], {})
            envelope = item.get("coveragePreview", {}).get("envelope")
            if not isinstance(envelope, dict) or envelope.get("request") != _request(
                    bundle, packet, state["attachments"]):
                raise ValueError("DEPOSIT_PACKET_COVERAGE_MISSING")
            receipt = adapter.receipt(NETWORK, envelope["operationKey"])
            status, result = _receipt_state(receipt, envelope, state["actorId"])
            if status != "success" or result is None:
                raise ValueError("DEPOSIT_COVERAGE_RECEIPT_MISSING")
            _check_result(result, packet, bundle, "preview")
            if result["previewHash"] != item.get("coveragePreviewHash"):
                raise ValueError("DEPOSIT_COVERAGE_RECEIPT_CHANGED")
            covered += len(packet["events"])
        if covered != bundle["summary"]["operationCount"]:
            raise ValueError("DEPOSIT_COVERAGE_INCOMPLETE")
        verified_count = sum(len(packet["events"]) for packet in bundle["packets"]
                             if state["packets"][packet["id"]].get("verified"))
        if state.get("appliedCount", 0) != verified_count:
            raise ValueError("DEPOSIT_CHECKPOINT_APPLIED_COUNT_INVALID")
        for packet in bundle["packets"]:
            item = state["packets"][packet["id"]]
            if item.get("verified"):
                _verify_readback(packet, adapter.readback(packet), bundle)
                continue
            if "apply" in item:
                fresh = item.get("freshPreview", {}).get("envelope", {}).get("request")
                expected_apply = ({**fresh, "mode": "apply", "previewHash": item.get("freshPreviewHash"),
                                   "confirm": True, "backupReference": backup_reference}
                                  if isinstance(fresh, dict) else None)
                if item["apply"]["envelope"]["request"] != expected_apply:
                    raise ValueError("DEPOSIT_SAVED_APPLY_CONTEXT_INVALID")
                result = execute(adapter, state, path, item["apply"])
            else:
                request = _request(bundle, packet, state["attachments"])
                entry = _journal(state, path, item, "freshPreview", request)
                preview = execute(adapter, state, path, entry)
                _check_result(preview, packet, bundle, "preview")
                _archive_receipt(adapter, state, path, packet["id"], "freshPreview", entry)
                item["freshPreviewHash"] = preview["previewHash"]
                save_state(path, state)
                apply_request = {**request, "mode": "apply", "previewHash": preview["previewHash"],
                                 "confirm": True, "backupReference": backup_reference}
                _journal(state, path, item, "apply", apply_request)
                result = execute(adapter, state, path, item["apply"])
            _check_result(result, packet, bundle, "apply")
            if result["previewHash"] != item["freshPreviewHash"] or result["backupReference"] != backup_reference:
                raise ValueError("DEPOSIT_APPLY_RESULT_MISMATCH")
            _archive_receipt(adapter, state, path, packet["id"], "apply", item["apply"])
            _verify_readback(packet, adapter.readback(packet), bundle)
            item["verified"] = True
            state["appliedCount"] = state.get("appliedCount", 0) + len(packet["events"])
            save_state(path, state)
        if state.get("appliedCount") != bundle["summary"]["operationCount"]:
            raise ValueError("DEPOSIT_APPLY_COVERAGE_INCOMPLETE")
        return {"phase": "apply", "verifiedCount": state["appliedCount"],
                "packets": len(bundle["packets"])}
    finally:
        os.close(fd)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    phase = parser.add_mutually_exclusive_group()
    phase.add_argument("--preview", action="store_true", help="Default: validate and preview all packets")
    phase.add_argument("--apply", action="store_true", help="Apply only after complete native preview")
    parser.add_argument("--operations", type=Path, required=True)
    parser.add_argument("--accounts", type=Path, required=True)
    parser.add_argument("--operations-sha256", required=True)
    parser.add_argument("--accounts-sha256", required=True)
    parser.add_argument("--backup-reference", help="Required for --apply; must match checkpoint backup")
    parser.add_argument("--state", type=Path, default=STATE_DEFAULT)
    args = parser.parse_args(argv)
    try:
        if args.apply and not args.backup_reference:
            raise ValueError("DEPOSIT_BACKUP_REFERENCE_REQUIRED")
        if not args.apply and args.backup_reference:
            raise ValueError("DEPOSIT_BACKUP_REFERENCE_PREVIEW_FORBIDDEN")
        bundle = load_bundle(args.operations, args.accounts,
                             args.operations_sha256, args.accounts_sha256)
        result = _run(bundle, LiveAdapter(), args.state,
                      "apply" if args.apply else "preview", args.backup_reference)
        print(json.dumps({"ok": True, **result}, ensure_ascii=False, sort_keys=True))
        return 0
    except Exception:
        # No phone, source row, secret, filesystem path or provider response in CLI errors.
        print('{"ok":false,"error":"DEPOSIT_RUNNER_FAILED_REVIEW_CHECKPOINT"}', file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
