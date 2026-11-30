#!/usr/bin/env python3
"""Prepare review-only WF-27 create packets for source-proven one-token clients.

All three original XLS files are reparsed and compared with their pinned JSONL
stages. An independently captured native snapshot is only a conservative
offline filter: WF-27 must recheck contacts and mappings transactionally.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile
from typing import Any

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients import prepare_yclients_client_reconcile as base
from scripts.migration.yclients.resolve_legacy_visits import email, name_tokens, phone


ROOT = Path(__file__).resolve().parents[3]
FORMAT = "epilaniya.yclients-client-short-name-packets.v1"
CURRENT_SNAPSHOT_SHA256 = "ea854320bb850ce504e5065a527bc246593209debb28376358e5646079f1a18e"
EXPECTED_ROWS = {"1039752": 216, "641454": 781, "705004": 259}
EXPECTED_TOTAL = 1256
STAGE_SHA256 = {
    "1039752": "d2ef510f2ded368074a3dd16de8496127c97de0df12e5c903de16c430bbefd73",
    "641454": "0d705c3693975728b60c08cf490db2674ca48e1d86f2087114164c30f7c3d791",
    "705004": "0038d0dfbdc4c18d55cd077c09af3f0f1d436f53ca72f7d40418693cc9e0aa30",
}


def _field(row: dict[str, Any], name: str) -> Any:
    values = row["values"].get(name, [])
    return values[0] if values else None


def _active(value: Any) -> bool:
    return value is True or value in ("true", "1")


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _private_file(path: Path) -> None:
    if path.is_symlink() or not path.is_file() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("PRIVATE_INPUT_FILE_REQUIRED")


def _private_dir(path: Path) -> None:
    if path.is_symlink() or not path.is_dir() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("PRIVATE_INPUT_DIRECTORY_REQUIRED")


def _contacts(fields: dict[str, Any]) -> tuple[tuple[str, str] | None,
                                                set[tuple[str, str]], bool]:
    """Conservative mirror of the server's pinned primary/secondary parser."""
    number = phone(fields.get("phone"))
    address = email(fields.get("email"))
    additional = phone(fields.get("additional_phone"))
    primary = (("phone", "+" + number) if number else
               ("email", address) if address else None)
    keys = set()
    if number:
        keys.add(("phone", "+" + number))
    if address:
        keys.add(("email", address))
    if additional:
        keys.add(("phone", "+" + additional))
    invalid_extra = bool(str(fields.get("email") or "").strip() and not address) or bool(
        str(fields.get("additional_phone") or "").strip() and not additional)
    return primary, keys, invalid_extra


def _identity_snapshot(snapshot: dict[str, Any], network_id: str,
                       tenants: tuple[str, ...]) -> tuple[dict[str, str],
                                                           dict[tuple[str, str], set[str]],
                                                           set[tuple[str, str]]]:
    if (type(snapshot) is not dict or snapshot.get("networkId") != network_id or
            snapshot.get("atomic") is not False or
            any(type(snapshot.get(k)) is not list for k in
                ("networks", "branches", "clients", "client_contacts", "external_ids"))):
        raise ValueError("CURRENT_SNAPSHOT_CONTEXT_INVALID")
    for handle in ("branches", "clients", "client_contacts", "external_ids"):
        if any(_field(row, "network_id") != network_id for row in snapshot[handle]):
            raise ValueError("CURRENT_SNAPSHOT_NETWORK_MISMATCH")
    networks = [row for row in snapshot["networks"] if row["id"] == network_id and
                _field(row, "code") == "EPILANIYA_MIGRATION_20260925" and
                _active(_field(row, "active"))]
    if len(networks) != 1:
        raise ValueError("CURRENT_SNAPSHOT_NETWORK_INVALID")
    branches: dict[str, str] = {}
    for tenant in tenants:
        found = [row for row in snapshot["branches"] if
                 _field(row, "code") == f"YC-{tenant}" and
                 _active(_field(row, "active"))]
        links = [row for row in snapshot["external_ids"] if
                 _field(row, "source_system") == "yclients" and
                 _field(row, "entity_kind") == "branches" and
                 _field(row, "external_id") == tenant]
        if (len(found) != 1 or len(links) != 1 or
                _field(links[0], "target_module") != "branches" or
                _field(links[0], "target_record_id") != found[0]["id"]):
            raise ValueError("CURRENT_SNAPSHOT_BRANCH_INVALID")
        branches[tenant] = found[0]["id"]
    owners: dict[tuple[str, str], set[str]] = defaultdict(set)
    for row in snapshot["client_contacts"]:
        if not _active(_field(row, "active")):
            continue
        kind, raw = _field(row, "kind"), _field(row, "normalized_value")
        normalized = ("+" + phone(raw) if kind == "phone" and phone(raw) else
                      email(raw) if kind == "email" else None)
        if normalized:
            owners[(kind, normalized)].add(str(_field(row, "client_id")))
    mapped: set[tuple[str, str]] = set()
    for row in snapshot["external_ids"]:
        if (_field(row, "source_system") == "yclients" and
                _field(row, "entity_kind") == "clients"):
            key = (_field(row, "source_tenant"), _field(row, "external_id"))
            if key in mapped:
                raise ValueError("CURRENT_SNAPSHOT_DUPLICATE_CLIENT_MAPPING")
            mapped.add(key)
    return branches, owners, mapped


