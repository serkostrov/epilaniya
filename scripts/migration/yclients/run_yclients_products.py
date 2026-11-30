#!/usr/bin/env python3
"""Inspect or resume a reviewed YCLIENTS retail-item import through native WF-27.

Run on /srv/epilaniya with the migration superuser. Default --inspect is read-only.
--apply uploads only the pinned XLS/JSON attachments and calls /v1/actions/WF-27;
it never writes retail_items or external_ids directly. A private fsynced journal
binds actor, attachment IDs, exact requests, operation keys and backup before
commands. An uncertain command outcome is retried only with that same envelope.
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
import subprocess
import sys
import tempfile
import tarfile
from typing import Any, Callable
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from scripts.migration.yclients import prepare_yclients_products as prepared


REVIEWED_MANIFEST_SHA256 = "223797aeccf8c5f352ffa96f8a79771f3dcf8412f56506dc4dc9994a52a2dcec"
EXPECTED_PACKET_ROWS = (250, 90)
EXPECTED_PRICE_TOTAL_MINOR = 297_854_400
STATE_FORMAT = "epilaniya.yclients-products-wf27-runner.v1"
WORKING_NETWORK_CODE = "EPILANIYA_MIGRATION_20260925"
SOURCE_TENANTS = frozenset({"641454", "705004", "710247", "1039752"})
SHA_RE = re.compile(r"[a-f0-9]{64}\Z")
ID_RE = re.compile(r"[1-9][0-9]*\Z")
KEY_RE = re.compile(r"[A-Za-z0-9:._-]{8,200}\Z")


def digest(value: Any) -> str:
    return hashlib.sha256(prepared.json_bytes(value)).hexdigest()


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _private_path(path: Path) -> None:
    if path.is_symlink() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("PRIVATE_FILE_REQUIRED")


def load_bundle(manifest_path: Path, source_path: Path, *,
                manifest_sha256: str = REVIEWED_MANIFEST_SHA256,
                source_sha256: str = prepared.SOURCE_SHA256,
                packet_rows: tuple[int, ...] = EXPECTED_PACKET_ROWS,
                price_total_minor: int = EXPECTED_PRICE_TOTAL_MINOR) -> dict[str, Any]:
    """Verify reviewed bytes and source-to-packet provenance before any CRM read."""
    if not SHA_RE.fullmatch(manifest_sha256) or not SHA_RE.fullmatch(source_sha256):
        raise ValueError("EXPECTED_SHA256_INVALID")
    if (not packet_rows or any(type(count) is not int or count <= 0
                               for count in packet_rows) or
            type(price_total_minor) is not int or price_total_minor < 0):
        raise ValueError("EXPECTED_PRODUCT_TOTALS_INVALID")
    _private_path(manifest_path.parent)
    _private_path(manifest_path)
    raw_manifest = manifest_path.read_bytes()
    if _sha(raw_manifest) != manifest_sha256:
        raise ValueError("REVIEWED_MANIFEST_SHA256_MISMATCH")
    manifest = json.loads(raw_manifest)
    source_tenant = manifest.get("sourceTenant")
    if (manifest.get("format") != prepared.PACKET_FORMAT or
            manifest.get("mode") != "offline_review_only" or
            manifest.get("sourceSystem") != prepared.SOURCE_SYSTEM or
            source_tenant not in SOURCE_TENANTS or
            manifest.get("networkId") != prepared.NETWORK_ID or
            manifest.get("mappingVersion") !=
            f"yclients-products-{source_tenant}-20260926-v1" or
            manifest.get("sourceFileSha256") != source_sha256 or
            manifest.get("sourceRowCount") != sum(packet_rows) or
            manifest.get("priceTotalMinor") != str(price_total_minor) or
            not ID_RE.fullmatch(str(manifest.get("targetBranchId", ""))) or
            not SHA_RE.fullmatch(str(manifest.get("snapshotSha256", "")))):
        raise ValueError("PRODUCT_MANIFEST_CONTEXT_INVALID")
    if _sha(source_path.read_bytes()) != source_sha256:
        raise ValueError("SOURCE_XLS_SHA256_MISMATCH")
    row_info = manifest.get("rowManifest")
    if (not isinstance(row_info, dict) or row_info.get("name") != "row-manifest.jsonl" or
            row_info.get("rows") != sum(packet_rows) or
            row_info.get("sourceHeaders") != list(prepared.HEADERS) or
            not SHA_RE.fullmatch(str(row_info.get("sha256", "")))):
        raise ValueError("ROW_MANIFEST_CONTEXT_INVALID")
    row_path = manifest_path.parent / row_info["name"]
    _private_path(row_path)
    row_body = row_path.read_bytes()
    if _sha(row_body) != row_info["sha256"]:
        raise ValueError("ROW_MANIFEST_SHA256_MISMATCH")
    provenance = [json.loads(line) for line in row_body.splitlines()]
    if len(provenance) != sum(packet_rows):
        raise ValueError("ROW_MANIFEST_COUNT_MISMATCH")
    entries = manifest.get("packets")
    if (not isinstance(entries, list) or len(entries) != len(packet_rows) or
            [entry.get("name") for entry in entries if isinstance(entry, dict)] !=
            [f"products-{index:03}.json" for index in range(1, len(packet_rows) + 1)]):
        raise ValueError("PRODUCT_PACKET_INVENTORY_INVALID")
    batches: list[dict[str, Any]] = []
    all_records: list[dict[str, Any]] = []
    for entry, expected_count in zip(entries, packet_rows):
        packet_path = manifest_path.parent / entry["name"]
        _private_path(packet_path)
        body = packet_path.read_bytes()
        if (entry.get("bytes") != len(body) or entry.get("sha256") != _sha(body) or
                len(body) > prepared.MAX_PACKET_BYTES + 1):
            raise ValueError("PRODUCT_PACKET_SHA256_MISMATCH")
        records = json.loads(body)
        if (not isinstance(records, list) or len(records) != expected_count or
                entry.get("rows") != expected_count or not records):
            raise ValueError("PRODUCT_PACKET_COUNT_MISMATCH")
        subtotal = 0
        for row in records:
            if not isinstance(row, dict) or set(row) != {"module", "externalId", "data"}:
                raise ValueError("PRODUCT_PACKET_ROW_INVALID")
            external_id, data = row["externalId"], row["data"]
            if (row["module"] != "retail_items" or not isinstance(external_id, str) or
                    not ID_RE.fullmatch(external_id) or not isinstance(data, dict) or
                    set(data) != {"code", "name", "price_minor", "branch_ids", "active"} or
                    data["code"] != f"YC-{source_tenant}-PRODUCT-{external_id}" or
                    not isinstance(data["name"], str) or not data["name"].strip() or
                    not isinstance(data["price_minor"], str) or
                    not re.fullmatch(r"0|[1-9][0-9]*", data["price_minor"]) or
                    data["branch_ids"] != [manifest["targetBranchId"]] or
                    data["active"] is not False):
                raise ValueError("PRODUCT_PACKET_ROW_INVALID")
            subtotal += int(data["price_minor"])
        if entry.get("priceTotalMinor") != str(subtotal):
            raise ValueError("PRODUCT_PACKET_TOTAL_MISMATCH")
        batches.append({"entry": entry, "records": records, "body": body})
        all_records.extend(records)
    ids = [row["externalId"] for row in all_records]
    codes = [row["data"]["code"] for row in all_records]
    if len(ids) != len(set(ids)) or len(codes) != len(set(codes)):
        raise ValueError("PRODUCT_PACKET_DUPLICATE")
    if sum(int(row["data"]["price_minor"]) for row in all_records) != price_total_minor:
        raise ValueError("PRODUCT_PACKET_GRAND_TOTAL_MISMATCH")
    for index, (source_row, item) in enumerate(zip(provenance, all_records), 2):
        fields, types = source_row.get("fields"), source_row.get("cellTypes")
        if (source_row.get("excelRow") != index or
                source_row.get("sourceFileSha256") != source_sha256 or
                source_row.get("sourceProductId") != item["externalId"] or
                not isinstance(fields, dict) or set(fields) != set(prepared.HEADERS) or
                not isinstance(types, list) or len(types) != len(prepared.HEADERS)):
            raise ValueError("PRODUCT_ROW_PROVENANCE_INVALID")
        values = [fields[name] for name in prepared.HEADERS]
        if (source_row.get("sourceRowSha256") != digest({"values": values,
                                                        "cellTypes": types}) or
                prepared._source_id(values[2], types[2], index) != item["externalId"] or
                values[3] != item["data"]["name"] or
                str(prepared._price_minor(values[7], types[7], index)) !=
                item["data"]["price_minor"]):
            raise ValueError("PRODUCT_ROW_PROVENANCE_INVALID")
    return {"manifest": manifest, "manifestSha256": manifest_sha256,
            "sourceSha256": source_sha256, "records": all_records,
            "batches": batches, "sourcePath": source_path}


def _value(row: dict, field: str) -> Any:
    values = row.get("values", {}).get(field, [])
    return values[0] if isinstance(values, list) and len(values) == 1 else None


def _bool(value: Any) -> bool | None:
    if value in (True, "true", "1", 1):
        return True
    if value in (False, "false", "0", 0):
        return False
    return None


def _exact_native(item: dict, actual: dict, network_id: str) -> bool:
    data = item["data"]
    branches = actual.get("values", {}).get("branch_ids")
    return (str(_value(actual, "network_id")) == network_id and
            _value(actual, "code") == data["code"] and
            _value(actual, "name") == data["name"] and
            str(_value(actual, "price_minor")) == data["price_minor"] and
            branches == data["branch_ids"] and
            _bool(_value(actual, "active")) is False)


def check_live(bundle: dict, snapshot: dict, *, require_all: bool = False) -> dict:
    """Fresh network/branch, natural-code and external-ID collision/readback gate."""
    manifest = bundle["manifest"]
    network_id, branch_id = manifest["networkId"], manifest["targetBranchId"]
    source_tenant = manifest["sourceTenant"]
    if set(snapshot) != {"networks", "branches", "retail_items", "external_ids"}:
        raise ValueError("LIVE_SNAPSHOT_INCOMPLETE")
    networks = [row for row in snapshot["networks"] if row.get("id") == network_id]
    if (len(networks) != 1 or _value(networks[0], "code") != WORKING_NETWORK_CODE or
            _bool(_value(networks[0], "active")) is not True):
        raise ValueError("WORKING_NETWORK_INVALID")
    branches = [row for row in snapshot["branches"] if row.get("id") == branch_id]
    if (len(branches) != 1 or _value(branches[0], "network_id") != network_id or
            _value(branches[0], "code") != f"YC-{source_tenant}" or
            _bool(_value(branches[0], "active")) is not True):
        raise ValueError("WORKING_BRANCH_INVALID")
    branch_links = [row for row in snapshot["external_ids"] if
                    _value(row, "source_system") == "yclients" and
                    _value(row, "entity_kind") == "branches" and
                    _value(row, "external_id") == source_tenant]
    if (len(branch_links) != 1 or _value(branch_links[0], "target_module") != "branches" or
            _value(branch_links[0], "target_record_id") != branch_id):
        raise ValueError("WORKING_BRANCH_EXTERNAL_ID_INVALID")
    retail = snapshot["retail_items"]
    by_id = {row["id"]: row for row in retail}
    if len(by_id) != len(retail) or any(_value(row, "network_id") != network_id for row in retail):
        raise ValueError("LIVE_RETAIL_SNAPSHOT_INVALID")
    by_code: dict[str, list[dict]] = {}
    for row in retail:
        by_code.setdefault(str(_value(row, "code")), []).append(row)
    links = [row for row in snapshot["external_ids"] if
             _value(row, "source_system") == prepared.SOURCE_SYSTEM and
             _value(row, "source_tenant") == source_tenant and
             _value(row, "entity_kind") == "retail_items"]
    by_external: dict[str, dict] = {}
    expected_ids = {row["externalId"] for row in bundle["records"]}
    for link in links:
        key = _value(link, "external_id")
        if key in by_external or key not in expected_ids:
            raise ValueError("PRODUCT_EXTERNAL_ID_COLLISION")
        by_external[key] = link
    mapped: set[str] = set()
    for item in bundle["records"]:
        external_id = item["externalId"]
        candidates = by_code.get(item["data"]["code"], [])
        link = by_external.get(external_id)
        if len(candidates) > 1:
            raise ValueError("PRODUCT_NATURAL_CODE_COLLISION")
        if link is None:
            if candidates:
                raise ValueError("PRODUCT_NATURAL_CODE_COLLISION")
            continue
        target_id = _value(link, "target_record_id")
        actual = by_id.get(target_id)
        if (_value(link, "target_module") != "retail_items" or not actual or
                len(candidates) != 1 or candidates[0]["id"] != target_id or
                not _exact_native(item, actual, network_id)):
            raise ValueError("PRODUCT_EXTERNAL_ID_COLLISION")
        mapped.add(external_id)
    if require_all and len(mapped) != len(bundle["records"]):
        raise ValueError("PRODUCT_READBACK_INCOMPLETE")
    return {"planned": len(bundle["records"]), "mapped": len(mapped),
            "mappedIds": mapped, "otherRetailItems": len(retail) - len(mapped)}


def _private_directory(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    _private_path(path)


def save_state(path: Path, state: dict) -> None:
    _private_directory(path.parent)
    if path.exists() or path.is_symlink():
        _private_path(path)
    fd, temporary_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    temporary = Path(temporary_name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(prepared.json_bytes(state) + b"\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if temporary.exists():
            temporary.unlink()


def _state_context(bundle: dict, actor_id: str) -> dict:
    return {"format": STATE_FORMAT, "manifestSha256": bundle["manifestSha256"],
            "sourceSha256": bundle["sourceSha256"],
            "networkId": bundle["manifest"]["networkId"],
            "targetBranchId": bundle["manifest"]["targetBranchId"],
            "actorId": actor_id}


def _validate_state(state: dict, context: dict) -> None:
    if any(state.get(key) != value for key, value in context.items()) or not isinstance(
            state.get("packets"), dict):
        raise ValueError("DURABLE_PRODUCT_LEDGER_CONTEXT_DRIFT")


def verify_backup(reference: str, checksums: dict[str, str] | None = None
                  ) -> tuple[str, dict[str, str]]:
    path = Path(reference)
    if path.is_symlink():
        raise ValueError("BACKUP_REFERENCE_INVALID")
    try:
        folder = path.resolve(strict=True)
        backup_root = (ROOT / ".runtime/backups").resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise ValueError("BACKUP_REFERENCE_INVALID") from exc
    if (folder.parent != backup_root or not folder.is_dir() or
            stat.S_IMODE(folder.stat().st_mode) & 0o077):
        raise ValueError("BACKUP_REFERENCE_INVALID")
    result = {}
    for name in ("database.dump", "runtime-private.tar.gz"):
        path = folder / name
        if not path.is_file():
            raise ValueError("BACKUP_FILE_INVALID")
        _private_path(path)
        if path.stat().st_size == 0:
            raise ValueError("BACKUP_FILE_INVALID")
        result[name] = _sha(path.read_bytes())
    if checksums is not None and result != checksums:
        raise ValueError("BACKUP_BYTES_CHANGED")
    from scripts.runtime.runtime import PG_BIN
    try:
        subprocess.run([str(PG_BIN / "pg_restore"), "--list", str(folder / "database.dump")],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       timeout=120)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as exc:
        raise ValueError("BACKUP_DATABASE_INVALID") from exc
    try:
        with tarfile.open(folder / "runtime-private.tar.gz", "r:gz") as archive:
            if not archive.getmembers():
                raise ValueError("BACKUP_ARCHIVE_EMPTY")
    except (tarfile.TarError, EOFError, OSError) as exc:
        raise ValueError("BACKUP_ARCHIVE_INVALID") from exc
    return str(folder), result


def _envelope(key: str, request: dict) -> dict:
    if not KEY_RE.fullmatch(key):
        raise ValueError("PRODUCT_OPERATION_KEY_INVALID")
    return {"code": "WF-27", "operationKey": key, "request": request,
            "requestHash": digest({"code": "WF-27", "request": request})}


def _receipt_state(receipt: dict | None, envelope: dict, actor_id: str
                   ) -> tuple[str, dict | None]:
    if receipt is None:
        return "missing", None
    if (receipt.get("operationKey") != envelope["operationKey"] or
            receipt.get("actorId") != actor_id or receipt.get("command") != "WF-27" or
            receipt.get("requestHash") != envelope["requestHash"]):
        raise ValueError("DURABLE_PRODUCT_RECEIPT_CONFLICT")
    response = receipt.get("response")
    if (receipt.get("status") == 409 and isinstance(response, dict) and
            response.get("ok") is False and
            isinstance(response.get("error"), dict) and
            response["error"].get("code") == "CONCURRENT_UPDATE"):
        # Engine explicitly re-executes only this failure for the same
        # operation key, actor and request hash. All other failures stop.
        return "concurrent_update", None
    if (receipt.get("status") != 200 or not isinstance(response, dict) or
            response.get("ok") is not True or
            not isinstance(response.get("result"), dict)):
        raise ValueError("DURABLE_PRODUCT_COMMAND_REJECTED")
    return "success", response["result"]


def _receipt_result(receipt: dict | None, envelope: dict, actor_id: str) -> dict | None:
    status, result = _receipt_state(receipt, envelope, actor_id)
    if status == "concurrent_update":
        raise ValueError("VERIFIED_PRODUCT_RECEIPT_CONCURRENT_UPDATE")
    return result


def execute(adapter: Any, state: dict, path: Path, entry: dict,
            live_recheck: Callable[[], None]) -> dict:
    """Use an already-journaled exact envelope for every command attempt."""
    envelope = entry["envelope"]
    def receipt_state() -> tuple[str, dict | None]:
        return _receipt_state(adapter.receipt(state["networkId"],
                                              envelope["operationKey"]),
                              envelope, state["actorId"])

    def post_exact() -> None:
        entry["attempts"] += 1
        save_state(path, state)
        try:
            adapter.command(envelope["code"], envelope["operationKey"],
                            envelope["request"])
        except Exception as exc:
            entry["lastTransportError"] = type(exc).__name__
            save_state(path, state)
            raise RuntimeError("COMMAND_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE") from exc

    status, result = receipt_state()
    if status == "success":
        return result
    if status == "missing":
        post_exact()
        status, result = receipt_state()
        if status == "success":
            return result
    if status == "concurrent_update":
        retries = entry.get("concurrentUpdateRetries", 0)
        if type(retries) is not int or retries < 0 or retries >= 1:
            raise ValueError("WF27_CONCURRENT_UPDATE_REVIEW_REQUIRED")
        live_recheck()
        entry["concurrentUpdateRetries"] = retries + 1
        save_state(path, state)
        post_exact()
        status, result = receipt_state()
        if status == "success":
            return result
        if status == "concurrent_update":
            raise ValueError("WF27_CONCURRENT_UPDATE_REVIEW_REQUIRED")
    if status == "missing":
        raise RuntimeError("COMMAND_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE")
    raise ValueError("WF27_CONCURRENT_UPDATE_REVIEW_REQUIRED")


def _journal(entry: dict, name: str, envelope: dict, state: dict, path: Path) -> dict:
    if name not in entry:
        entry[name] = {"envelope": envelope, "attempts": 0}
        save_state(path, state)
    elif entry[name].get("envelope") != envelope:
        raise ValueError("SAVED_PRODUCT_COMMAND_ENVELOPE_DRIFT")
    return entry[name]


class LiveAdapter:
    def __init__(self) -> None:
        from scripts.config.common import config, read_json
        self.configuration = config()
        self.token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]

    def actor_id(self) -> str:
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.configuration['domain_port']}/v1/me",
            headers={"Authorization": "Bearer " + self.token, "Accept": "application/json"})
        with urllib.request.urlopen(request, timeout=30) as response:
            actor_id = str(json.load(response).get("userId", ""))
        if not ID_RE.fullmatch(actor_id):
            raise ValueError("MIGRATION_ACTOR_INVALID")
        return actor_id

    def snapshot(self, network_id: str) -> dict:
        from scripts.migration.yclients.live_catalog import in_network, records
        return {"networks": [row for row in records("networks") if row["id"] == network_id],
                **{handle: in_network(handle, network_id) for handle in
                   ("branches", "retail_items", "external_ids")}}

    def backup(self) -> str:
        from scripts.migration.yclients.live_catalog import backup
        return backup()

    def upload(self, body: bytes, name: str) -> tuple[str, str]:
        from scripts.migration.yclients.live_catalog import upload
        return upload(body, name)

    def receipt(self, network_id: str, key: str) -> dict | None:
        from scripts.config.common import query
        if not ID_RE.fullmatch(network_id) or not KEY_RE.fullmatch(key):
            raise ValueError("PRODUCT_RECEIPT_QUERY_INVALID")
        rows = json.loads(query(
            "SELECT coalesce(json_agg(json_build_object("
            "'operationKey',operation_key,'actorId',actor_id::text,'command',command,"
            "'requestHash',request_hash,'status',status,'response',response)), '[]'::json) "
            "FROM epilaniya_command_receipts WHERE network_id=" + network_id +
            " AND operation_key='" + key + "'"))
        if len(rows) > 1:
            raise ValueError("DUPLICATE_PRODUCT_COMMAND_RECEIPT")
        return rows[0] if rows else None

    def command(self, code: str, key: str, body: dict) -> dict:
        data = json.dumps({"operationKey": key, "request": body},
                          ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.configuration['domain_port']}/v1/actions/{code}",
            data=data, method="POST", headers={"Authorization": "Bearer " + self.token,
                                               "Content-Type": "application/json",
                                               "Accept": "application/json"})
        try:
            response = urllib.request.urlopen(request, timeout=130)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return json.load(response)


def _attachment(adapter: Any, body: bytes, name: str, expected_sha: str) -> dict:
    if _sha(body) != expected_sha:
        raise ValueError("ATTACHMENT_SOURCE_CHANGED")
    attachment_id, checksum = adapter.upload(body, name)
    if not ID_RE.fullmatch(str(attachment_id)) or checksum != expected_sha:
        raise ValueError("ATTACHMENT_UPLOAD_MISMATCH")
    return {"id": str(attachment_id), "sha256": checksum}


def _run_apply(bundle: dict, adapter: Any, state_path: Path) -> dict:
    _private_directory(state_path.parent)
    lock_path = state_path.with_name(state_path.name + ".lock")
    if lock_path.is_symlink():
        raise ValueError("LOCK_SYMLINK_FORBIDDEN")
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        _private_path(lock_path)
        actor_id = adapter.actor_id()
        if not ID_RE.fullmatch(actor_id):
            raise ValueError("MIGRATION_ACTOR_INVALID")
        context = _state_context(bundle, actor_id)
        live = check_live(bundle, adapter.snapshot(context["networkId"]))
        if state_path.exists():
            _private_path(state_path)
            state = json.loads(state_path.read_bytes())
            _validate_state(state, context)
        else:
            if live["mapped"]:
                raise ValueError("UNLEDGERED_PRODUCT_MAPPINGS_PRESENT")
            state = {**context, "packets": {}}
            save_state(state_path, state)
        if "backup" not in state:
            reference = adapter.backup()
            canonical_reference, checksums = verify_backup(reference)
            state["backup"] = {"reference": canonical_reference,
                               "sha256": checksums}
            save_state(state_path, state)
        else:
            canonical_reference, _ = verify_backup(
                state["backup"]["reference"], state["backup"]["sha256"])
            if canonical_reference != state["backup"]["reference"]:
                raise ValueError("SAVED_BACKUP_REFERENCE_DRIFT")
        if "sourceAttachment" not in state:
            state["sourceAttachment"] = _attachment(
                adapter, bundle["sourcePath"].read_bytes(),
                f"yclients-products-{bundle['manifest']['sourceTenant']}.xls",
                bundle["sourceSha256"])
            save_state(state_path, state)
        elif state["sourceAttachment"].get("sha256") != bundle["sourceSha256"] or \
                not ID_RE.fullmatch(str(state["sourceAttachment"].get("id", ""))):
            raise ValueError("SAVED_SOURCE_ATTACHMENT_DRIFT")
        for index, batch in enumerate(bundle["batches"], 1):
            info, rows = batch["entry"], batch["records"]
            name = info["name"]
            entry = state["packets"].get(name)
            if entry is None:
                entry = {"sha256": info["sha256"], "count": len(rows)}
                state["packets"][name] = entry
                save_state(state_path, state)
            elif entry.get("sha256") != info["sha256"] or entry.get("count") != len(rows):
                raise ValueError("SAVED_PRODUCT_PACKET_DRIFT")
            live = check_live(bundle, adapter.snapshot(context["networkId"]))
            mapped_here = {row["externalId"] for row in rows} & live["mappedIds"]
            if mapped_here and "apply" not in entry:
                raise ValueError("UNLEDGERED_PRODUCT_PACKET_MAPPING")
            if entry.get("verified") and ("preview" not in entry or
                                          "apply" not in entry or
                                          "packetAttachment" not in entry):
                raise ValueError("VERIFIED_PACKET_WITHOUT_COMMAND")
            if "packetAttachment" not in entry:
                entry["packetAttachment"] = _attachment(
                    adapter, batch["body"], name, info["sha256"])
                save_state(state_path, state)
            elif (entry["packetAttachment"].get("sha256") != info["sha256"] or
                  not ID_RE.fullmatch(str(entry["packetAttachment"].get("id", "")))):
                raise ValueError("SAVED_PACKET_ATTACHMENT_DRIFT")
            source_file = state["sourceAttachment"]
            packet_file = entry["packetAttachment"]
            request = {"networkId": context["networkId"], "mode": "preview",
                       "sourceSystem": prepared.SOURCE_SYSTEM,
                       "sourceTenant": bundle["manifest"]["sourceTenant"],
                       "sourceFileIds": [source_file["id"], packet_file["id"]],
                       "checksums": {source_file["id"]: source_file["sha256"],
                                     packet_file["id"]: packet_file["sha256"]},
                       "mappingVersion": bundle["manifest"]["mappingVersion"],
                       "records": rows}
            key_base = (f"yclients:products:{bundle['manifest']['sourceTenant']}:"
                        f"{bundle['manifestSha256'][:24]}:{index:03}")
            preview = _journal(entry, "preview", _envelope(key_base + ":preview", request),
                               state, state_path)
            if entry.get("verified"):
                previous = _receipt_result(
                    adapter.receipt(context["networkId"],
                                    preview["envelope"]["operationKey"]),
                    preview["envelope"], actor_id)
                if (previous is None or previous.get("issues") != [] or
                        previous.get("counts") != {"retail_items": len(rows)} or
                        not SHA_RE.fullmatch(str(previous.get("previewHash", "")))):
                    raise ValueError("VERIFIED_PACKET_PREVIEW_RECEIPT_INVALID")
                expected_apply = {**request, "mode": "apply", "confirm": True,
                                  "previewHash": previous["previewHash"],
                                  "backupReference": state["backup"]["reference"]}
                applied = _journal(entry, "apply",
                                   _envelope(key_base + ":apply", expected_apply),
                                   state, state_path)
                prior = _receipt_result(
                    adapter.receipt(context["networkId"],
                                    applied["envelope"]["operationKey"]),
                    applied["envelope"], actor_id)
                if (prior is None or prior.get("issues") != [] or
                        prior.get("counts") != {"retail_items": len(rows)} or
                        prior.get("previewHash") != previous["previewHash"] or
                        type(prior.get("inserted")) is not int or
                        type(prior.get("skipped")) is not int or
                        prior["inserted"] + prior["skipped"] != len(rows) or
                        len(mapped_here) != len(rows)):
                    raise ValueError("VERIFIED_PRODUCT_READBACK_CHANGED")
                continue
            def fresh_packet_check() -> None:
                fresh = check_live(bundle, adapter.snapshot(context["networkId"]))
                if ({row["externalId"] for row in rows} & fresh["mappedIds"]) and \
                        "apply" not in entry:
                    raise ValueError("UNLEDGERED_PRODUCT_PACKET_MAPPING")

            fresh_packet_check()
            preview_result = execute(adapter, state, state_path, preview,
                                     fresh_packet_check)
            if (preview_result.get("issues") != [] or
                    preview_result.get("counts") != {"retail_items": len(rows)} or
                    ("apply" not in entry and
                     preview_result.get("skipped") != len(mapped_here)) or
                    not SHA_RE.fullmatch(str(preview_result.get("previewHash", "")))):
                raise ValueError("WF27_PRODUCT_PREVIEW_NOT_CLEAN")
            apply_request = {**request, "mode": "apply", "confirm": True,
                             "previewHash": preview_result["previewHash"],
                             "backupReference": state["backup"]["reference"]}
            applied = _journal(entry, "apply", _envelope(key_base + ":apply", apply_request),
                               state, state_path)
            fresh_packet_check()
            result = execute(adapter, state, state_path, applied,
                             fresh_packet_check)
            if (result.get("issues") != [] or
                    result.get("counts") != {"retail_items": len(rows)} or
                    result.get("previewHash") != preview_result["previewHash"] or
                    type(result.get("inserted")) is not int or
                    type(result.get("skipped")) is not int or
                    result["inserted"] + result["skipped"] != len(rows)):
                raise ValueError("WF27_PRODUCT_APPLY_NOT_CLEAN")
            readback = check_live(bundle, adapter.snapshot(context["networkId"]))
            if not {row["externalId"] for row in rows}.issubset(readback["mappedIds"]):
                raise ValueError("WF27_PRODUCT_PACKET_READBACK_INCOMPLETE")
            entry["verified"] = True
            save_state(state_path, state)
        final = check_live(bundle, adapter.snapshot(context["networkId"]), require_all=True)
        return {"mode": "apply", "verifiedRows": final["mapped"],
                "packetCount": len(bundle["batches"]), "networkId": context["networkId"],
                "sourceFileSha256": bundle["sourceSha256"],
                "manifestSha256": bundle["manifestSha256"]}
    finally:
        os.close(lock_fd)


def run(manifest_path: Path, source_path: Path, state_path: Path, *, apply: bool = False,
        adapter: Any | None = None, manifest_sha256: str = REVIEWED_MANIFEST_SHA256,
        source_sha256: str = prepared.SOURCE_SHA256,
        packet_rows: tuple[int, ...] = EXPECTED_PACKET_ROWS,
        price_total_minor: int = EXPECTED_PRICE_TOTAL_MINOR) -> dict:
    bundle = load_bundle(manifest_path, source_path,
                         manifest_sha256=manifest_sha256, source_sha256=source_sha256,
                         packet_rows=packet_rows, price_total_minor=price_total_minor)
    if (apply and ROOT.resolve() != Path("/srv/epilaniya") and
            (adapter is None or isinstance(adapter, LiveAdapter))):
        raise ValueError("APPLY_REQUIRES_CRM_HOST_CHECKOUT")
    adapter = adapter or LiveAdapter()
    if apply:
        return _run_apply(bundle, adapter, state_path)
    live = check_live(bundle, adapter.snapshot(bundle["manifest"]["networkId"]))
    return {"mode": "inspect", "plannedRows": live["planned"],
            "alreadyMappedExactRows": live["mapped"],
            "otherRetailItems": live["otherRetailItems"],
            "packetCount": len(bundle["batches"]),
            "sourceTenant": bundle["manifest"]["sourceTenant"],
            "networkId": bundle["manifest"]["networkId"],
            "targetBranchId": bundle["manifest"]["targetBranchId"],
            "sourceFileSha256": bundle["sourceSha256"],
            "manifestSha256": bundle["manifestSha256"]}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path,
                        default=ROOT / ".runtime/yclients-products-20260926/manifest.json")
    parser.add_argument("--source-xls", type=Path, required=True)
    parser.add_argument("--state", type=Path,
                        default=ROOT / ".runtime/yclients-products-20260926/run-ledger.json")
    parser.add_argument("--manifest-sha256", default=REVIEWED_MANIFEST_SHA256,
                        help="pinned SHA-256 of the reviewed manifest")
    parser.add_argument("--source-sha256", default=prepared.SOURCE_SHA256,
                        help="pinned SHA-256 of the original XLS")
    parser.add_argument("--packet-rows", default=",".join(map(str, EXPECTED_PACKET_ROWS)),
                        help="reviewed per-packet row counts, e.g. 250,90")
    parser.add_argument("--price-total-minor", type=int,
                        default=EXPECTED_PRICE_TOTAL_MINOR,
                        help="reviewed sum of source list prices in kopeks")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--inspect", action="store_true", help="read-only default")
    mode.add_argument("--apply", action="store_true", help="submit native WF-27 on CRM host")
    args = parser.parse_args()
    if args.apply and ROOT.resolve() != Path("/srv/epilaniya"):
        raise ValueError("APPLY_REQUIRES_CRM_HOST_CHECKOUT")
    if not re.fullmatch(r"[1-9][0-9]*(,[1-9][0-9]*)*", args.packet_rows):
        raise ValueError("EXPECTED_PACKET_ROWS_INVALID")
    packet_rows = tuple(map(int, args.packet_rows.split(",")))
    print(json.dumps(run(args.manifest, args.source_xls, args.state,
                         apply=args.apply, manifest_sha256=args.manifest_sha256,
                         source_sha256=args.source_sha256,
                         packet_rows=packet_rows,
                         price_total_minor=args.price_total_minor),
                     ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
