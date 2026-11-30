#!/usr/bin/env python3
"""Inspect or resume three pinned YCLIENTS source-visit batches through WF-27.

The default inspection is read-only. Application is restricted to the CRM host,
requires a verified backup, and creates only ``legacy_visits`` through WF-27.
Each exact command is fsynced to a private ledger before it can be submitted.
The XLS is pinned by SHA-256, not reparsed cell-by-cell here; reviewed offline
staging establishes that XLS-to-packet provenance boundary.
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
import subprocess
import sys
import tarfile
import tempfile
from typing import Any, Callable
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

NETWORK_ID = "515236727552475137"
NETWORK_CODE = "EPILANIYA_MIGRATION_20260925"
CATALOG_TENANT = "epilaniya-catalog-20260925"
BRANCHES = {"1039752": "8000000000000001344",
            "641454": "8000000000000001335",
            "705004": "8000000000000001338"}
EXPECTED_ROWS = {"1039752": 2976, "641454": 5000, "705004": 5000}
REVIEWED_SHA256 = {
    "1039752": {
        "source": "8d8911e8fc695b0f35e2794fb143e5b75ba9d0e9d58f0066dbc8ef7b8ef74f6b",
        "manifest": "dda27a771dbb866a7d92f93e1fd933d897e6a507ca5a6c98e4cbd609e32f17c3",
    },
    "641454": {
        "source": "dceeabf4eadd3e960bf9cfbffce9c627dfdedd8f2760ecf3f1ffca3474de76d7",
        "manifest": "83b83a75567c3f169db3f14a68433916df377a66e5f3bd561ea54417a4f83feb",
    },
    "705004": {
        "source": "bfb19e43fc95e6405d18576ad73bb6764dcc8f256314271ac3e0ef4c8293fee8",
        "manifest": "7436f4a7848af04c7ff494da4d417c4814e414902eb4efa7da8b3ad55d4e2ba7",
    },
}
STATE_FORMAT = "epilaniya.yclients-multibranch-visits-wf27-runner.v1"
PACKET_FORMAT = "epilaniya.legacy-visit-wf27-packets.v1"
FACTS = ("visits", "reservations", "scheduled_actions", "sales", "money_movements")
SHA_RE = re.compile(r"[a-f0-9]{64}\Z")
ID_RE = re.compile(r"[1-9][0-9]*\Z")
KEY_RE = re.compile(r"[A-Za-z0-9:._-]{8,200}\Z")
DATA_FIELDS = frozenset(("branch_id", "source_key", "source_file_sha256",
                         "source_row_start", "source_row_end", "content_hash",
                         "logical_candidate_key", "starts_at_local",
                         "visit_date_local", "employee_name", "client_name",
                         "status", "services_json", "source_visit_json",
                         "client_source_key", "review_state"))


def json_bytes(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def digest(value: Any) -> str:
    return hashlib.sha256(json_bytes(value)).hexdigest()


def sha(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


def _unique_pairs(pairs: list[tuple[str, Any]]) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("DUPLICATE_JSON_KEY")
        result[key] = value
    return result


def _json(body: bytes) -> Any:
    return json.loads(body, object_pairs_hook=_unique_pairs)


def _private_file(path: Path) -> None:
    if (path.is_symlink() or not path.is_file() or
            stat.S_IMODE(path.stat().st_mode) & 0o077):
        raise ValueError("PRIVATE_FILE_REQUIRED")


def _private_dir(path: Path, *, create: bool = False) -> None:
    if create:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if (path.is_symlink() or not path.is_dir() or
            stat.S_IMODE(path.stat().st_mode) & 0o077):
        raise ValueError("PRIVATE_DIRECTORY_REQUIRED")


def load_bundle(manifest_path: Path, source_path: Path, *, tenant: str,
                manifest_sha256: str, source_sha256: str,
                expected_rows: int) -> dict:
    """Validate every reviewed byte, row identity and tenant/branch boundary."""
    if (tenant not in BRANCHES or expected_rows != EXPECTED_ROWS[tenant] or
            not SHA_RE.fullmatch(manifest_sha256) or
            not SHA_RE.fullmatch(source_sha256)):
        raise ValueError("PINNED_SOURCE_CONTEXT_INVALID")
    if source_sha256 != REVIEWED_SHA256[tenant]["source"]:
        raise ValueError("REVIEWED_SOURCE_SHA256_MISMATCH")
    if manifest_sha256 != REVIEWED_SHA256[tenant]["manifest"]:
        raise ValueError("REVIEWED_MANIFEST_SHA256_MISMATCH")
    _private_dir(manifest_path.parent)
    _private_dir(source_path.parent)
    _private_file(manifest_path)
    _private_file(source_path)
    raw_manifest = manifest_path.read_bytes()
    if sha(raw_manifest) != manifest_sha256:
        raise ValueError("MANIFEST_SHA256_MISMATCH")
    manifest = _json(raw_manifest)
    if (not isinstance(manifest, dict) or
            set(manifest) != {"format", "sourceSystem", "sourceTenant",
                              "targetBranchId", "sourceFileSha256",
                              "visitCount", "packets"} or
            manifest["format"] != PACKET_FORMAT or
            manifest["sourceSystem"] != "yclients" or
            manifest["sourceTenant"] != tenant or
            manifest["targetBranchId"] != BRANCHES[tenant] or
            manifest["sourceFileSha256"] != source_sha256 or
            manifest["visitCount"] != expected_rows):
        raise ValueError("MANIFEST_CONTEXT_INVALID")
    if source_path.stat().st_size > 32 * 1024 * 1024 or sha(source_path.read_bytes()) != source_sha256:
        raise ValueError("SOURCE_XLS_SHA256_MISMATCH")
    entries = manifest["packets"]
    if not isinstance(entries, list) or not entries or len(entries) > expected_rows:
        raise ValueError("PACKET_INVENTORY_INVALID")
    batches, records, seen_keys, seen_candidates = [], [], set(), set()
    occurrences: Counter[str] = Counter()
    next_excel_row = 3
    for index, entry in enumerate(entries, 1):
        name = f"legacy-visits-{index:03}.json"
        if (not isinstance(entry, dict) or
                set(entry) != {"name", "count", "bytes", "sha256"} or
                entry["name"] != name or type(entry["count"]) is not int or
                not 1 <= entry["count"] <= 250 or
                type(entry["bytes"]) is not int or
                not 1 <= entry["bytes"] <= 900_001 or
                not isinstance(entry["sha256"], str) or
                not SHA_RE.fullmatch(entry["sha256"])):
            raise ValueError("PACKET_INVENTORY_INVALID")
        packet_path = manifest_path.parent / name
        _private_file(packet_path)
        body = packet_path.read_bytes()
        if len(body) != entry["bytes"] or sha(body) != entry["sha256"]:
            raise ValueError("PACKET_SHA256_MISMATCH")
        rows = _json(body)
        if not isinstance(rows, list) or len(rows) != entry["count"]:
            raise ValueError("PACKET_ROW_COUNT_MISMATCH")
        for row in rows:
            if (not isinstance(row, dict) or set(row) != {"module", "externalId", "data"}
                    or row["module"] != "legacy_visits" or
                    not isinstance(row["data"], dict) or
                    set(row["data"]) != DATA_FIELDS):
                raise ValueError("VISIT_PACKET_ROW_INVALID")
            data, key = row["data"], row["externalId"]
            if (not isinstance(key, str) or not SHA_RE.fullmatch(key) or
                    key in seen_keys or data["source_key"] != key or
                    data["branch_id"] != BRANCHES[tenant] or
                    data["source_file_sha256"] != source_sha256 or
                    not all(isinstance(data[field], str) and SHA_RE.fullmatch(data[field])
                            for field in ("content_hash", "logical_candidate_key")) or
                    not isinstance(data["source_row_start"], str) or
                    not isinstance(data["source_row_end"], str) or
                    not data["source_row_start"].isdigit() or
                    not data["source_row_end"].isdigit()):
                raise ValueError("VISIT_PACKET_IDENTITY_INVALID")
            first, last = int(data["source_row_start"]), int(data["source_row_end"])
            if first != next_excel_row or last < first:
                raise ValueError("VISIT_SOURCE_ROW_SEQUENCE_INVALID")
            next_excel_row = last + 1
            if key != digest(["yclients-xls-v1", "visit", tenant, source_sha256, first]):
                raise ValueError("VISIT_SOURCE_KEY_INVALID")
            raw, services = data["source_visit_json"], data["services_json"]
            if (not isinstance(raw, dict) or not isinstance(services, list) or
                    not all(isinstance(service, dict) for service in services)):
                raise ValueError("VISIT_SOURCE_PAYLOAD_INVALID")
            content_hash = digest([raw, [{k: v for k, v in service.items()
                                         if k != "excelRow"} for service in services]])
            if data["content_hash"] != content_hash:
                raise ValueError("VISIT_CONTENT_HASH_INVALID")
            occurrences[content_hash] += 1
            candidate = digest(["yclients-visit-candidate-v1", tenant,
                                content_hash, occurrences[content_hash]])
            if data["logical_candidate_key"] != candidate or candidate in seen_candidates:
                raise ValueError("VISIT_CANDIDATE_KEY_INVALID")
            seen_candidates.add(candidate)
            if (not isinstance(raw.get("starts_at_local"), str) or
                    data["starts_at_local"] != raw["starts_at_local"].replace(" ", "T") or
                    data["visit_date_local"] != data["starts_at_local"][:10] or
                    any(data[field] != raw.get(field) for field in
                        ("employee_name", "client_name", "status")) or
                    data["review_state"] not in ("client_candidate", "needs_review") or
                    (data["review_state"] == "client_candidate") !=
                    bool(data["client_source_key"]) or
                    (data["client_source_key"] is not None and
                     (not isinstance(data["client_source_key"], str) or
                      not SHA_RE.fullmatch(data["client_source_key"])))):
                raise ValueError("VISIT_SOURCE_FIELDS_INVALID")
            seen_keys.add(key)
        records.extend(rows)
        batches.append({"entry": entry, "records": rows, "body": body})
    if len(records) != expected_rows:
        raise ValueError("VISIT_TOTAL_MISMATCH")
    return {"manifest": manifest, "manifestSha256": manifest_sha256,
            "sourceSha256": source_sha256, "sourcePath": source_path,
            "records": records, "batches": batches}


def _value(row: dict, field: str) -> Any:
    values = row.get("values", {}).get(field, [])
    return values[0] if isinstance(values, list) and len(values) == 1 else None


def _bool(value: Any) -> bool | None:
    if value in (True, "true", "1", 1):
        return True
    if value in (False, "false", "0", 0):
        return False
    return None


def _same_field(actual: Any, expected: Any) -> bool:
    if expected is None or expected == "":
        return actual is None or actual == ""
    if isinstance(expected, (list, dict)):
        try:
            return (json.loads(actual) if isinstance(actual, str) else actual) == expected
        except (ValueError, TypeError):
            return False
    return str(actual) == str(expected)


def _exact_visit(item: dict, actual: dict) -> bool:
    return (_value(actual, "network_id") == NETWORK_ID and
            all(_same_field(_value(actual, field), expected)
                for field, expected in item["data"].items()))


def check_live(bundle: dict, snapshot: dict, *, require_all: bool = False) -> dict:
    """Reject changed, cross-tenant and unlinked records before any command."""
    tenant = bundle["manifest"]["sourceTenant"]
    branch_id = BRANCHES[tenant]
    if set(snapshot) != {"networks", "branches", "legacy_visits", "external_ids", *FACTS}:
        raise ValueError("LIVE_SNAPSHOT_INCOMPLETE")
    networks = [row for row in snapshot["networks"] if row.get("id") == NETWORK_ID]
    if (len(networks) != 1 or _value(networks[0], "code") != NETWORK_CODE or
            _bool(_value(networks[0], "active")) is not True):
        raise ValueError("WORKING_NETWORK_INVALID")
    branches = [row for row in snapshot["branches"] if row.get("id") == branch_id]
    if (len(branches) != 1 or _value(branches[0], "network_id") != NETWORK_ID or
            _value(branches[0], "code") != f"YC-{tenant}" or
            _bool(_value(branches[0], "active")) is not True):
        raise ValueError("WORKING_BRANCH_INVALID")
    branch_links = [row for row in snapshot["external_ids"] if
                    _value(row, "source_system") == "yclients" and
                    _value(row, "entity_kind") == "branches" and
                    _value(row, "external_id") == tenant]
    if (len(branch_links) != 1 or
            _value(branch_links[0], "source_tenant") != CATALOG_TENANT or
            _value(branch_links[0], "target_module") != "branches" or
            _value(branch_links[0], "target_record_id") != branch_id):
        raise ValueError("WORKING_BRANCH_MAPPING_INVALID")
    wanted = {row["externalId"]: row for row in bundle["records"]}
    visits = snapshot["legacy_visits"]
    by_id = {row.get("id"): row for row in visits}
    if len(by_id) != len(visits):
        raise ValueError("LIVE_VISIT_SNAPSHOT_INVALID")
    by_source: dict[str, list[dict]] = {}
    by_candidate: dict[tuple[str, str], list[dict]] = {}
    for row in visits:
        if _value(row, "network_id") != NETWORK_ID:
            raise ValueError("LIVE_VISIT_SNAPSHOT_INVALID")
        by_source.setdefault(str(_value(row, "source_key")), []).append(row)
        by_candidate.setdefault((str(_value(row, "branch_id")),
                                 str(_value(row, "logical_candidate_key"))), []).append(row)
    links: dict[str, dict] = {}
    by_target: dict[str, list[dict]] = {}
    for link in snapshot["external_ids"]:
        key = _value(link, "external_id")
        if _value(link, "target_module") == "legacy_visits":
            by_target.setdefault(str(_value(link, "target_record_id")), []).append(link)
        if (_value(link, "source_system") == "yclients" and
                _value(link, "source_tenant") == tenant and
                _value(link, "entity_kind") == "legacy_visits" and
                key not in wanted):
            raise ValueError("UNEXPECTED_TENANT_VISIT_MAPPING")
        if _value(link, "entity_kind") != "legacy_visits" or key not in wanted:
            continue
        if (key in links or _value(link, "source_system") != "yclients" or
                _value(link, "source_tenant") != tenant or
                _value(link, "target_module") != "legacy_visits"):
            raise ValueError("VISIT_FOREIGN_OR_DUPLICATE_MAPPING")
        links[key] = link
    mapped = set()
    for key, item in wanted.items():
        source_matches = by_source.get(key, [])
        candidate_matches = by_candidate.get((branch_id,
                                              item["data"]["logical_candidate_key"]), [])
        link = links.get(key)
        if len(source_matches) > 1 or len(candidate_matches) > 1:
            raise ValueError("VISIT_NATURAL_KEY_COLLISION")
        if link is None:
            if source_matches or candidate_matches:
                raise ValueError("VISIT_UNLINKED_RECORD_COLLISION")
            continue
        record = by_id.get(_value(link, "target_record_id"))
        target_refs = by_target.get(str(_value(link, "target_record_id")), [])
        if (not record or source_matches != [record] or
                candidate_matches != [record] or target_refs != [link] or
                not _exact_visit(item, record)):
            raise ValueError("VISIT_MAPPING_CHANGED")
        mapped.add(key)
    if require_all and len(mapped) != len(wanted):
        raise ValueError("VISIT_READBACK_INCOMPLETE")
    fact_counts = {}
    for handle in FACTS:
        rows = snapshot[handle]
        if any(_value(row, "network_id") != NETWORK_ID for row in rows):
            raise ValueError("BUSINESS_FACT_SNAPSHOT_INVALID")
        fact_counts[handle] = len(rows)
    return {"planned": len(wanted), "mapped": len(mapped),
            "mappedIds": mapped, "factCounts": fact_counts}


def save_state(path: Path, state: dict) -> None:
    _private_dir(path.parent, create=True)
    if path.exists() or path.is_symlink():
        _private_file(path)
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    temporary = Path(name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(json_bytes(state) + b"\n")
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
    if folder.parent != backup_root:
        raise ValueError("BACKUP_REFERENCE_INVALID")
    _private_dir(folder)
    result = {}
    for name in ("database.dump", "runtime-private.tar.gz"):
        file = folder / name
        _private_file(file)
        if file.stat().st_size == 0:
            raise ValueError("BACKUP_FILE_INVALID")
        result[name] = sha(file.read_bytes())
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


def _command_bytes(key: str, request: dict) -> bytes:
    body = json.dumps({"operationKey": key, "request": request},
                      ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(body) > 1024 * 1024:
        raise ValueError("WF27_REQUEST_EXCEEDS_1MIB")
    return body


def envelope(key: str, request: dict) -> dict:
    if not KEY_RE.fullmatch(key):
        raise ValueError("WF27_OPERATION_KEY_INVALID")
    _command_bytes(key, request)
    return {"code": "WF-27", "operationKey": key, "request": request,
            "requestHash": digest({"code": "WF-27", "request": request})}


def receipt_state(receipt: dict | None, command: dict, actor_id: str
                  ) -> tuple[str, dict | None]:
    if receipt is None:
        return "missing", None
    if (receipt.get("operationKey") != command["operationKey"] or
            receipt.get("actorId") != actor_id or receipt.get("command") != "WF-27" or
            receipt.get("requestHash") != command["requestHash"]):
        raise ValueError("WF27_RECEIPT_CONFLICT")
    response = receipt.get("response")
    if (receipt.get("status") == 409 and isinstance(response, dict) and
            response.get("ok") is False and
            isinstance(response.get("error"), dict) and
            response["error"].get("code") == "CONCURRENT_UPDATE"):
        return "concurrent_update", None
    if (receipt.get("status") != 200 or not isinstance(response, dict) or
            response.get("ok") is not True or
            not isinstance(response.get("result"), dict)):
        raise ValueError("WF27_COMMAND_REJECTED")
    return "success", response["result"]


def journal(entry: dict, phase: str, command: dict,
            state: dict, path: Path) -> dict:
    if phase not in entry:
        entry[phase] = {"envelope": command, "attempts": 0}
        save_state(path, state)
    elif entry[phase].get("envelope") != command:
        raise ValueError("WF27_SAVED_ENVELOPE_DRIFT")
    return entry[phase]


def execute(adapter: Any, state: dict, path: Path, phase: dict,
            live_recheck: Callable[[], None]) -> dict:
    command = phase["envelope"]

    def read_receipt() -> tuple[str, dict | None]:
        return receipt_state(adapter.receipt(state["networkId"],
                                             command["operationKey"]),
                             command, state["actorId"])

    def post_exact() -> None:
        phase["attempts"] += 1
        save_state(path, state)
        try:
            adapter.command(command["code"], command["operationKey"], command["request"])
        except Exception as exc:
            phase["lastTransportError"] = type(exc).__name__
            save_state(path, state)
            raise RuntimeError("WF27_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE") from exc

    status, result = read_receipt()
    if status == "success":
        return result
    if status == "missing":
        post_exact()
        status, result = read_receipt()
        if status == "success":
            return result
    if status == "concurrent_update":
        retries = phase.get("concurrentUpdateRetries", 0)
        if type(retries) is not int or retries < 0 or retries >= 1:
            raise ValueError("WF27_CONCURRENT_UPDATE_REVIEW_REQUIRED")
        live_recheck()
        phase["concurrentUpdateRetries"] = retries + 1
        save_state(path, state)
        post_exact()
        status, result = read_receipt()
        if status == "success":
            return result
    if status == "missing":
        raise RuntimeError("WF27_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE")
    raise ValueError("WF27_CONCURRENT_UPDATE_REVIEW_REQUIRED")


class LiveAdapter:
    def __init__(self) -> None:
        from scripts.config.common import config, read_json
        self.configuration = config()
        self.token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]

    def actor_id(self) -> str:
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.configuration['domain_port']}/v1/me",
            headers={"Authorization": "Bearer " + self.token,
                     "Accept": "application/json"})
        with urllib.request.urlopen(request, timeout=30) as response:
            actor_id = str(json.load(response).get("userId", ""))
        if not ID_RE.fullmatch(actor_id):
            raise ValueError("MIGRATION_ACTOR_INVALID")
        return actor_id

    def snapshot(self, network_id: str) -> dict:
        from scripts.migration.yclients.live_catalog import in_network, records
        return {"networks": [row for row in records("networks") if row["id"] == network_id],
                **{handle: in_network(handle, network_id) for handle in
                   ("branches", "legacy_visits", "external_ids", *FACTS)}}

    def backup(self) -> str:
        from scripts.migration.yclients.live_catalog import backup
        return backup()

    def upload(self, body: bytes, name: str) -> tuple[str, str]:
        from scripts.migration.yclients.live_catalog import upload
        return upload(body, name)

    def receipt(self, network_id: str, key: str) -> dict | None:
        from scripts.config.common import query
        if not ID_RE.fullmatch(network_id) or not KEY_RE.fullmatch(key):
            raise ValueError("WF27_RECEIPT_QUERY_INVALID")
        rows = json.loads(query(
            "SELECT coalesce(json_agg(json_build_object("
            "'operationKey',operation_key,'actorId',actor_id::text,'command',command,"
            "'requestHash',request_hash,'status',status,'response',response)), '[]'::json) "
            "FROM epilaniya_command_receipts WHERE network_id=" + network_id +
            " AND operation_key='" + key + "'"))
        if len(rows) > 1:
            raise ValueError("DUPLICATE_WF27_RECEIPT")
        return rows[0] if rows else None

    def command(self, code: str, key: str, request: dict) -> dict:
        if code != "WF-27":
            raise ValueError("WF27_COMMAND_ONLY")
        body = _command_bytes(key, request)
        call = urllib.request.Request(
            f"http://127.0.0.1:{self.configuration['domain_port']}/v1/actions/WF-27",
            data=body, method="POST",
            headers={"Authorization": "Bearer " + self.token,
                     "Content-Type": "application/json", "Accept": "application/json"})
        try:
            response = urllib.request.urlopen(call, timeout=130)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return json.load(response)


def _attachment(adapter: Any, body: bytes, name: str, expected_sha: str) -> dict:
    if sha(body) != expected_sha:
        raise ValueError("ATTACHMENT_SOURCE_CHANGED")
    attachment_id, checksum = adapter.upload(body, name)
    if not ID_RE.fullmatch(str(attachment_id)) or checksum != expected_sha:
        raise ValueError("ATTACHMENT_UPLOAD_MISMATCH")
    return {"id": str(attachment_id), "sha256": checksum}


def _context(bundle: dict, actor_id: str) -> dict:
    tenant = bundle["manifest"]["sourceTenant"]
    return {"format": STATE_FORMAT, "manifestSha256": bundle["manifestSha256"],
            "sourceSha256": bundle["sourceSha256"], "sourceTenant": tenant,
            "sourcePath": str(bundle["sourcePath"].resolve()),
            "networkId": NETWORK_ID, "targetBranchId": BRANCHES[tenant],
            "expectedRows": EXPECTED_ROWS[tenant], "actorId": actor_id}


def _verified_result(result: dict | None, count: int, *,
                     preview_hash: str | None = None, apply: bool = False) -> bool:
    if (not isinstance(result, dict) or result.get("issues") != [] or
            result.get("counts") != {"legacy_visits": count} or
            not SHA_RE.fullmatch(str(result.get("previewHash", "")))):
        return False
    if preview_hash is not None and result["previewHash"] != preview_hash:
        return False
    if apply:
        return (type(result.get("inserted")) is int and
                type(result.get("skipped")) is int and
                result["inserted"] >= 0 and result["skipped"] >= 0 and
                result["inserted"] + result["skipped"] == count)
    return True


def _crm_host() -> bool:
    return ROOT.resolve() == Path("/srv/epilaniya")


def _run_apply(bundle: dict, adapter: Any, state_path: Path) -> dict:
    _private_dir(state_path.parent.parent, create=True)
    _private_dir(state_path.parent, create=True)
    lock_path = state_path.with_name(state_path.name + ".lock")
    if lock_path.is_symlink():
        raise ValueError("LOCK_SYMLINK_FORBIDDEN")
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        _private_file(lock_path)
        actor_id = adapter.actor_id()
        if not ID_RE.fullmatch(actor_id):
            raise ValueError("MIGRATION_ACTOR_INVALID")
        context = _context(bundle, actor_id)
        live = check_live(bundle, adapter.snapshot(NETWORK_ID))
        if state_path.exists():
            _private_file(state_path)
            state = _json(state_path.read_bytes())
            if (not isinstance(state, dict) or
                    any(state.get(key) != value for key, value in context.items()) or
                    not isinstance(state.get("packets"), dict)):
                raise ValueError("WF27_LEDGER_CONTEXT_DRIFT")
        else:
            if live["mapped"]:
                raise ValueError("UNLEDGERED_VISIT_MAPPINGS_PRESENT")
            state = {**context, "factsBefore": live["factCounts"], "packets": {}}
            save_state(state_path, state)
        if state.get("factsBefore") != live["factCounts"]:
            raise ValueError("BUSINESS_FACT_COUNTS_CHANGED")
        inventory = {batch["entry"]["name"]: batch for batch in bundle["batches"]}
        if not set(state["packets"]).issubset(inventory):
            raise ValueError("WF27_LEDGER_PACKET_INVENTORY_DRIFT")
        for name, entry in state["packets"].items():
            info = inventory[name]["entry"]
            if (not isinstance(entry, dict) or entry.get("sha256") != info["sha256"] or
                    entry.get("count") != info["count"]):
                raise ValueError("WF27_LEDGER_PACKET_DRIFT")
        for batch in bundle["batches"]:
            name = batch["entry"]["name"]
            mapped_here = {row["externalId"] for row in batch["records"]} & live["mappedIds"]
            if mapped_here and "apply" not in state["packets"].get(name, {}):
                raise ValueError("UNLEDGERED_VISIT_PACKET_MAPPING")
        if "backup" not in state:
            reference, checksums = verify_backup(adapter.backup())
            state["backup"] = {"reference": reference, "sha256": checksums}
            save_state(state_path, state)
        else:
            reference, _ = verify_backup(state["backup"]["reference"],
                                         state["backup"]["sha256"])
            if reference != state["backup"]["reference"]:
                raise ValueError("SAVED_BACKUP_REFERENCE_DRIFT")
        if "sourceAttachment" not in state:
            state["sourceAttachment"] = _attachment(
                adapter, bundle["sourcePath"].read_bytes(),
                f"yclients-visits-{context['sourceTenant']}.xls", bundle["sourceSha256"])
            save_state(state_path, state)
        elif (state["sourceAttachment"].get("sha256") != bundle["sourceSha256"] or
              not ID_RE.fullmatch(str(state["sourceAttachment"].get("id", "")))):
            raise ValueError("SAVED_SOURCE_ATTACHMENT_DRIFT")
        for index, batch in enumerate(bundle["batches"], 1):
            info, rows = batch["entry"], batch["records"]
            name = info["name"]
            entry = state["packets"].get(name)
            if entry is None:
                entry = {"sha256": info["sha256"], "count": len(rows)}
                state["packets"][name] = entry
                save_state(state_path, state)
            if (entry.get("sha256") != info["sha256"] or
                    entry.get("count") != len(rows)):
                raise ValueError("SAVED_PACKET_DRIFT")
            live = check_live(bundle, adapter.snapshot(NETWORK_ID))
            if live["factCounts"] != state["factsBefore"]:
                raise ValueError("BUSINESS_FACT_COUNTS_CHANGED")
            keys = {row["externalId"] for row in rows}
            mapped_here = keys & live["mappedIds"]
            if mapped_here and "apply" not in entry:
                raise ValueError("UNLEDGERED_VISIT_PACKET_MAPPING")
            if "packetAttachment" not in entry:
                entry["packetAttachment"] = _attachment(adapter, batch["body"],
                                                          name, info["sha256"])
                save_state(state_path, state)
            elif (entry["packetAttachment"].get("sha256") != info["sha256"] or
                  not ID_RE.fullmatch(str(entry["packetAttachment"].get("id", "")))):
                raise ValueError("SAVED_PACKET_ATTACHMENT_DRIFT")
            source_file, packet_file = state["sourceAttachment"], entry["packetAttachment"]
            request = {"networkId": NETWORK_ID, "mode": "preview",
                       "sourceSystem": "yclients", "sourceTenant": context["sourceTenant"],
                       "sourceFileIds": [source_file["id"], packet_file["id"]],
                       "checksums": {source_file["id"]: source_file["sha256"],
                                     packet_file["id"]: packet_file["sha256"]},
                       "mappingVersion": f"yclients-visits-{context['sourceTenant']}-20260926-v1",
                       "records": rows}
            key_base = (f"yclients:visits:{context['sourceTenant']}:"
                        f"{bundle['manifestSha256'][:24]}:{index:03}")
            preview = journal(entry, "preview", envelope(key_base + ":preview", request),
                              state, state_path)

            def fresh_check() -> None:
                fresh = check_live(bundle, adapter.snapshot(NETWORK_ID))
                if fresh["factCounts"] != state["factsBefore"]:
                    raise ValueError("BUSINESS_FACT_COUNTS_CHANGED")
                if keys & fresh["mappedIds"] and "apply" not in entry:
                    raise ValueError("UNLEDGERED_VISIT_PACKET_MAPPING")

            fresh_check()
            if entry.get("verified"):
                if "apply" not in entry:
                    raise ValueError("VERIFIED_PACKET_WITHOUT_APPLY")
                preview_status, preview_result = receipt_state(
                    adapter.receipt(NETWORK_ID, preview["envelope"]["operationKey"]),
                    preview["envelope"], actor_id)
                if preview_status != "success" or not _verified_result(preview_result, len(rows)):
                    raise ValueError("VERIFIED_PACKET_PREVIEW_RECEIPT_INVALID")
                apply_request = {**request, "mode": "apply", "confirm": True,
                                 "previewHash": preview_result["previewHash"],
                                 "backupReference": state["backup"]["reference"]}
                applied = journal(entry, "apply", envelope(key_base + ":apply", apply_request),
                                  state, state_path)
                apply_status, apply_result = receipt_state(
                    adapter.receipt(NETWORK_ID, applied["envelope"]["operationKey"]),
                    applied["envelope"], actor_id)
                if (apply_status != "success" or
                        not _verified_result(apply_result, len(rows),
                                             preview_hash=preview_result["previewHash"],
                                             apply=True) or mapped_here != keys):
                    raise ValueError("VERIFIED_PACKET_READBACK_CHANGED")
                continue
            preview_result = execute(adapter, state, state_path, preview, fresh_check)
            if (not _verified_result(preview_result, len(rows)) or
                    ("apply" not in entry and preview_result.get("skipped") != len(mapped_here))):
                raise ValueError("WF27_PREVIEW_NOT_CLEAN")
            apply_request = {**request, "mode": "apply", "confirm": True,
                             "previewHash": preview_result["previewHash"],
                             "backupReference": state["backup"]["reference"]}
            applied = journal(entry, "apply", envelope(key_base + ":apply", apply_request),
                              state, state_path)
            fresh_check()
            result = execute(adapter, state, state_path, applied, fresh_check)
            if not _verified_result(result, len(rows),
                                    preview_hash=preview_result["previewHash"], apply=True):
                raise ValueError("WF27_APPLY_NOT_CLEAN")
            readback = check_live(bundle, adapter.snapshot(NETWORK_ID))
            if (readback["factCounts"] != state["factsBefore"] or
                    not keys.issubset(readback["mappedIds"])):
                raise ValueError("WF27_PACKET_READBACK_INCOMPLETE")
            entry["verified"] = True
            save_state(state_path, state)
        final = check_live(bundle, adapter.snapshot(NETWORK_ID), require_all=True)
        if final["factCounts"] != state["factsBefore"]:
            raise ValueError("BUSINESS_FACT_COUNTS_CHANGED")
        return {"mode": "apply", "verifiedRows": final["mapped"],
                "packetCount": len(bundle["batches"]), "sourceTenant": context["sourceTenant"],
                "networkId": NETWORK_ID, "manifestSha256": bundle["manifestSha256"],
                "sourceFileSha256": bundle["sourceSha256"],
                "businessFactCountsUnchanged": True}
    finally:
        os.close(lock_fd)


def run(manifest_path: Path, source_path: Path, *, tenant: str,
        manifest_sha256: str, source_sha256: str, expected_rows: int,
        apply: bool = False, state_path: Path | None = None,
        adapter: Any | None = None) -> dict:
    bundle = load_bundle(manifest_path, source_path, tenant=tenant,
                         manifest_sha256=manifest_sha256,
                         source_sha256=source_sha256, expected_rows=expected_rows)
    if apply and not _crm_host():
        raise ValueError("APPLY_REQUIRES_CRM_HOST_CHECKOUT")
    canonical_state = (ROOT / ".runtime/yclients-visits-multibranch-20260926" /
                       tenant / "run-ledger.json")
    if state_path is not None and state_path.absolute() != canonical_state.absolute():
        raise ValueError("WF27_LEDGER_PATH_NOT_CANONICAL")
    state_path = canonical_state
    if apply:
        return _run_apply(bundle, adapter or LiveAdapter(), state_path)
    # Source-only inspection is useful on the staging checkout; on the CRM host
    # the same default also validates a fresh read-only native snapshot.
    live = None
    if adapter is not None or _crm_host():
        live = check_live(bundle, (adapter or LiveAdapter()).snapshot(NETWORK_ID))
    return {"mode": "inspect", "sourceValidated": True, "sourceXlsReparsed": False,
            "liveChecked": live is not None,
            "plannedRows": len(bundle["records"]),
            "alreadyMappedExactRows": live["mapped"] if live else None,
            "packetCount": len(bundle["batches"]), "sourceTenant": tenant,
            "networkId": NETWORK_ID, "targetBranchId": BRANCHES[tenant],
            "sourceFileSha256": source_sha256, "manifestSha256": manifest_sha256}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tenant", required=True, choices=sorted(BRANCHES))
    parser.add_argument("--manifest", required=True, type=Path)
    parser.add_argument("--source-xls", required=True, type=Path)
    parser.add_argument("--manifest-sha256", required=True)
    parser.add_argument("--source-sha256", required=True)
    parser.add_argument("--expected-rows", required=True, type=int)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--inspect", action="store_true", help="read-only default")
    mode.add_argument("--apply", action="store_true", help="CRM host only")
    args = parser.parse_args()
    result = run(args.manifest, args.source_xls, tenant=args.tenant,
                 manifest_sha256=args.manifest_sha256,
                 source_sha256=args.source_sha256, expected_rows=args.expected_rows,
                 apply=args.apply)
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
