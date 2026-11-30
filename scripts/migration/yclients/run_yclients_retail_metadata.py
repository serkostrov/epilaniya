#!/usr/bin/env python3
"""Build or resume source-pinned WF-36 retail metadata packets.

Build/inspect only read CRM. --apply uses native /v1/actions/WF-36, with a
private fsynced ledger written before every POST. Unknown outcomes retain the
same actor, operation key, request body, attachment IDs and backup reference.
No cost, balances or stock movements are included in the packets.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from typing import Any

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from scripts.migration.yclients import prepare_yclients_products as products
from scripts.migration.yclients import prepare_yclients_product_metadata as projection
from scripts.migration.yclients import run_yclients_products as product_runner

REVIEWED_MANIFEST_SHA256 = "b1d81520fcdde5025020cafe26915707073acc48d5af43cedb9ef39e9a32fa6f"
PLAN_FORMAT = "epilaniya.yclients-retail-metadata-wf36-plan.v1"
LEDGER_FORMAT = "epilaniya.yclients-retail-metadata-wf36-ledger.v1"
NETWORK_ID = products.NETWORK_ID
NETWORK_CODE = "EPILANIYA_MIGRATION_20260925"
TENANTS = projection.TENANTS
ID = re.compile(r"[1-9][0-9]{0,18}\Z")
HASH = re.compile(r"[a-f0-9]{64}\Z")
KEY = re.compile(r"[A-Za-z0-9:._-]{8,200}\Z")
ROW_KEYS = {"retailItemId", "branchId", "sourceProductId", "sourceExcelRow",
            "metadataSha256", "expectedRevision"}


def canonical(value: Any) -> bytes:
    return products.json_bytes(value)


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def private_file(path: Path) -> None:
    if (path.is_symlink() or not path.is_file() or
            stat.S_IMODE(path.stat().st_mode) & 0o077):
        raise ValueError("WF36_PRIVATE_FILE_REQUIRED")


def private_dir(path: Path) -> None:
    if (path.is_symlink() or not path.is_dir() or
            stat.S_IMODE(path.stat().st_mode) & 0o077):
        raise ValueError("WF36_PRIVATE_DIRECTORY_REQUIRED")


def write_private(path: Path, body: bytes) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                 getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(body)
        stream.flush()
        os.fsync(stream.fileno())


def atomic_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    private_dir(path.parent)
    if path.exists():
        private_file(path)
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    temporary = Path(name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(canonical(value) + b"\n")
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


def source_bundle(review_manifest: Path, sources: dict[str, Path]) -> dict:
    if set(sources) != set(TENANTS):
        raise ValueError("WF36_ALL_SOURCE_XLS_REQUIRED")
    private_dir(review_manifest.parent)
    private_file(review_manifest)
    raw = review_manifest.read_bytes()
    if sha(raw) != REVIEWED_MANIFEST_SHA256:
        raise ValueError("WF36_REVIEW_MANIFEST_CHANGED")
    manifest = json.loads(raw)
    if (manifest.get("format") != projection.FORMAT or
            manifest.get("totalRows") != 1396 or
            manifest.get("liveApplyAuthorized") is not False or
            manifest.get("actionPayload") is not False or
            manifest.get("metadataFields") != list(projection.METADATA_FIELDS) or
            len(manifest.get("tenants", [])) != 4):
        raise ValueError("WF36_REVIEW_MANIFEST_INVALID")
    entries = {item["sourceTenant"]: item for item in manifest["tenants"]}
    if set(entries) != set(TENANTS):
        raise ValueError("WF36_REVIEW_TENANTS_CHANGED")
    result = {}
    for tenant in TENANTS:
        entry = entries[tenant]
        expected_sha, expected_rows = products.source_pin(tenant)
        if (entry.get("sourceFileSha256") != expected_sha or
                entry.get("file") != f"{tenant}.jsonl" or
                entry.get("counts", {}).get("rows") != expected_rows or
                not HASH.fullmatch(str(entry.get("sha256", "")))):
            raise ValueError("WF36_REVIEW_TENANT_INVALID")
        review_path = review_manifest.parent / entry["file"]
        private_file(review_path)
        review_bytes = review_path.read_bytes()
        if sha(review_bytes) != entry["sha256"]:
            raise ValueError("WF36_REVIEW_ROWS_CHANGED")
        reviewed = [json.loads(line) for line in review_bytes.splitlines()]
        if len(reviewed) != expected_rows:
            raise ValueError("WF36_REVIEW_ROW_COUNT_CHANGED")
        source_path = sources[tenant]
        raw_rows, actual_sha = products.load_xls(source_path, expected_sha,
                                                 expected_rows)
        projected = [projection.project_row(tenant, actual_sha, row)
                     for row in raw_rows]
        if projected != reviewed:
            raise ValueError("WF36_REVIEW_SOURCE_MISMATCH")
        ids = [row["sourceProductId"] for row in projected]
        if len(ids) != len(set(ids)):
            raise ValueError("WF36_SOURCE_PRODUCT_DUPLICATE")
        baselines = {}
        for raw_row, projected_row in zip(raw_rows, projected):
            values, types = raw_row["values"], raw_row["cellTypes"]
            if types[3] != 1 or not isinstance(values[3], str) or not values[3].strip():
                raise ValueError("WF36_SOURCE_NAME_INVALID")
            baselines[projected_row["sourceProductId"]] = {
                "code": f"YC-{tenant}-PRODUCT-{projected_row['sourceProductId']}",
                "name": values[3],
                "priceMinor": str(products._price_minor(values[7], types[7],
                                                         raw_row["excelRow"])),
                "metadata": projected_row["metadata"],
            }
        result[tenant] = {"sha256": expected_sha, "path": source_path,
                          "rows": projected, "baselines": baselines}
    return result


def value(record: dict, field: str) -> Any:
    values = record.get("values", {}).get(field, [])
    return values[0] if isinstance(values, list) and len(values) == 1 else None


def active(record: dict) -> bool:
    return value(record, "active") in (True, "true", "1", 1)


def inactive(record: dict) -> bool:
    return value(record, "active") in (False, "false", "0", 0)


def snapshot_maps(snapshot: dict, source: dict) -> dict:
    if set(snapshot) != {"networks", "branches", "retail_items", "external_ids"}:
        raise ValueError("WF36_LIVE_SNAPSHOT_INCOMPLETE")
    networks = [item for item in snapshot["networks"] if item["id"] == NETWORK_ID]
    if len(networks) != 1 or value(networks[0], "code") != NETWORK_CODE or not active(networks[0]):
        raise ValueError("WF36_NETWORK_DRIFT")
    products_by_id = {}
    products_by_code: dict[str, list[dict]] = {}
    for record in snapshot["retail_items"]:
        if record["id"] in products_by_id or value(record, "network_id") != NETWORK_ID:
            raise ValueError("WF36_RETAIL_SNAPSHOT_INVALID")
        products_by_id[record["id"]] = record
        products_by_code.setdefault(str(value(record, "code")), []).append(record)
    branches_by_code: dict[str, list[dict]] = {}
    for record in snapshot["branches"]:
        if value(record, "network_id") == NETWORK_ID and active(record):
            branches_by_code.setdefault(str(value(record, "code")), []).append(record)
    branch_links_by_tenant: dict[str, list[dict]] = {}
    product_links: dict[tuple[str, str], list[dict]] = {}
    for record in snapshot["external_ids"]:
        if value(record, "network_id") != NETWORK_ID:
            raise ValueError("WF36_EXTERNAL_SNAPSHOT_NETWORK_INVALID")
        if value(record, "source_system") != "yclients":
            continue
        kind = value(record, "entity_kind")
        if kind == "branches":
            branch_links_by_tenant.setdefault(str(value(record, "external_id")), []).append(record)
        elif kind == "retail_items":
            product_links.setdefault((str(value(record, "source_tenant")),
                                      str(value(record, "external_id"))), []).append(record)
    branches = {}
    links = {}
    for tenant in TENANTS:
        found = branches_by_code.get(f"YC-{tenant}", [])
        branch_links = branch_links_by_tenant.get(tenant, [])
        if (len(found) != 1 or len(branch_links) != 1 or
                value(branch_links[0], "target_module") != "branches" or
                value(branch_links[0], "target_record_id") != found[0]["id"]):
            raise ValueError("WF36_BRANCH_MAPPING_DRIFT")
        branch_id = found[0]["id"]
        branches[tenant] = branch_id
        for projected in source[tenant]["rows"]:
            product_id = projected["sourceProductId"]
            matched = product_links.get((tenant, product_id), [])
            if len(matched) != 1 or value(matched[0], "target_module") != "retail_items":
                raise ValueError("WF36_PRODUCT_MAPPING_DRIFT")
            item = products_by_id.get(value(matched[0], "target_record_id"))
            baseline = source[tenant]["baselines"][product_id]
            if (not item or value(item, "code") != baseline["code"] or
                    products_by_code.get(baseline["code"]) != [item] or
                    value(item, "name") != baseline["name"] or
                    str(value(item, "price_minor")) != baseline["priceMinor"] or
                    item.get("values", {}).get("branch_ids") != [branch_id] or
                    not inactive(item) or value(item, "network_id") != NETWORK_ID):
                raise ValueError("WF36_PRODUCT_TARGET_DRIFT")
            links[(tenant, product_id)] = item
    return {"branches": branches, "links": links}


def build_plan(review_manifest: Path, sources: dict[str, Path], output_dir: Path,
               adapter: Any) -> dict:
    if output_dir.exists() or output_dir.is_symlink():
        raise ValueError("WF36_PLAN_ALREADY_EXISTS")
    source = source_bundle(review_manifest, sources)
    mapped = snapshot_maps(adapter.snapshot(NETWORK_ID), source)
    output_dir.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    staged = Path(tempfile.mkdtemp(prefix=f".{output_dir.name}.",
                                   dir=output_dir.parent))
    os.chmod(staged, 0o700)
    try:
        tenants = []
        for tenant in TENANTS:
            packets = []
            projected = source[tenant]["rows"]
            for offset in range(0, len(projected), 100):
                rows = []
                for row in projected[offset:offset + 100]:
                    target = mapped["links"][(tenant, row["sourceProductId"])]
                    if (type(target.get("revision")) is not int or
                            target["revision"] < 1 or
                            any(target.get("values", {}).get(name) not in (None, [])
                                for name in projection.METADATA_FIELDS)):
                        raise ValueError("WF36_PRODUCT_ALREADY_SUPPLEMENTED_OR_UNVERSIONED")
                    rows.append({"retailItemId": target["id"],
                                 "branchId": mapped["branches"][tenant],
                                 "sourceProductId": row["sourceProductId"],
                                 "sourceExcelRow": row["sourceExcelRow"],
                                 "metadataSha256": row["metadataSha256"],
                                 "expectedRevision": target["revision"]})
                name = f"{tenant}-packet-{offset // 100 + 1:03}.json"
                body = canonical(rows) + b"\n"
                write_private(staged / name, body)
                packets.append({"file": name, "sha256": sha(body),
                                "rows": len(rows)})
            tenants.append({"sourceTenant": tenant,
                            "sourceFileSha256": source[tenant]["sha256"],
                            "targetBranchId": mapped["branches"][tenant],
                            "rows": len(projected), "packets": packets})
        plan = {"format": PLAN_FORMAT, "networkId": NETWORK_ID,
                "reviewManifestSha256": REVIEWED_MANIFEST_SHA256,
                "totalRows": sum(t["rows"] for t in tenants),
                "tenants": tenants}
        body = canonical(plan) + b"\n"
        write_private(staged / "plan.json", body)
        directory = os.open(staged, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        os.rename(staged, output_dir)
        parent = os.open(output_dir.parent, os.O_RDONLY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
        return {"mode": "build", "planned": plan["totalRows"],
                "packets": sum(len(t["packets"]) for t in tenants),
                "planSha256": sha(body)}
    except Exception:
        if staged.exists():
            shutil.rmtree(staged)
        raise


def load_plan(plan_dir: Path, source: dict) -> tuple[dict, str, list[dict]]:
    private_dir(plan_dir)
    plan_path = plan_dir / "plan.json"
    private_file(plan_path)
    body = plan_path.read_bytes()
    plan_hash = sha(body)
    plan = json.loads(body)
    if (plan.get("format") != PLAN_FORMAT or plan.get("networkId") != NETWORK_ID or
            plan.get("reviewManifestSha256") != REVIEWED_MANIFEST_SHA256 or
            plan.get("totalRows") != 1396 or
            [entry.get("sourceTenant") for entry in plan.get("tenants", [])] != list(TENANTS)):
        raise ValueError("WF36_PLAN_CONTEXT_INVALID")
    packets = []
    total = 0
    for entry in plan["tenants"]:
        tenant = entry["sourceTenant"]
        if (entry.get("sourceFileSha256") != source[tenant]["sha256"] or
                entry.get("rows") != len(source[tenant]["rows"]) or
                not ID.fullmatch(str(entry.get("targetBranchId", "")))):
            raise ValueError("WF36_PLAN_TENANT_DRIFT")
        expected = source[tenant]["rows"]
        actual = []
        for index, info in enumerate(entry.get("packets", []), 1):
            name = f"{tenant}-packet-{index:03}.json"
            file = plan_dir / name
            if (info.get("file") != name or not HASH.fullmatch(str(info.get("sha256", "")))
                    or not isinstance(info.get("rows"), int) or
                    not 1 <= info["rows"] <= 100):
                raise ValueError("WF36_PLAN_PACKET_INVALID")
            private_file(file)
            packet_body = file.read_bytes()
            if sha(packet_body) != info["sha256"] or len(packet_body) > 1024 * 1024:
                raise ValueError("WF36_PLAN_PACKET_CHANGED")
            rows = json.loads(packet_body)
            if (not isinstance(rows, list) or len(rows) != info["rows"] or
                    any(not isinstance(row, dict) or set(row) != ROW_KEYS or
                        row.get("branchId") != entry["targetBranchId"] or
                        row.get("sourceProductId") != projected["sourceProductId"] or
                        row.get("sourceExcelRow") != projected["sourceExcelRow"] or
                        row.get("metadataSha256") != projected["metadataSha256"] or
                        not ID.fullmatch(str(row.get("retailItemId", ""))) or
                        type(row.get("expectedRevision")) is not int or
                        row["expectedRevision"] < 1
                        for row, projected in zip(rows, expected[len(actual):len(actual)+len(rows)]))):
                raise ValueError("WF36_PLAN_ROW_DRIFT")
            actual.extend(rows)
            packets.append({"tenant": tenant, "name": name, "body": packet_body,
                            "sha256": info["sha256"], "rows": rows})
        if len(actual) != len(expected) or len({row["retailItemId"] for row in actual}) != len(actual):
            raise ValueError("WF36_PLAN_ROWS_INCOMPLETE")
        total += len(actual)
    if total != 1396:
        raise ValueError("WF36_PLAN_TOTAL_CHANGED")
    return plan, plan_hash, packets


def check_packet(snapshot: dict, source: dict, packet: dict, *, applied: bool) -> None:
    mapped = snapshot_maps(snapshot, source)
    tenant = packet["tenant"]
    for row in packet["rows"]:
        item = mapped["links"][(tenant, row["sourceProductId"])]
        if item["id"] != row["retailItemId"] or mapped["branches"][tenant] != row["branchId"]:
            raise ValueError("WF36_PACKET_TARGET_DRIFT")
        expected_revision = row["expectedRevision"] + int(applied)
        if item["revision"] != expected_revision:
            raise ValueError("WF36_PACKET_REVISION_DRIFT")
        expected_metadata = source[tenant]["baselines"][row["sourceProductId"]]["metadata"]
        for field in projection.METADATA_FIELDS:
            values = item.get("values", {}).get(field)
            expected = ([expected_metadata[field]] if field in expected_metadata
                        else None) if applied else None
            if (values if values not in ([], None) else None) != expected:
                raise ValueError("WF36_PACKET_METADATA_READBACK_DRIFT")


def envelope(key: str, request: dict) -> dict:
    if not KEY.fullmatch(key):
        raise ValueError("WF36_OPERATION_KEY_INVALID")
    return {"code": "WF-36", "operationKey": key, "request": request,
            "requestHash": sha(canonical({"code": "WF-36", "request": request}))}


def receipt_result(receipt: dict | None, wanted: dict, actor_id: str) -> dict | None:
    if receipt is None:
        return None
    if not isinstance(receipt, dict):
        raise ValueError("WF36_RECEIPT_SHAPE_INVALID")
    if (receipt.get("operationKey") != wanted["operationKey"] or
            receipt.get("actorId") != actor_id or receipt.get("command") != "WF-36" or
            receipt.get("requestHash") != wanted["requestHash"]):
        raise ValueError("WF36_RECEIPT_IDENTITY_CONFLICT")
    response = receipt.get("response")
    if not isinstance(response, dict):
        raise ValueError("WF36_COMMAND_REJECTED_REVIEW_RECEIPT")
    result = response.get("result")
    if (receipt.get("status") != 200 or response.get("ok") is not True or
            not isinstance(result, dict)):
        raise ValueError("WF36_COMMAND_REJECTED_REVIEW_RECEIPT")
    return result


def journal(state: dict, path: Path, packet_name: str, phase: str,
            wanted: dict) -> dict:
    entry = state["packets"][packet_name]
    existing = entry.get(phase)
    if existing is None:
        existing = {"envelope": wanted, "attempts": 0}
        entry[phase] = existing
        atomic_json(path, state)
    elif existing.get("envelope") != wanted:
        raise ValueError("WF36_SAVED_ENVELOPE_DRIFT")
    return existing


def execute(adapter: Any, state: dict, state_path: Path, entry: dict) -> dict:
    wanted = entry["envelope"]
    result = receipt_result(adapter.receipt(state["networkId"],
                                            wanted["operationKey"]),
                            wanted, state["actorId"])
    if result is not None:
        return result
    entry["attempts"] += 1
    atomic_json(state_path, state)
    try:
        adapter.command("WF-36", wanted["operationKey"], wanted["request"])
    except Exception as error:
        entry["lastTransportError"] = type(error).__name__
        atomic_json(state_path, state)
        raise RuntimeError("WF36_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE") from error
    result = receipt_result(adapter.receipt(state["networkId"],
                                            wanted["operationKey"]),
                            wanted, state["actorId"])
    if result is None:
        raise RuntimeError("WF36_RECEIPT_UNKNOWN_REPLAY_SAME_ENVELOPE")
    return result


def native_gate() -> None:
    from scripts.config.common import read_json
    registry = read_json(ROOT / "config/generated/registry.json")
    fields = {field["name"]: field for field in registry["modules"]["retail_items"]["fields"]}
    if any(field not in fields or not fields[field].get("read_only") or
           not ID.fullmatch(str(fields[field].get("fieldID", "")))
           for field in projection.METADATA_FIELDS):
        raise ValueError("WF36_NATIVE_FIELDS_NOT_PROVISIONED")
    workflow = registry.get("workflows", {}).get("WF-36", {})
    if (not ID.fullmatch(str(workflow.get("workflowID", ""))) or
            str(workflow.get("stepID")) != "10"):
        raise ValueError("WF36_NATIVE_WORKFLOW_NOT_PROVISIONED")
    verifier = ROOT / "scripts/migration/yclients/verify_yclients_product_metadata_source.py"
    venv = ROOT / ".runtime/finance-audit-venv"
    python = venv / "bin/python"
    try:
        service_uid = pwd.getpwnam("epilaniya").pw_uid
    except KeyError as exc:
        raise ValueError("WF36_SOURCE_VERIFIER_NOT_READY") from exc
    if (not verifier.is_file() or not python.is_file() or not venv.is_dir() or
            venv.stat().st_uid != service_uid or
            stat.S_IMODE(venv.stat().st_mode) & 0o100 == 0):
        raise ValueError("WF36_SOURCE_VERIFIER_NOT_READY")
    ready = subprocess.run([str(python), "-c",
                            "import xlrd; assert xlrd.__version__ == '2.0.2'"],
                           cwd=ROOT, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=15)
    if ready.returncode != 0:
        raise ValueError("WF36_SOURCE_VERIFIER_NOT_READY")


def domain_backup_gate(reference: str) -> None:
    """The systemd domain user must be able to inspect the backup itself."""
    try:
        service_uid = pwd.getpwnam("epilaniya").pw_uid
    except KeyError as exc:
        raise ValueError("WF36_DOMAIN_BACKUP_USER_MISSING") from exc
    for path in (Path(reference), Path(reference) / "database.dump",
                 Path(reference) / "runtime-private.tar.gz"):
        if path.stat().st_uid != service_uid:
            raise ValueError("WF36_BACKUP_NOT_READABLE_BY_DOMAIN")


def apply_plan(plan_dir: Path, source_paths: dict[str, Path],
               review_manifest: Path, backup_reference: str, ledger_path: Path,
               adapter: Any, stop_after_packets: int | None = None) -> dict:
    source = source_bundle(review_manifest, source_paths)
    plan, plan_hash, packets = load_plan(plan_dir, source)
    if stop_after_packets is not None and not 1 <= stop_after_packets <= len(packets):
        raise ValueError("WF36_PILOT_PACKET_LIMIT_INVALID")
    native_gate()
    backup, backup_sha = product_runner.verify_backup(backup_reference)
    domain_backup_gate(backup)
    ledger_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    private_dir(ledger_path.parent)
    lock_path = ledger_path.with_name(ledger_path.name + ".lock")
    if lock_path.is_symlink():
        raise ValueError("WF36_LEDGER_LOCK_SYMLINK")
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        actor_id = adapter.actor_id()
        if not ID.fullmatch(actor_id):
            raise ValueError("WF36_ACTOR_INVALID")
        context = {"format": LEDGER_FORMAT, "networkId": NETWORK_ID,
                   "planSha256": plan_hash, "reviewManifestSha256": REVIEWED_MANIFEST_SHA256,
                   "actorId": actor_id, "backupReference": backup,
                   "backupSha256": backup_sha}
        if ledger_path.exists():
            private_file(ledger_path)
            state = json.loads(ledger_path.read_bytes())
            if (any(state.get(key) != value for key, value in context.items()) or
                    not isinstance(state.get("sourceAttachments"), dict) or
                    not isinstance(state.get("packets"), dict)):
                raise ValueError("WF36_LEDGER_CONTEXT_DRIFT")
        else:
            state = {**context, "sourceAttachments": {}, "packets": {}}
            atomic_json(ledger_path, state)
        for index, packet in enumerate(packets, 1):
            tenant, name = packet["tenant"], packet["name"]
            entry = state["packets"].get(name)
            if entry is None:
                entry = {"sha256": packet["sha256"], "rows": len(packet["rows"])}
                state["packets"][name] = entry
                atomic_json(ledger_path, state)
            elif (entry.get("sha256") != packet["sha256"] or
                  entry.get("rows") != len(packet["rows"])):
                raise ValueError("WF36_LEDGER_PACKET_DRIFT")
            snapshot = adapter.snapshot(NETWORK_ID)
            if entry.get("verified"):
                if not entry.get("preview") or not entry.get("apply"):
                    raise ValueError("WF36_VERIFIED_LEDGER_INCOMPLETE")
                preview_receipt = receipt_result(adapter.receipt(NETWORK_ID,
                    entry["preview"]["envelope"]["operationKey"]),
                    entry["preview"]["envelope"], actor_id)
                applied_receipt = receipt_result(adapter.receipt(NETWORK_ID,
                    entry["apply"]["envelope"]["operationKey"]),
                    entry["apply"]["envelope"], actor_id)
                if (preview_receipt is None or applied_receipt is None or
                        applied_receipt.get("previewHash") != preview_receipt.get("previewHash") or
                        applied_receipt.get("applied") != len(packet["rows"])):
                    raise ValueError("WF36_VERIFIED_RECEIPT_CHANGED")
                check_packet(snapshot, source, packet, applied=True)
                if stop_after_packets is not None and index >= stop_after_packets:
                    return {"mode": "pilot", "verifiedRows": sum(
                        len(item["rows"]) for item in packets[:index]),
                        "verifiedPackets": index, "totalPackets": len(packets),
                        "planSha256": plan_hash}
                continue
            if "apply" not in entry:
                check_packet(snapshot, source, packet, applied=False)
            if tenant not in state["sourceAttachments"]:
                payload = source[tenant]["path"].read_bytes()
                if sha(payload) != source[tenant]["sha256"]:
                    raise ValueError("WF36_SOURCE_CHANGED_DURING_RUN")
                attachment_id, attachment_sha = adapter.upload(payload,
                    f"yclients-products-{tenant}.xls")
                if not ID.fullmatch(str(attachment_id)) or attachment_sha != source[tenant]["sha256"]:
                    raise ValueError("WF36_SOURCE_UPLOAD_MISMATCH")
                state["sourceAttachments"][tenant] = {"id": str(attachment_id),
                    "sha256": attachment_sha}
                atomic_json(ledger_path, state)
            source_attachment = state["sourceAttachments"][tenant]
            if source_attachment.get("sha256") != source[tenant]["sha256"] or not ID.fullmatch(
                    str(source_attachment.get("id", ""))):
                raise ValueError("WF36_SOURCE_ATTACHMENT_DRIFT")
            if "packetAttachment" not in entry:
                attachment_id, attachment_sha = adapter.upload(packet["body"], name)
                if not ID.fullmatch(str(attachment_id)) or attachment_sha != packet["sha256"]:
                    raise ValueError("WF36_PACKET_UPLOAD_MISMATCH")
                entry["packetAttachment"] = {"id": str(attachment_id),
                    "sha256": attachment_sha}
                atomic_json(ledger_path, state)
            packet_attachment = entry["packetAttachment"]
            if packet_attachment.get("sha256") != packet["sha256"] or not ID.fullmatch(
                    str(packet_attachment.get("id", ""))):
                raise ValueError("WF36_PACKET_ATTACHMENT_DRIFT")
            request = {"networkId": NETWORK_ID, "mode": "preview",
                       "sourceTenant": tenant,
                       "sourceFileId": source_attachment["id"],
                       "sourceFileSha256": source_attachment["sha256"],
                       "packetFileId": packet_attachment["id"],
                       "packetFileSha256": packet_attachment["sha256"],
                       "metadataUpdates": packet["rows"]}
            key_base = f"yclients:retail-meta:{tenant}:{plan_hash[:24]}:{name[-8:-5]}"
            preview = journal(state, ledger_path, name, "preview",
                              envelope(key_base + ":preview", request))
            preview_result = execute(adapter, state, ledger_path, preview)
            if (preview_result.get("verified") != len(packet["rows"]) or
                    preview_result.get("planned") != len(packet["rows"]) or
                    preview_result.get("skipped") != 0 or
                    not HASH.fullmatch(str(preview_result.get("previewHash", "")))):
                raise ValueError("WF36_PREVIEW_NOT_CLEAN")
            apply_request = {**request, "mode": "apply", "confirm": True,
                             "previewHash": preview_result["previewHash"],
                             "backupReference": backup}
            applied = journal(state, ledger_path, name, "apply",
                              envelope(key_base + ":apply", apply_request))
            result = execute(adapter, state, ledger_path, applied)
            if (result.get("verified") != len(packet["rows"]) or
                    result.get("planned") != len(packet["rows"]) or
                    result.get("skipped") != 0 or
                    result.get("applied") != len(packet["rows"]) or
                    result.get("previewHash") != preview_result["previewHash"] or
                    not ID.fullmatch(str(result.get("runId", "")))):
                raise ValueError("WF36_APPLY_NOT_CLEAN")
            check_packet(adapter.snapshot(NETWORK_ID), source, packet, applied=True)
            entry["verified"] = True
            atomic_json(ledger_path, state)
            if stop_after_packets is not None and index >= stop_after_packets:
                return {"mode": "pilot", "verifiedRows": sum(
                    len(item["rows"]) for item in packets[:index]),
                    "verifiedPackets": index, "totalPackets": len(packets),
                    "planSha256": plan_hash}
            if index % 5 == 0 or index == len(packets):
                print(json.dumps({"phase": "packets", "verified": index,
                                  "total": len(packets)}, sort_keys=True), flush=True)
        final = adapter.snapshot(NETWORK_ID)
        for packet in packets:
            check_packet(final, source, packet, applied=True)
        return {"mode": "apply", "verifiedRows": plan["totalRows"],
                "packets": len(packets), "planSha256": plan_hash}
    finally:
        os.close(lock_fd)


def parse_sources(values: list[str]) -> dict[str, Path]:
    sources = {}
    for value in values:
        tenant, separator, filename = value.partition("=")
        if not separator or not filename or tenant in sources:
            raise ValueError("WF36_SOURCE_ARGUMENT_INVALID")
        sources[tenant] = Path(filename)
    if set(sources) != set(TENANTS):
        raise ValueError("WF36_ALL_SOURCE_XLS_REQUIRED")
    return sources


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", action="store_true",
                        help="Materialize private packets from read-only live snapshot")
    parser.add_argument("--apply", action="store_true",
                        help="Resume native WF-36 commands using the exact ledger")
    parser.add_argument("--review-manifest", type=Path,
                        default=ROOT / ".runtime/yclients-product-metadata-20260926/manifest.json")
    parser.add_argument("--source", action="append", required=True,
                        help="Repeat tenant=/private/pinned/product.xls for all four tenants")
    parser.add_argument("--plan-dir", type=Path, required=True)
    parser.add_argument("--backup-reference", help="Existing restorable project backup")
    parser.add_argument("--stop-after-packets", type=int,
                        help="Pilot: exit only after this many packets have receipts and readback")
    parser.add_argument("--ledger", type=Path,
                        default=ROOT / ".runtime/yclients-retail-metadata-wf36-ledger/ledger.json")
    args = parser.parse_args()
    if args.build == args.apply:
        parser.error("Choose exactly one of --build or --apply")
    if args.build and args.stop_after_packets is not None:
        parser.error("--stop-after-packets requires --apply")
    sources = parse_sources(args.source)
    adapter = product_runner.LiveAdapter()
    result = (build_plan(args.review_manifest, sources, args.plan_dir, adapter)
              if args.build else apply_plan(args.plan_dir, sources, args.review_manifest,
                                            args.backup_reference or "", args.ledger,
                                            adapter, args.stop_after_packets))
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