def _candidate(entry: dict[str, Any], row: dict[str, Any],
               all_source_owners: dict[tuple[str, str], set[str]],
               live_owners: dict[tuple[str, str], set[str]],
               mapped: set[tuple[str, str]]) -> tuple[bool, str, tuple[str, str] | None]:
    if entry["status"] != "needs_full_name":
        return False, "other_status", None
    fields = row["fields"]
    full_name, _, planned_contact = base._source_identity(fields)
    tokens = name_tokens(full_name)
    if (len(tokens) != 1 or len(full_name) > 240 or
            re.search(r"[0-9@]", full_name)):
        return False, "name_review", None
    primary, keys, invalid_extra = _contacts(fields)
    if (primary is None or primary[0] != "phone" or
            planned_contact != {"kind": "phone", "value": primary[1]} or
            not base._helper_contact_compatible(fields, planned_contact)):
        return False, "primary_contact_review", None
    if invalid_extra:
        return False, "invalid_extra_contact", None
    for kind, value in keys:
        field = ("email" if kind == "email" else
                 "phone" if (kind, value) == primary else "additional_phone")
        raw = fields.get(field)
        if not base._helper_contact_compatible({field: raw,
                                                "phone": raw if kind == "phone" else fields.get("phone"),
                                                "email": raw if kind == "email" else fields.get("email")},
                                               {"kind": kind, "value": value}):
            return False, "extra_contact_parser_review", None
    if any(all_source_owners[key] != {row["sourceKey"]} for key in keys):
        return False, "source_contact_shared", None
    if any(live_owners.get(key) for key in keys):
        return False, "live_contact_owned", None
    if (entry["sourceTenant"], row["sourceKey"]) in mapped:
        return False, "already_mapped", None
    return True, "ready", primary


def prepare(source_root: Path, offline_root: Path, current_snapshot_path: Path,
            output_dir: Path) -> dict[str, Any]:
    spec = base.Spec()
    for path in (offline_root / "offline-plan.jsonl", offline_root / "crm-snapshot.json",
                 offline_root / "crm-client-revisions.json", current_snapshot_path):
        _private_file(path)
    _private_dir(source_root)
    _private_dir(current_snapshot_path.parent)
    plan, plan_sha = base.checked_jsonl(offline_root / "offline-plan.jsonl",
                                        spec.plan_sha256, "PLAN_SHA256_MISMATCH")
    old_snapshot, old_sha = base.checked_json(offline_root / "crm-snapshot.json",
                                              spec.snapshot_sha256, "SNAPSHOT_SHA256_MISMATCH")
    revisions, revisions_sha = base.checked_json(
        offline_root / "crm-client-revisions.json", spec.revisions_sha256,
        "REVISIONS_SHA256_MISMATCH")
    source, source_info = base.source_rows(source_root, spec)
    old_branches, old_clients, old_owners = base.snapshot_identity(
        old_snapshot, revisions, spec)
    base.verified_plan(plan, source, old_branches, old_clients,
                       old_owners, revisions["revisions"], spec)
    snapshot_bytes = current_snapshot_path.read_bytes()
    if _sha(snapshot_bytes) != CURRENT_SNAPSHOT_SHA256:
        raise ValueError("CURRENT_SNAPSHOT_SHA256_MISMATCH")
    current_snapshot = json.loads(snapshot_bytes)
    branches, live_owners, mapped = _identity_snapshot(
        current_snapshot, spec.network_id, tuple(spec.pins()))
    if branches != old_branches:
        raise ValueError("CURRENT_BRANCH_MAPPING_CHANGED")
    all_source_owners: dict[tuple[str, str], set[str]] = defaultdict(set)
    for row in source.values():
        _, keys, _ = _contacts(row["fields"])
        for key in keys:
            all_source_owners[key].add(row["sourceKey"])
    selected: dict[str, list[tuple[dict[str, Any], dict[str, Any]]]] = {
        tenant: [] for tenant in spec.pins()}
    reasons: Counter[str] = Counter()
    for entry in plan:
        row = source[entry["sourceKey"]]
        ready, reason, primary = _candidate(
            entry, row, all_source_owners, live_owners, mapped)
        reasons[reason] += 1
        if not ready:
            continue
        tenant = entry["sourceTenant"]
        full_name, _, _ = base._source_identity(row["fields"])
        record = {"module": "yclients_client_links", "externalId": row["sourceKey"],
                  "data": {"branch_id": branches[tenant],
                           "source_file_sha256": row["sourceFileSha256"],
                           "source_row_start": str(row["excelRow"]),
                           "content_hash": row["contentHash"],
                           "full_name": full_name,
                           "phone": str(row["fields"]["phone"]),
                           "decision": "create"}}
        trace = {"sourceTenant": tenant, "sourceKey": row["sourceKey"],
                 "sourceFileSha256": row["sourceFileSha256"],
                 "excelRow": row["excelRow"], "contentHash": row["contentHash"],
                 "sourceContactCount": len(_contacts(row["fields"])[1]),
                 "packet": None, "packetRow": None}
        selected[tenant].append((record, trace))
    counts = {tenant: len(records) for tenant, records in selected.items()}
    if counts != EXPECTED_ROWS or sum(counts.values()) != EXPECTED_TOTAL:
        raise ValueError("SHORT_NAME_REVIEWED_COUNTS_CHANGED")
    files: dict[str, bytes] = {}
    tenants: dict[str, Any] = {}
    provenance: list[dict[str, Any]] = []
    for tenant, pairs in selected.items():
        pairs.sort(key=lambda pair: pair[1]["excelRow"])
        payloads = base.packet_batches([record for record, _ in pairs])
        packet_info = []
        offset = 0
        for number, payload in enumerate(payloads, 1):
            name = f"{tenant}/create-one-token-{number:03d}.json"
            records = json.loads(payload)
            for row_number, (_, trace) in enumerate(pairs[offset:offset + len(records)]):
                trace["packet"] = name
                trace["packetRow"] = row_number
            offset += len(records)
            files[name] = payload
            packet_info.append({"name": name, "sha256": _sha(payload),
                                "bytes": len(payload), "rows": len(records)})
        provenance.extend(trace for _, trace in pairs)
        tenants[tenant] = {"branchId": branches[tenant],
                           "source": source_info[tenant],
                           "stageSha256": STAGE_SHA256[tenant],
                           "mappingVersion":
                               f"yclients-clients-{tenant}-20260926-short-name-v2",
                           "rows": len(pairs), "packets": packet_info}
    provenance.sort(key=lambda trace: (trace["sourceTenant"], trace["excelRow"]))
    provenance_bytes = b"".join(base.json_bytes(row) + b"\n" for row in provenance)
    files["row-provenance.jsonl"] = provenance_bytes
    manifest = {"format": FORMAT, "mode": "offline_review_only",
                "liveApplyAuthorized": False, "snapshotAtomic": False,
                "networkId": spec.network_id, "sourceRows": len(source),
                "candidateRows": EXPECTED_TOTAL, "packetCount": sum(
                    len(item["packets"]) for item in tenants.values()),
                "sourcePlanSha256": plan_sha,
                "sourceSnapshotSha256": old_sha,
                "revisionsSha256": revisions_sha,
                "currentSnapshotSha256": CURRENT_SNAPSHOT_SHA256,
                "sourceProofHelperSha256": _sha((ROOT /
                    "modules/domain/imports/yclients-client-reconcile.mjs").read_bytes()),
                "sourceProofOperationsSha256": _sha((ROOT /
                    "modules/domain/operations/operations.mjs").read_bytes()),
                "provenance": {"name": "row-provenance.jsonl",
                               "sha256": _sha(provenance_bytes),
                               "rows": len(provenance)},
                "reviewReasons": dict(sorted(reasons.items())),
                "tenants": tenants}
    files["manifest.json"] = base.json_bytes(manifest) + b"\n"
    if output_dir.exists() or output_dir.is_symlink():
        raise ValueError("OUTPUT_ALREADY_EXISTS")
    parent = output_dir.parent
    _private_dir(parent)
    temp = Path(tempfile.mkdtemp(prefix=".short-name-packets-", dir=parent))
    try:
        for name, payload in files.items():
            base._private_write(temp / name, payload)
        os.rename(temp, output_dir)
    except BaseException:
        shutil.rmtree(temp)
        raise
    return {"sourceRows": len(source), "candidateRows": EXPECTED_TOTAL,
            "packetCount": manifest["packetCount"], "tenantRows": counts,
            "manifestSha256": _sha(files["manifest.json"]),
            "reviewReasons": manifest["reviewReasons"]}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    private = ROOT / ".runtime/yclients-client-short-name-20260926"
    parser.add_argument("--source-root", type=Path,
                        default=ROOT / ".runtime/yclients-visits-multibranch-20260926")
    parser.add_argument("--offline-root", type=Path,
                        default=ROOT / ".runtime/yclients-client-multibranch-20260926")
    parser.add_argument("--current-snapshot", type=Path,
                        default=private / "crm-snapshot-readonly.json")
    parser.add_argument("--output-dir", type=Path, default=private / "packets")
    args = parser.parse_args()
    try:
        result = prepare(args.source_root, args.offline_root,
                         args.current_snapshot, args.output_dir)
    except (ValueError, FileNotFoundError, KeyError) as exc:
        parser.exit(1, f"SHORT_NAME_PREPARATION_FAILED: {str(exc).split(':')[0]}\n")
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
