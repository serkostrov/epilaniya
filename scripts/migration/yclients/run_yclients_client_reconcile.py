#!/usr/bin/env python3
"""Read-only preflight for reviewed YCLIENTS client-reconcile WF-27 packets.

This runner cannot upload attachments, call WF-27, deploy code, or apply rows.
The server-side XLS source proof is not yet deployed; even a passing live
snapshot is non-atomic reconnaissance, never an authorization to apply.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
from datetime import datetime, timezone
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
from typing import Any
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from scripts.migration.yclients import prepare_yclients_client_reconcile as prepared  # noqa: E402
from scripts.migration.yclients.resolve_legacy_visits import name_tokens  # noqa: E402
from scripts.migration.yclients.stage_legacy_xls import CLIENT_FIELDS  # noqa: E402


REVIEWED_MANIFEST_SHA256 = "60b3e36c63f02cf3d7c49b0bc3addb22d69c5fb46b931cace3b346094bbab87c"
SOURCE_PROOF_HELPER_SHA256 = "a109821482e70d6ec0950ead3655d730c513ac7a1d0c0342fc8181b900166db0"
SOURCE_PROOF_OPERATIONS_SHA256 = "678f8c7917fe998a38ce71ac5f876e5e6e9e2b0174507314f7a8a5f3649ca818"
TRUSTED_STAGE_SHA256 = {
    "1039752": "d2ef510f2ded368074a3dd16de8496127c97de0df12e5c903de16c430bbefd73",
    "641454": "0d705c3693975728b60c08cf490db2674ca48e1d86f2087114164c30f7c3d791",
    "705004": "0038d0dfbdc4c18d55cd077c09af3f0f1d436f53ca72f7d40418693cc9e0aa30",
}
LEDGER_FORMAT = "epilaniya.yclients-client-wf27-ledger.v1"
EXPECTED_COUNTS = {"sourceRows": 9171, "candidateRows": 5882,
                   "readyRows": 5865, "nameReviewRows": 17, "blockedRows": 3289,
                   "packetCount": 60}
EXPECTED_TENANTS = {
    "1039752": {"candidateRows": 357, "readyRows": 357,
                "nameReviewRows": 0, "blockedRows": 422, "packetCount": 4},
    "641454": {"candidateRows": 4350, "readyRows": 4333,
               "nameReviewRows": 17, "blockedRows": 1871, "packetCount": 44},
    "705004": {"candidateRows": 1175, "readyRows": 1175,
               "nameReviewRows": 0, "blockedRows": 996, "packetCount": 12},
}
NETWORK_CODE = "EPILANIYA_MIGRATION_20260925"
ID = re.compile(r"[1-9][0-9]*\Z")
SHA = re.compile(r"[a-f0-9]{64}\Z")


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _private_file(path: Path) -> None:
    if (path.is_symlink() or not path.is_file() or
            stat.S_IMODE(path.stat().st_mode) & 0o077):
        raise ValueError("PRIVATE_SOURCE_FILE_REQUIRED")


def _private_directory(path: Path) -> None:
    if (path.is_symlink() or not path.is_dir() or
            stat.S_IMODE(path.stat().st_mode) & 0o077):
        raise ValueError("PRIVATE_SOURCE_DIRECTORY_REQUIRED")


def _read_jsonl(path: Path, expected_sha: str) -> list[dict[str, Any]]:
    _private_file(path)
    body = path.read_bytes()
    if _sha(body) != expected_sha:
        raise ValueError("REVIEWED_PROVENANCE_SHA256_MISMATCH")
    result = [json.loads(line) for line in body.splitlines() if line.strip()]
    if not all(type(row) is dict for row in result):
        raise ValueError("REVIEWED_PROVENANCE_ROW_INVALID")
    return result


def load_bundle(manifest_path: Path, source_root: Path, plan_path: Path,
                snapshot_path: Path, revisions_path: Path, *,
                manifest_sha256: str = REVIEWED_MANIFEST_SHA256,
                spec: prepared.Spec = prepared.Spec(),
                expected_counts: dict[str, int] = EXPECTED_COUNTS,
                expected_tenants: dict[str, dict[str, int]] = EXPECTED_TENANTS) -> dict[str, Any]:
    """Rebuild the reviewed source→plan→packet proof without any live CRM I/O."""
    if not SHA.fullmatch(manifest_sha256):
        raise ValueError("REVIEWED_MANIFEST_PIN_INVALID")
    _private_directory(manifest_path.parent)
    _private_file(manifest_path)
    raw_manifest = manifest_path.read_bytes()
    if _sha(raw_manifest) != manifest_sha256:
        raise ValueError("REVIEWED_MANIFEST_SHA256_MISMATCH")
    manifest = json.loads(raw_manifest)
    if (type(manifest) is not dict or manifest.get("format") != prepared.FORMAT or
            manifest.get("mode") != "offline_review_only" or
            manifest.get("networkId") != spec.network_id or
            manifest.get("snapshotAtomic") is not False or
            manifest.get("liveApplyAuthorized") is not False or
            set(manifest.get("tenants", {})) != set(spec.pins())):
        raise ValueError("CLIENT_MANIFEST_CONTEXT_INVALID")
    for path in (plan_path, snapshot_path, revisions_path):
        _private_file(path)
    _private_directory(source_root)
    for tenant, (file_sha, _) in spec.pins().items():
        branch_dir = source_root / tenant
        _private_directory(branch_dir)
        _private_directory(branch_dir / "stage")
        _private_file(branch_dir / "clients.xls")
        _private_file(branch_dir / "stage" / f"clients-{file_sha}.jsonl")
    plan, plan_sha = prepared.checked_jsonl(
        plan_path, spec.plan_sha256, "PLAN_SHA256_MISMATCH")
    snapshot, snapshot_sha = prepared.checked_json(
        snapshot_path, spec.snapshot_sha256, "SNAPSHOT_SHA256_MISMATCH")
    revisions, revisions_sha = prepared.checked_json(
        revisions_path, spec.revisions_sha256, "REVISIONS_SHA256_MISMATCH")
    source, source_info = prepared.source_rows(source_root, spec)
    branches, clients, owners = prepared.snapshot_identity(snapshot, revisions, spec)
    selected, provenance, counts = prepared.verified_plan(
        plan, source, branches, clients, owners, revisions["revisions"], spec)
    if (manifest.get("planSha256") != plan_sha or
            manifest.get("snapshotSha256") != snapshot_sha or
            manifest.get("revisionsSha256") != revisions_sha or
            manifest.get("statusCounts") != dict(sorted(counts.items())) or
            manifest.get("sourceRows") != len(source) or
            manifest.get("candidateRows") != sum(counts[s] for s in prepared.READY_STATUSES) or
            manifest.get("blockedRows") != len(source) - manifest["candidateRows"]):
        raise ValueError("CLIENT_MANIFEST_SOURCE_CONTEXT_INVALID")
    expected_trace = {trace["sourceKey"]: trace for trace in provenance}
    if len(expected_trace) != len(provenance):
        raise ValueError("CLIENT_PROVENANCE_KEY_DUPLICATE")
    packets: list[dict[str, Any]] = []
    records: list[dict[str, Any]] = []
    tenant_counts: dict[str, dict[str, int]] = {}
    for tenant in spec.pins():
        entry = manifest["tenants"][tenant]
        expected_pairs = sorted(selected[tenant],
                                key=lambda pair: int(pair[0]["data"]["source_row_start"]))
        ready_pairs = [(record, trace) for record, trace in expected_pairs if
                       trace["helperCompatibility"] == "ready_for_live_preview"]
        review_pairs = [(record, trace) for record, trace in expected_pairs if
                        trace["helperCompatibility"] != "ready_for_live_preview"]
        for record, trace in review_pairs:
            trace["reviewReason"] = (trace.get("reviewReason") or
                                      ("digit_name" if re.search(r"[0-9@]",
                                       record["data"]["full_name"]) else "name_length"))
        packet_entries = entry.get("packets")
        if (type(packet_entries) is not list or
                entry.get("branchId") != branches[tenant] or
                entry.get("source") != source_info[tenant] or
                entry.get("mappingVersion") !=
                f"yclients-clients-{tenant}-20260926-v1" or
                entry.get("candidateRows") != len(expected_pairs) or
                entry.get("readyRows") != len(ready_pairs) or
                entry.get("nameReviewRows") != len(review_pairs) or
                entry.get("blockedRows") != source_info[tenant]["rows"] - len(expected_pairs)):
            raise ValueError("CLIENT_TENANT_MANIFEST_INVALID")
        ready_records: list[dict[str, Any]] = []
        for number, packet in enumerate(packet_entries, 1):
            name = f"{tenant}/ready/client-reconcile-{number:03d}.json"
            if (type(packet) is not dict or packet.get("name") != name or
                    packet.get("cohort") != "ready" or
                    type(packet.get("rows")) is not int or not (1 <= packet["rows"] <=
                                                                  prepared.MAX_PACKET_ROWS) or
                    type(packet.get("bytes")) is not int or
                    not (1 <= packet["bytes"] <= prepared.MAX_PACKET_BYTES) or
                    not SHA.fullmatch(str(packet.get("sha256", "")))):
                raise ValueError("CLIENT_PACKET_INVENTORY_INVALID")
            path = manifest_path.parent / name
            _private_directory(path.parent)
            _private_directory(path.parent.parent)
            _private_file(path)
            body = path.read_bytes()
            if len(body) != packet["bytes"] or _sha(body) != packet["sha256"]:
                raise ValueError("CLIENT_PACKET_SHA256_MISMATCH")
            rows = json.loads(body)
            if type(rows) is not list or len(rows) != packet["rows"]:
                raise ValueError("CLIENT_PACKET_ROW_COUNT_MISMATCH")
            for row_number, row in enumerate(rows):
                if (type(row) is not dict or row.get("module") != "yclients_client_links" or
                        set(row) != {"module", "externalId", "data"} or
                        type(row.get("data")) is not dict):
                    raise ValueError("CLIENT_PACKET_ROW_INVALID")
                trace = expected_trace.get(row["externalId"])
                if (trace is None or
                        trace["helperCompatibility"] != "ready_for_live_preview" or
                        trace["sourceTenant"] != tenant or trace["packet"] is not None):
                    raise ValueError("CLIENT_PACKET_SOURCE_KEY_INVALID")
                trace["packet"] = name
                trace["packetRow"] = row_number
            packets.append({"tenant": tenant, "name": name, "rows": rows,
                            "sha256": packet["sha256"]})
            ready_records.extend(rows)
            records.extend(rows)
        if ready_records != [record for record, _ in ready_pairs]:
            raise ValueError("CLIENT_PACKET_SOURCE_SEMANTICS_MISMATCH")
        tenant_counts[tenant] = {"candidateRows": len(expected_pairs),
                                 "readyRows": len(ready_pairs),
                                 "nameReviewRows": len(review_pairs),
                                 "blockedRows": source_info[tenant]["rows"] - len(expected_pairs),
                                 "packetCount": len(packet_entries)}
        if tenant_counts[tenant] != expected_tenants[tenant]:
            raise ValueError("CLIENT_TENANT_REVIEWED_COUNTS_CHANGED")
    provenance.sort(key=lambda trace: (trace["sourceTenant"], trace["excelRow"]))
    trace_info, review_info = manifest.get("provenance"), manifest.get("reviewManifest")
    if (type(trace_info) is not dict or trace_info.get("name") != "row-provenance.jsonl" or
            trace_info.get("rows") != len(provenance) or
            trace_info.get("sourceFieldNames") != list(CLIENT_FIELDS) or
            type(review_info) is not dict or
            review_info.get("name") != "review-manifest.jsonl"):
        raise ValueError("CLIENT_PROVENANCE_MANIFEST_INVALID")
    actual_trace = _read_jsonl(manifest_path.parent / trace_info["name"],
                               trace_info.get("sha256", ""))
    actual_review = _read_jsonl(manifest_path.parent / review_info["name"],
                                review_info.get("sha256", ""))
    expected_review = [trace for trace in provenance if trace.get("reviewReason")]
    if (actual_trace != provenance or actual_review != expected_review or
            review_info.get("rows") != len(expected_review) or
            len(records) != manifest.get("readyRows") or
            len(expected_review) != manifest.get("nameReviewRows") or
            len(records) != len({row["externalId"] for row in records})):
        raise ValueError("CLIENT_PROVENANCE_RECONCILIATION_FAILED")
    observed_counts = {"sourceRows": len(source),
                       "candidateRows": sum(value["candidateRows"] for value in tenant_counts.values()),
                       "readyRows": len(records), "nameReviewRows": len(expected_review),
                       "blockedRows": sum(value["blockedRows"] for value in tenant_counts.values()),
                       "packetCount": len(packets)}
    if observed_counts != expected_counts:
        raise ValueError("CLIENT_REVIEWED_COUNTS_CHANGED")
    return {"manifest": manifest, "manifestSha256": manifest_sha256,
            "packets": packets, "records": records, "counts": observed_counts,
            "tenantCounts": tenant_counts}


def load_live_bundle(manifest_path: Path, source_root: Path, stage_root: Path, *,
                     manifest_sha256: str = REVIEWED_MANIFEST_SHA256,
                     spec: prepared.Spec = prepared.Spec(),
                     expected_counts: dict[str, int] = EXPECTED_COUNTS,
                     expected_tenants: dict[str, dict[str, int]] = EXPECTED_TENANTS,
                     stage_shas: dict[str, str] = TRUSTED_STAGE_SHA256) -> dict[str, Any]:
    """CRM-host bundle: exact reviewed manifest, XLS, server-trusted stages.

    The old non-atomic offline snapshot is deliberately *not* copied to CRM.
    The manifest pins its SHA, while check_live must re-evaluate every action.
    """
    _private_directory(manifest_path.parent)
    _private_file(manifest_path)
    body = manifest_path.read_bytes()
    if _sha(body) != manifest_sha256:
        raise ValueError("REVIEWED_MANIFEST_SHA256_MISMATCH")
    manifest = json.loads(body)
    if (type(manifest) is not dict or manifest.get("format") != prepared.FORMAT or
            manifest.get("mode") != "offline_review_only" or
            manifest.get("liveApplyAuthorized") is not False or
            manifest.get("snapshotAtomic") is not False or
            manifest.get("networkId") != spec.network_id or
            manifest.get("planSha256") != spec.plan_sha256 or
            manifest.get("snapshotSha256") != spec.snapshot_sha256 or
            manifest.get("revisionsSha256") != spec.revisions_sha256 or
            set(manifest.get("tenants", {})) != set(spec.pins()) or
            set(stage_shas) != set(spec.pins())):
        raise ValueError("CLIENT_LIVE_MANIFEST_CONTEXT_INVALID")
    _private_directory(source_root)
    _private_directory(stage_root)
    source_by_key: dict[str, dict[str, Any]] = {}
    contact_counts: dict[tuple[str, str], int] = defaultdict(int)
    source_info: dict[str, dict[str, Any]] = {}
    source_paths: dict[str, Path] = {}
    stage_paths: dict[str, Path] = {}
    for tenant, (xls_sha, expected_rows) in spec.pins().items():
        branch_dir = source_root / tenant
        _private_directory(branch_dir)
        xls_path = branch_dir / "clients.xls"
        stage_path = stage_root / f"{tenant}.jsonl"
        _private_file(xls_path)
        _private_file(stage_path)
        xls_bytes, stage_bytes = xls_path.read_bytes(), stage_path.read_bytes()
        if _sha(xls_bytes) != xls_sha or _sha(stage_bytes) != stage_shas[tenant]:
            raise ValueError("CLIENT_LIVE_SOURCE_SHA256_MISMATCH")
        parsed = prepared.parse_clients(prepared.load_pinned_xls_rows(xls_bytes),
                                        xls_sha, tenant)
        staged = [json.loads(line) for line in stage_bytes.splitlines() if line.strip()]
        if len(parsed) != expected_rows or staged != parsed:
            raise ValueError("CLIENT_LIVE_STAGE_XLS_MISMATCH")
        source_paths[tenant], stage_paths[tenant] = xls_path, stage_path
        source_info[tenant] = {"xlsSha256": xls_sha, "xlsBytes": len(xls_bytes),
                               "stageSha256": stage_shas[tenant], "rows": expected_rows}
        for row in parsed:
            key = row["sourceKey"]
            if key in source_by_key:
                raise ValueError("CLIENT_LIVE_SOURCE_KEY_DUPLICATE")
            source_by_key[key] = row
            _, _, contact = prepared._source_identity(row["fields"])
            if contact:
                contact_counts[(contact["kind"], contact["value"])] += 1
    trace_info, review_info = manifest.get("provenance"), manifest.get("reviewManifest")
    if (type(trace_info) is not dict or trace_info.get("name") != "row-provenance.jsonl" or
            trace_info.get("rows") != len(source_by_key) or
            trace_info.get("sourceFieldNames") != list(CLIENT_FIELDS) or
            type(review_info) is not dict or
            review_info.get("name") != "review-manifest.jsonl"):
        raise ValueError("CLIENT_LIVE_PROVENANCE_CONTEXT_INVALID")
    provenance = _read_jsonl(manifest_path.parent / "row-provenance.jsonl",
                             trace_info.get("sha256", ""))
    review = _read_jsonl(manifest_path.parent / "review-manifest.jsonl",
                         review_info.get("sha256", ""))
    if len(provenance) != len(source_by_key) or len(review) != review_info.get("rows"):
        raise ValueError("CLIENT_LIVE_PROVENANCE_COUNT_INVALID")
    traces: dict[str, dict[str, Any]] = {}
    status_counts: dict[str, int] = defaultdict(int)
    for trace in provenance:
        key = trace.get("sourceKey")
        row = source_by_key.get(key)
        if row is None or key in traces:
            raise ValueError("CLIENT_LIVE_PROVENANCE_SOURCE_INVALID")
        traces[key] = trace
        tenant = row["sourceBranchYclientsId"]
        status = trace.get("status")
        if (status not in prepared.EXPECTED_STATUSES or
                trace.get("sourceTenant") != tenant or
                trace.get("sourceFileSha256") != row["sourceFileSha256"] or
                trace.get("excelRow") != row["excelRow"] or
                trace.get("contentHash") != row["contentHash"]):
            raise ValueError("CLIENT_LIVE_PROVENANCE_SOURCE_INVALID")
        status_counts[status] += 1
    if (set(traces) != set(source_by_key) or
            dict(status_counts) != manifest.get("statusCounts") or
            dict(status_counts) != spec.statuses() or
            [item for item in provenance if item.get("reviewReason")] != review):
        raise ValueError("CLIENT_LIVE_PROVENANCE_REVIEW_INVALID")
    packets: list[dict[str, Any]] = []
    records: list[dict[str, Any]] = []
    packet_keys: set[str] = set()
    tenant_counts: dict[str, dict[str, int]] = {}
    for tenant in spec.pins():
        details = manifest["tenants"][tenant]
        packet_entries = details.get("packets")
        expected_branch = details.get("branchId")
        if (type(packet_entries) is not list or
                not ID.fullmatch(str(expected_branch)) or
                details.get("source") != source_info[tenant] or
                details.get("mappingVersion") !=
                f"yclients-clients-{tenant}-20260926-v1"):
            raise ValueError("CLIENT_LIVE_TENANT_CONTEXT_INVALID")
        tenant_traces = [trace for trace in provenance if trace["sourceTenant"] == tenant]
        candidates = [trace for trace in tenant_traces if trace["status"] in
                      prepared.READY_STATUSES]
        ready = [trace for trace in candidates if
                 trace.get("helperCompatibility") == "ready_for_live_preview"]
        review_here = [trace for trace in candidates if
                       trace.get("helperCompatibility") != "ready_for_live_preview"]
        tenant_counts[tenant] = {"candidateRows": len(candidates),
                                 "readyRows": len(ready),
                                 "nameReviewRows": len(review_here),
                                 "blockedRows": len(tenant_traces) - len(candidates),
                                 "packetCount": len(packet_entries)}
        if (tenant_counts[tenant] != expected_tenants[tenant] or
                any(details.get(key) != value for key, value in
                    tenant_counts[tenant].items() if key != "packetCount")):
            raise ValueError("CLIENT_LIVE_TENANT_COUNTS_INVALID")
        for number, packet in enumerate(packet_entries, 1):
            name = f"{tenant}/ready/client-reconcile-{number:03d}.json"
            if (type(packet) is not dict or packet.get("name") != name or
                    packet.get("cohort") != "ready" or
                    type(packet.get("rows")) is not int or
                    not (1 <= packet["rows"] <= prepared.MAX_PACKET_ROWS) or
                    type(packet.get("bytes")) is not int or
                    not (1 <= packet["bytes"] <= prepared.MAX_PACKET_BYTES) or
                    not SHA.fullmatch(str(packet.get("sha256", "")))):
                raise ValueError("CLIENT_LIVE_PACKET_INVENTORY_INVALID")
            packet_path = manifest_path.parent / name
            _private_directory(packet_path.parent.parent)
            _private_directory(packet_path.parent)
            _private_file(packet_path)
            packet_body = packet_path.read_bytes()
            if len(packet_body) != packet["bytes"] or _sha(packet_body) != packet["sha256"]:
                raise ValueError("CLIENT_LIVE_PACKET_SHA256_MISMATCH")
            rows = json.loads(packet_body)
            if type(rows) is not list or len(rows) != packet["rows"]:
                raise ValueError("CLIENT_LIVE_PACKET_COUNT_INVALID")
            for index, item in enumerate(rows):
                if (type(item) is not dict or set(item) !=
                        {"module", "externalId", "data"} or
                        item.get("module") != "yclients_client_links" or
                        type(item.get("data")) is not dict):
                    raise ValueError("CLIENT_LIVE_PACKET_ROW_INVALID")
                key, data = item["externalId"], item["data"]
                trace, source_row = traces.get(key), source_by_key.get(key)
                if (trace is None or source_row is None or key in packet_keys or
                        trace.get("sourceTenant") != tenant or
                        trace.get("packet") != name or trace.get("packetRow") != index or
                        trace.get("helperCompatibility") != "ready_for_live_preview"):
                    raise ValueError("CLIENT_LIVE_PACKET_PROVENANCE_INVALID")
                packet_keys.add(key)
                full_name, tokens, contact = prepared._source_identity(source_row["fields"])
                if (len(tokens) < 2 or len(full_name) > 240 or
                        re.search(r"[0-9@]", full_name) or not contact or
                        not prepared._helper_contact_compatible(source_row["fields"], contact)):
                    raise ValueError("CLIENT_LIVE_PACKET_IDENTITY_INVALID")
                expected_data = {"branch_id": expected_branch,
                                 "source_file_sha256": source_row["sourceFileSha256"],
                                 "source_row_start": str(source_row["excelRow"]),
                                 "content_hash": source_row["contentHash"],
                                 "full_name": full_name,
                                 "decision": ("link" if trace["status"] ==
                                              "match_existing_exact" else "create")}
                if contact["kind"] == "phone":
                    expected_data["phone"] = str(source_row["fields"]["phone"])
                else:
                    expected_data["email"] = str(source_row["fields"]["email"])
                if trace["status"] == "match_existing_exact":
                    expected_data["target_client_id"] = trace.get("targetClientId")
                    expected_data["expected_revision"] = trace.get("expectedRevision")
                    if (not ID.fullmatch(str(expected_data["target_client_id"])) or
                            type(expected_data["expected_revision"]) is not int or
                            expected_data["expected_revision"] < 1):
                        raise ValueError("CLIENT_LIVE_PACKET_TARGET_INVALID")
                elif (trace["status"] != "create_singleton" or
                      contact_counts[(contact["kind"], contact["value"])] != 1 or
                      "targetClientId" in trace or "expectedRevision" in trace):
                    raise ValueError("CLIENT_LIVE_PACKET_CREATE_INVALID")
                if data != expected_data:
                    raise ValueError("CLIENT_LIVE_PACKET_SOURCE_SEMANTICS_INVALID")
            packets.append({"tenant": tenant, "name": name, "rows": rows,
                            "sha256": packet["sha256"], "body": packet_body,
                            "path": packet_path})
            records.extend(rows)
    if (any(trace.get("packet") is not None for trace in provenance
            if trace["sourceKey"] not in packet_keys) or
            set(packet_keys) != {trace["sourceKey"] for trace in provenance if
                                 trace.get("helperCompatibility") ==
                                 "ready_for_live_preview"}):
        raise ValueError("CLIENT_LIVE_PACKET_COVERAGE_INVALID")
    observed = {"sourceRows": len(source_by_key),
                "candidateRows": sum(row["candidateRows"] for row in tenant_counts.values()),
                "readyRows": len(records),
                "nameReviewRows": len(review),
                "blockedRows": sum(row["blockedRows"] for row in tenant_counts.values()),
                "packetCount": len(packets)}
    if observed != expected_counts or any(manifest.get(key) != value for key, value in
                                          observed.items() if key != "packetCount"):
        raise ValueError("CLIENT_LIVE_REVIEWED_COUNTS_INVALID")
    return {"manifest": manifest, "manifestSha256": manifest_sha256,
            "packets": packets, "records": records, "counts": observed,
            "tenantCounts": tenant_counts, "sourcePaths": source_paths,
            "stagePaths": stage_paths, "stageShas": stage_shas}


def _value(row: dict[str, Any], name: str) -> Any:
    values = row.get("values", {}).get(name, [])
    return values[0] if type(values) is list and len(values) == 1 else None


def _active(value: Any) -> bool:
    return value is True or value in ("true", "1", 1)


def check_live(bundle: dict[str, Any], snapshot: dict[str, Any]) -> dict[str, Any]:
    """Read-only, non-atomic identity and mapping preflight for executable rows."""
    network_id = bundle["manifest"]["networkId"]
    handles = {"networks", "branches", "clients", "client_contacts", "external_ids"}
    if (type(snapshot) is not dict or snapshot.get("networkId") != network_id or
            snapshot.get("atomic") is not False or
            not handles <= set(snapshot) or
            any(type(snapshot[handle]) is not list for handle in handles)):
        raise ValueError("LIVE_IDENTITY_SNAPSHOT_INCOMPLETE")
    networks = [row for row in snapshot["networks"] if row.get("id") == network_id]
    if (len(networks) != 1 or _value(networks[0], "code") != NETWORK_CODE or
            not _active(_value(networks[0], "active"))):
        raise ValueError("LIVE_WORKING_NETWORK_INVALID")
    branches = {row["id"]: row for row in snapshot["branches"]}
    if len(branches) != len(snapshot["branches"]):
        raise ValueError("LIVE_BRANCH_ID_DUPLICATE")
    externals = snapshot["external_ids"]
    for tenant, details in bundle["manifest"]["tenants"].items():
        branch_id = details["branchId"]
        matching_branches = [row for row in snapshot["branches"] if
                             _value(row, "code") == f"YC-{tenant}"]
        branch = branches.get(branch_id)
        branch_links = [row for row in externals if
                        _value(row, "source_system") == "yclients" and
                        _value(row, "entity_kind") == "branches" and
                        _value(row, "external_id") == tenant]
        if (len(matching_branches) != 1 or branch is None or
                matching_branches[0]["id"] != branch_id or
                _value(branch, "network_id") != network_id or
                not _active(_value(branch, "active")) or
                len(branch_links) != 1 or
                _value(branch_links[0], "target_module") != "branches" or
                _value(branch_links[0], "target_record_id") != branch_id):
            raise ValueError("LIVE_WORKING_BRANCH_INVALID")
    clients = {row["id"]: row for row in snapshot["clients"]}
    if len(clients) != len(snapshot["clients"]):
        raise ValueError("LIVE_CLIENT_ID_DUPLICATE")
    by_contact: dict[tuple[str, str], set[str]] = defaultdict(set)
    for row in snapshot["client_contacts"]:
        if _active(_value(row, "active")):
            by_contact[(_value(row, "kind"), _value(row, "normalized_value"))].add(
                str(_value(row, "client_id")))
    by_external: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for row in externals:
        if (_value(row, "source_system") == "yclients" and
                _value(row, "entity_kind") == "clients"):
            by_external[(_value(row, "source_tenant"),
                         _value(row, "external_id"))].append(row)
    mapped_keys: set[str] = set()
    for packet in bundle["packets"]:
        tenant = packet["tenant"]
        for record in packet["rows"]:
            data = record["data"]
            if data["branch_id"] != bundle["manifest"]["tenants"][tenant]["branchId"]:
                raise ValueError("LIVE_PACKET_BRANCH_INVALID")
            if "phone" in data:
                from scripts.migration.yclients.resolve_legacy_visits import phone
                normalized = phone(data["phone"])
                contact = ("phone", "+" + normalized) if normalized else None
            else:
                from scripts.migration.yclients.resolve_legacy_visits import email
                normalized = email(data.get("email"))
                contact = ("email", normalized) if normalized else None
            if contact is None:
                raise ValueError("LIVE_PACKET_CONTACT_INVALID")
            owners = by_contact.get(contact, set())
            links = by_external.get((tenant, record["externalId"]), [])
            if len(links) > 1:
                raise ValueError("LIVE_CLIENT_MAPPING_DUPLICATE")
            if links:
                target_id = str(_value(links[0], "target_record_id"))
                if _value(links[0], "target_module") != "clients":
                    raise ValueError("LIVE_CLIENT_MAPPING_CONFLICT")
                if data["decision"] == "link" and target_id != data["target_client_id"]:
                    raise ValueError("LIVE_CLIENT_MAPPING_CONFLICT")
                mapped_keys.add(record["externalId"])
            elif data["decision"] == "link":
                target_id = data["target_client_id"]
            else:
                target_id = None
            if target_id is None:
                if owners:
                    raise ValueError("LIVE_CREATE_CONTACT_OWNED")
                continue
            target = clients.get(target_id)
            if (target is None or not _active(_value(target, "active")) or
                    _value(target, "merged_into_id") not in (None, "") or
                    _value(target, "network_id") != network_id or
                    list(name_tokens(_value(target, "full_name"))) !=
                    list(name_tokens(data["full_name"])) or
                    owners != {target_id}):
                raise ValueError("LIVE_LINK_IDENTITY_CHANGED")
            if data["decision"] == "link" and target.get("revision") != data["expected_revision"]:
                raise ValueError("LIVE_LINK_REVISION_CHANGED")
    return {"liveChecked": True, "snapshotAtomic": False,
            "plannedReadyRows": len(bundle["records"]),
            "alreadyMappedExactRows": len(mapped_keys),
            "unmappedRows": len(bundle["records"]) - len(mapped_keys),
            "mappedKeys": mapped_keys,
            "capturedAt": snapshot.get("capturedAt")}


class LiveAdapter:
    """CRM-host native reader and exact-attachment WF-27 transport."""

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
        if not ID.fullmatch(actor_id):
            raise ValueError("CLIENT_MIGRATION_ACTOR_INVALID")
        return actor_id

    def snapshot(self, network_id: str) -> dict[str, Any]:
        if not ID.fullmatch(network_id):
            raise ValueError("LIVE_NETWORK_ID_INVALID")
        from scripts.migration.yclients.live_catalog import in_network, records
        return {"networkId": network_id, "atomic": False,
                "capturedAt": datetime.now(timezone.utc).isoformat(),
                "networks": [row for row in records("networks") if row["id"] == network_id],
                **{handle: in_network(handle, network_id) for handle in
                   ("branches", "clients", "client_contacts", "external_ids")}}

    def runtime_proof(self) -> dict[str, Any]:
        stage_root = ROOT / ".runtime/yclients-client-source-proof-20260926"
        _private_directory(stage_root)
        stage_shas = {}
        for tenant in TRUSTED_STAGE_SHA256:
            file = stage_root / f"{tenant}.jsonl"
            _private_file(file)
            if file.stat().st_uid != stage_root.stat().st_uid:
                raise ValueError("CLIENT_TRUSTED_STAGE_OWNER_CHANGED")
            stage_shas[tenant] = _sha(file.read_bytes())
        return {
            "helperSha256": _sha((ROOT / "modules/domain/imports/yclients-client-reconcile.mjs").read_bytes()),
            "operationsSha256": _sha((ROOT / "modules/domain/operations/operations.mjs").read_bytes()),
            "stageShas": stage_shas,
        }

    def backup(self) -> str:
        from scripts.migration.yclients.live_catalog import backup
        return backup()

    def upload(self, body: bytes, name: str) -> tuple[str, str]:
        from scripts.migration.yclients.live_catalog import upload
        return upload(body, name)

    def attachment(self, attachment_id: str, actor_id: str) -> dict[str, Any]:
        from scripts.config.common import query, read_json
        if not ID.fullmatch(attachment_id) or not ID.fullmatch(actor_id):
            raise ValueError("CLIENT_ATTACHMENT_ID_INVALID")
        registry = read_json(ROOT / "config/generated/registry.json")
        row = json.loads(query(
            "SELECT coalesce(json_agg(json_build_object("
            "'id',id::text,'kind',kind,'relOwner',rel_owner::text,"
            "'relNamespace',rel_namespace::text,'url',url,'deletedAt',deleted_at)),"
            "'[]'::json) FROM compose_attachment WHERE id=" + attachment_id))
        if (len(row) != 1 or row[0].get("id") != attachment_id or
                row[0].get("kind") != "record" or
                row[0].get("relOwner") != actor_id or
                row[0].get("relNamespace") != str(registry["namespaceID"]) or
                row[0].get("deletedAt") is not None):
            raise ValueError("CLIENT_ATTACHMENT_CONTEXT_INVALID")
        storage = (ROOT / ".runtime/storage/compose").resolve(strict=True)
        path = Path(row[0]["url"]).resolve(strict=True)
        if (not path.is_relative_to(storage) or not path.is_file() or
                path.stat().st_size > 32 * 1024 * 1024):
            raise ValueError("CLIENT_ATTACHMENT_STORAGE_INVALID")
        body = path.read_bytes()
        return {"id": attachment_id, "sha256": _sha(body), "bytes": len(body)}

    def receipt(self, network_id: str, key: str) -> dict[str, Any] | None:
        from scripts.config.common import query
        if not ID.fullmatch(network_id) or not re.fullmatch(r"[A-Za-z0-9:._-]{8,200}", key):
            raise ValueError("CLIENT_RECEIPT_QUERY_INVALID")
        rows = json.loads(query(
            "SELECT coalesce(json_agg(json_build_object("
            "'operationKey',operation_key,'actorId',actor_id::text,'command',command,"
            "'requestHash',request_hash,'status',status,'response',response)), '[]'::json) "
            "FROM epilaniya_command_receipts WHERE network_id=" + network_id +
            " AND operation_key='" + key + "'"))
        if len(rows) > 1:
            raise ValueError("CLIENT_RECEIPT_DUPLICATE")
        return rows[0] if rows else None

    def command(self, code: str, key: str, body: dict[str, Any]) -> dict[str, Any]:
        if code != "WF-27":
            raise ValueError("CLIENT_COMMAND_CODE_INVALID")
        data = json.dumps({"operationKey": key, "request": body},
                          ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.configuration['domain_port']}/v1/actions/WF-27",
            data=data, method="POST", headers={"Authorization": "Bearer " + self.token,
                                               "Content-Type": "application/json",
                                               "Accept": "application/json"})
        try:
            response = urllib.request.urlopen(request, timeout=130)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return json.load(response)


def _canonical(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"), allow_nan=False).encode("utf-8")


def _runtime_proof(adapter: Any, stage_shas: dict[str, str] = TRUSTED_STAGE_SHA256
                   ) -> dict[str, Any]:
    proof = adapter.runtime_proof()
    expected = {"helperSha256": SOURCE_PROOF_HELPER_SHA256,
                "operationsSha256": SOURCE_PROOF_OPERATIONS_SHA256,
                "stageShas": stage_shas}
    if proof != expected:
        raise ValueError("CLIENT_LIVE_SOURCE_PROOF_DRIFT")
    return proof


def _ledger_context(bundle: dict[str, Any], actor_id: str,
                    proof: dict[str, Any]) -> dict[str, Any]:
    return {"format": LEDGER_FORMAT, "manifestSha256": bundle["manifestSha256"],
            "networkId": bundle["manifest"]["networkId"], "actorId": actor_id,
            "sourceProof": proof,
            "sourceXlsSha256": {tenant: details["source"]["xlsSha256"] for
                                 tenant, details in bundle["manifest"]["tenants"].items()},
            "packetCount": len(bundle["packets"])}


def _save_ledger(path: Path, state: dict[str, Any]) -> None:
    _private_directory(path.parent)
    if path.exists() or path.is_symlink():
        _private_file(path)
    fd, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    temp = Path(temp_name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(_canonical(state) + b"\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if temp.exists():
            temp.unlink()


def _load_ledger(path: Path, context: dict[str, Any]) -> dict[str, Any]:
    if path.exists() or path.is_symlink():
        _private_file(path)
        state = json.loads(path.read_bytes())
        if (type(state) is not dict or any(state.get(key) != value for key, value in
                                            context.items()) or
                type(state.get("sources")) is not dict or
                type(state.get("packets")) is not dict):
            raise ValueError("CLIENT_LEDGER_CONTEXT_DRIFT")
        return state
    state = {**context, "sources": {}, "packets": {}}
    _save_ledger(path, state)
    return state


def _attachment(adapter: Any, actor_id: str, body: bytes, name: str,
                expected_sha: str) -> dict[str, Any]:
    if _sha(body) != expected_sha:
        raise ValueError("CLIENT_ATTACHMENT_SOURCE_CHANGED")
    attachment_id, returned_sha = adapter.upload(body, name)
    if not ID.fullmatch(str(attachment_id)) or returned_sha != expected_sha:
        raise ValueError("CLIENT_ATTACHMENT_UPLOAD_MISMATCH")
    actual = adapter.attachment(str(attachment_id), actor_id)
    expected = {"id": str(attachment_id), "sha256": expected_sha,
                "bytes": len(body)}
    if actual != expected:
        raise ValueError("CLIENT_ATTACHMENT_READBACK_MISMATCH")
    return expected


def _check_saved_attachment(adapter: Any, actor_id: str,
                            attachment: dict[str, Any],
                            expected_sha: str, expected_size: int) -> None:
    if (type(attachment) is not dict or
            not ID.fullmatch(str(attachment.get("id", ""))) or
            attachment.get("sha256") != expected_sha or
            attachment.get("bytes") != expected_size or
            adapter.attachment(attachment["id"], actor_id) != attachment):
        raise ValueError("CLIENT_SAVED_ATTACHMENT_DRIFT")


def _envelope(key: str, request: dict[str, Any]) -> dict[str, Any]:
    if not re.fullmatch(r"[A-Za-z0-9:._-]{8,200}", key):
        raise ValueError("CLIENT_OPERATION_KEY_INVALID")
    return {"code": "WF-27", "operationKey": key, "request": request,
            "requestHash": _sha(_canonical({"code": "WF-27", "request": request}))}


def _journal(state: dict[str, Any], ledger_path: Path, packet: dict[str, Any],
             phase: str, envelope: dict[str, Any]) -> dict[str, Any]:
    if phase not in packet:
        packet[phase] = {"envelope": envelope, "attempts": 0}
        _save_ledger(ledger_path, state)
    elif packet[phase].get("envelope") != envelope:
        raise ValueError("CLIENT_LEDGER_ENVELOPE_DRIFT")
    return packet[phase]


def _receipt_result(receipt: dict[str, Any] | None, envelope: dict[str, Any],
                    actor_id: str) -> dict[str, Any] | None:
    if receipt is None:
        return None
    if (receipt.get("operationKey") != envelope["operationKey"] or
            receipt.get("actorId") != actor_id or
            receipt.get("command") != "WF-27" or
            receipt.get("requestHash") != envelope["requestHash"]):
        raise ValueError("CLIENT_RECEIPT_CONTEXT_CONFLICT")
    response = receipt.get("response")
    if (receipt.get("status") != 200 or type(response) is not dict or
            response.get("ok") is not True or type(response.get("result")) is not dict):
        raise ValueError("CLIENT_WF27_COMMAND_REJECTED")
    return response["result"]


def _execute(adapter: Any, state: dict[str, Any], ledger_path: Path,
             phase: dict[str, Any], live_recheck: Any) -> dict[str, Any]:
    envelope = phase["envelope"]
    network_id, actor_id = state["networkId"], state["actorId"]
    result = _receipt_result(adapter.receipt(network_id, envelope["operationKey"]),
                             envelope, actor_id)
    if result is not None:
        return result
    live_recheck()
    phase["attempts"] += 1
    _save_ledger(ledger_path, state)
    try:
        adapter.command("WF-27", envelope["operationKey"], envelope["request"])
    except Exception as exc:
        phase["lastTransportError"] = type(exc).__name__
        _save_ledger(ledger_path, state)
        raise RuntimeError("CLIENT_WF27_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE") from exc
    result = _receipt_result(adapter.receipt(network_id, envelope["operationKey"]),
                             envelope, actor_id)
    if result is None:
        raise RuntimeError("CLIENT_WF27_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE")
    return result


def _preview_result(result: dict[str, Any], count: int, skipped: int) -> str:
    preview_hash = result.get("previewHash")
    if (result.get("issues") != [] or
            result.get("counts") != {"yclients_client_links": count} or
            result.get("inserted") != 0 or result.get("skipped") != skipped or
            not SHA.fullmatch(str(preview_hash))):
        raise ValueError("CLIENT_WF27_PREVIEW_NOT_CLEAN")
    return preview_hash


def _key_base(bundle: dict[str, Any], packet: dict[str, Any], number: int) -> str:
    return (f"yclients:clients:{packet['tenant']}:"
            f"{bundle['manifestSha256'][:24]}:{number:03d}")


def _request(bundle: dict[str, Any], packet: dict[str, Any], source: dict[str, Any],
             packet_attachment: dict[str, Any]) -> dict[str, Any]:
    tenant = packet["tenant"]
    return {"networkId": bundle["manifest"]["networkId"], "mode": "preview",
            "sourceSystem": "yclients", "sourceTenant": tenant,
            "sourceFileIds": [source["id"], packet_attachment["id"]],
            "checksums": {source["id"]: source["sha256"],
                          packet_attachment["id"]: packet_attachment["sha256"]},
            "mappingVersion": bundle["manifest"]["tenants"][tenant]["mappingVersion"],
            "records": packet["rows"]}


def verify_backup(reference: str, expected: dict[str, str] | None = None
                  ) -> tuple[str, dict[str, str]]:
    """Bind apply to a restorable, private database+runtime backup."""
    path = Path(reference)
    if path.is_symlink():
        raise ValueError("CLIENT_BACKUP_REFERENCE_INVALID")
    try:
        folder = path.resolve(strict=True)
        backup_root = (ROOT / ".runtime/backups").resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise ValueError("CLIENT_BACKUP_REFERENCE_INVALID") from exc
    if folder.parent != backup_root:
        raise ValueError("CLIENT_BACKUP_REFERENCE_INVALID")
    _private_directory(folder)
    checksums = {}
    for name in ("database.dump", "runtime-private.tar.gz"):
        file = folder / name
        _private_file(file)
        if file.stat().st_size == 0:
            raise ValueError("CLIENT_BACKUP_FILE_EMPTY")
        checksums[name] = _sha(file.read_bytes())
    if expected is not None and checksums != expected:
        raise ValueError("CLIENT_BACKUP_BYTES_CHANGED")
    from scripts.runtime.runtime import PG_BIN
    try:
        subprocess.run([str(PG_BIN / "pg_restore"), "--list", str(folder / "database.dump")],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       timeout=120)
        with tarfile.open(folder / "runtime-private.tar.gz", "r:gz") as archive:
            if not archive.getmembers():
                raise ValueError("CLIENT_BACKUP_ARCHIVE_EMPTY")
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired,
            OSError, tarfile.TarError, EOFError) as exc:
        raise ValueError("CLIENT_BACKUP_UNRESTORABLE") from exc
    return str(folder), checksums


def _apply_result(result: dict[str, Any], count: int, preview_hash: str) -> None:
    inserted, skipped = result.get("inserted"), result.get("skipped")
    created, linked = result.get("createdClients"), result.get("linkedClients")
    if (result.get("issues") != [] or
            result.get("counts") != {"yclients_client_links": count} or
            result.get("previewHash") != preview_hash or
            type(inserted) is not int or type(skipped) is not int or
            inserted < 0 or skipped < 0 or inserted + skipped != count or
            type(created) is not int or type(linked) is not int or
            created < 0 or linked < 0 or created + linked != inserted or
            type(result.get("run")) is not dict):
        raise ValueError("CLIENT_WF27_APPLY_NOT_CLEAN")


def run_live(bundle: dict[str, Any], adapter: Any, ledger_path: Path, *,
             mode: str, max_packets: int,
             backup_verifier: Any | None = None) -> dict[str, Any]:
    """Journal exact preview/apply envelopes; resume only from bound receipts."""
    if mode not in ("preview", "apply"):
        raise ValueError("CLIENT_LIVE_MODE_INVALID")
    if (type(max_packets) is not int or not 1 <= max_packets <= len(bundle["packets"])):
        raise ValueError("CLIENT_PACKET_LIMIT_INVALID")
    _private_directory(ledger_path.parent)
    lock_path = ledger_path.with_name(ledger_path.name + ".lock")
    if lock_path.is_symlink():
        raise ValueError("CLIENT_LEDGER_LOCK_SYMLINK")
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        _private_file(lock_path)
        actor_id = adapter.actor_id()
        if not ID.fullmatch(actor_id):
            raise ValueError("CLIENT_ACTOR_INVALID")
        proof = _runtime_proof(adapter, bundle["stageShas"])
        context = _ledger_context(bundle, actor_id, proof)
        live = check_live(bundle, adapter.snapshot(context["networkId"]))
        if not ledger_path.exists() and live["mappedKeys"]:
            raise ValueError("CLIENT_UNLEDGERED_MAPPINGS_PRESENT")
        state = _load_ledger(ledger_path, context)
        packet_by_key = {row["externalId"]: packet["name"] for packet in bundle["packets"]
                         for row in packet["rows"]}
        if any("apply" not in state["packets"].get(packet_by_key[key], {}) for key in
               live["mappedKeys"]):
            raise ValueError("CLIENT_UNLEDGERED_MAPPINGS_PRESENT")
        backup_check = backup_verifier or verify_backup
        if "backup" in state:
            reference, hashes = backup_check(state["backup"]["reference"],
                                             state["backup"]["sha256"])
            if reference != state["backup"]["reference"] or hashes != state["backup"]["sha256"]:
                raise ValueError("CLIENT_SAVED_BACKUP_DRIFT")
        for number, packet in enumerate(bundle["packets"][:max_packets], 1):
            _runtime_proof(adapter, bundle["stageShas"])
            tenant, name = packet["tenant"], packet["name"]
            source_path = bundle["sourcePaths"][tenant]
            xls_sha = bundle["manifest"]["tenants"][tenant]["source"]["xlsSha256"]
            xls_bytes = source_path.read_bytes()
            if _sha(xls_bytes) != xls_sha:
                raise ValueError("CLIENT_SOURCE_XLS_CHANGED")
            source = state["sources"].get(tenant)
            if source is None:
                source = _attachment(adapter, actor_id, xls_bytes,
                                     f"yclients-clients-{tenant}.xls", xls_sha)
                state["sources"][tenant] = source
                _save_ledger(ledger_path, state)
            _check_saved_attachment(adapter, actor_id, source, xls_sha, len(xls_bytes))
            entry = state["packets"].get(name)
            if entry is None:
                entry = {"sha256": packet["sha256"], "rows": len(packet["rows"])}
                state["packets"][name] = entry
                _save_ledger(ledger_path, state)
            elif (entry.get("sha256") != packet["sha256"] or
                  entry.get("rows") != len(packet["rows"])):
                raise ValueError("CLIENT_LEDGER_PACKET_DRIFT")
            attachment = entry.get("attachment")
            if attachment is None:
                attachment = _attachment(adapter, actor_id, packet["body"],
                                         Path(name).name, packet["sha256"])
                entry["attachment"] = attachment
                _save_ledger(ledger_path, state)
            _check_saved_attachment(adapter, actor_id, attachment,
                                    packet["sha256"], len(packet["body"]))
            request = _request(bundle, packet, source, attachment)
            key = _key_base(bundle, packet, number) + ":preview"
            phase = _journal(state, ledger_path, entry, "preview", _envelope(key, request))
            before = check_live(bundle, adapter.snapshot(context["networkId"]))
            packet_keys = {row["externalId"] for row in packet["rows"]}
            if packet_keys & before["mappedKeys"] and "apply" not in entry:
                raise ValueError("CLIENT_UNLEDGERED_PACKET_MAPPING")
            def fresh_check() -> None:
                _runtime_proof(adapter, bundle["stageShas"])
                fresh = check_live(bundle, adapter.snapshot(context["networkId"]))
                if packet_keys & fresh["mappedKeys"] and "apply" not in entry:
                    raise ValueError("CLIENT_UNLEDGERED_PACKET_MAPPING")
                _check_saved_attachment(adapter, actor_id, source, xls_sha, len(xls_bytes))
                _check_saved_attachment(adapter, actor_id, attachment,
                                        packet["sha256"], len(packet["body"]))
            result = _execute(adapter, state, ledger_path, phase, fresh_check)
            if "apply" in entry:
                skipped = result.get("skipped")
                if type(skipped) is not int or not 0 <= skipped <= len(packet["rows"]):
                    raise ValueError("CLIENT_SAVED_PREVIEW_RECEIPT_INVALID")
            else:
                skipped = len(packet_keys & before["mappedKeys"])
            preview_hash = _preview_result(result, len(packet["rows"]), skipped)
            if entry.get("previewHash") not in (None, preview_hash):
                raise ValueError("CLIENT_LEDGER_PREVIEW_HASH_DRIFT")
            entry["previewHash"] = preview_hash
            _save_ledger(ledger_path, state)
            if mode == "preview":
                after = check_live(bundle, adapter.snapshot(context["networkId"]))
                if (packet_keys & after["mappedKeys"]) != (packet_keys & before["mappedKeys"]):
                    raise ValueError("CLIENT_PREVIEW_CHANGED_MAPPINGS")
                continue
            if "backup" not in state:
                reference, hashes = backup_check(adapter.backup(), None)
                state["backup"] = {"reference": reference, "sha256": hashes}
                _save_ledger(ledger_path, state)
            reference = state["backup"]["reference"]
            # A preview-only ledger can be resumed for apply, but any newly
            # mapped source key without an apply envelope is unledgered.
            if packet_keys & before["mappedKeys"] and "apply" not in entry:
                raise ValueError("CLIENT_UNLEDGERED_PACKET_MAPPING")
            apply_request = {**request, "mode": "apply", "confirm": True,
                             "previewHash": preview_hash,
                             "backupReference": reference}
            apply_phase = _journal(state, ledger_path, entry, "apply",
                                   _envelope(_key_base(bundle, packet, number) + ":apply",
                                             apply_request))
            def apply_recheck() -> None:
                fresh_check()
                current = check_live(bundle, adapter.snapshot(context["networkId"]))
                if packet_keys & current["mappedKeys"]:
                    raise ValueError("CLIENT_UNRECEIPTED_APPLY_MAPPING")
                backup_check(reference, state["backup"]["sha256"])
            applied = _execute(adapter, state, ledger_path, apply_phase, apply_recheck)
            _apply_result(applied, len(packet["rows"]), preview_hash)
            readback = check_live(bundle, adapter.snapshot(context["networkId"]))
            if not packet_keys <= readback["mappedKeys"]:
                raise ValueError("CLIENT_WF27_PACKET_READBACK_INCOMPLETE")
            entry["verified"] = True
            _save_ledger(ledger_path, state)
        if mode == "preview":
            return {"mode": "preview", "previewedPackets": max_packets,
                    "previewedRows": sum(len(item["rows"]) for item in
                                         bundle["packets"][:max_packets]),
                    "manifestSha256": bundle["manifestSha256"],
                    "liveApplyAuthorized": False}
        final = check_live(bundle, adapter.snapshot(context["networkId"]))
        selected_keys = {row["externalId"] for packet in bundle["packets"][:max_packets]
                         for row in packet["rows"]}
        if not selected_keys <= final["mappedKeys"]:
            raise ValueError("CLIENT_WF27_FINAL_READBACK_INCOMPLETE")
        return {"mode": "apply", "verifiedPackets": max_packets,
                "verifiedRows": len(selected_keys),
                "alreadyMappedExactRows": final["alreadyMappedExactRows"],
                "manifestSha256": bundle["manifestSha256"]}
    finally:
        os.close(lock_fd)


def run(manifest_path: Path, source_root: Path, plan_path: Path,
        snapshot_path: Path, revisions_path: Path, *,
        live_adapter: Any | None = None, live_snapshot_path: Path | None = None,
        apply: bool = False, manifest_sha256: str = REVIEWED_MANIFEST_SHA256,
        spec: prepared.Spec = prepared.Spec(),
        expected_counts: dict[str, int] = EXPECTED_COUNTS,
        expected_tenants: dict[str, dict[str, int]] = EXPECTED_TENANTS) -> dict[str, Any]:
    if apply:
        raise ValueError("CLIENT_APPLY_DISABLED_SOURCE_PROOF_NOT_DEPLOYED")
    if live_adapter is not None and live_snapshot_path is not None:
        raise ValueError("LIVE_SNAPSHOT_SOURCE_AMBIGUOUS")
    bundle = load_bundle(manifest_path, source_root, plan_path,
                         snapshot_path, revisions_path,
                         manifest_sha256=manifest_sha256, spec=spec,
                         expected_counts=expected_counts,
                         expected_tenants=expected_tenants)
    live = None
    if live_snapshot_path is not None:
        _private_file(live_snapshot_path)
        live = check_live(bundle, json.loads(live_snapshot_path.read_bytes()))
    elif live_adapter is not None:
        live = check_live(bundle, live_adapter.snapshot(spec.network_id))
    return {"mode": "inspect", "sourceValidated": True,
            "sourceXlsReparsed": True, "liveChecked": live is not None,
            "liveSnapshotSource": ("native" if live_adapter is not None else
                                   "private_file" if live_snapshot_path is not None else None),
            "liveSnapshotAtomic": False if live is not None else None,
            "liveSnapshotCapturedAt": live["capturedAt"] if live else None,
            "liveApplyAuthorized": False,
            "manifestSha256": manifest_sha256, **bundle["counts"],
            "tenantCounts": bundle["tenantCounts"],
            "alreadyMappedExactRows": live["alreadyMappedExactRows"] if live else None,
            "unmappedRows": live["unmappedRows"] if live else None}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    private = ROOT / ".runtime/yclients-client-multibranch-20260926"
    parser.add_argument("--manifest", type=Path,
                        default=private / "reconcile-packets" / "manifest.json")
    parser.add_argument("--source-root", type=Path,
                        default=ROOT / ".runtime/yclients-visits-multibranch-20260926")
    parser.add_argument("--plan", type=Path, default=private / "offline-plan.jsonl")
    parser.add_argument("--snapshot", type=Path, default=private / "crm-snapshot.json")
    parser.add_argument("--revisions", type=Path, default=private / "crm-client-revisions.json")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--live", action="store_true",
                        help="read-only CRM native snapshot, on CRM host only")
    source.add_argument("--live-snapshot", type=Path,
                        help="private, freshly captured native identity snapshot")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--inspect", action="store_true", help="source-only read-only default")
    mode.add_argument("--preview", action="store_true",
                      help="CRM-host exact WF-27 preview; no client mutation")
    mode.add_argument("--apply", action="store_true",
                      help="CRM-host WF-27 apply after reviewed preview and backup")
    parser.add_argument("--max-packets", type=int, default=1,
                        help="number of reviewed packets, starting at the first; default 1")
    parser.add_argument("--live-source-root", type=Path, default=private,
                        help="CRM-host directory containing <tenant>/clients.xls")
    parser.add_argument("--trusted-stage-root", type=Path,
                        default=ROOT / ".runtime/yclients-client-source-proof-20260926")
    parser.add_argument("--ledger", type=Path, default=private / "run-ledger.json")
    args = parser.parse_args()
    try:
        if args.preview or args.apply:
            if ROOT.resolve() != Path("/srv/epilaniya"):
                raise ValueError("CLIENT_LIVE_COMMAND_REQUIRES_CRM_HOST")
            if args.live or args.live_snapshot is not None:
                raise ValueError("CLIENT_LIVE_SNAPSHOT_FLAG_NOT_FOR_COMMAND")
            if args.ledger.absolute() != (private / "run-ledger.json").absolute():
                raise ValueError("CLIENT_LEDGER_PATH_NOT_CANONICAL")
            bundle = load_live_bundle(args.manifest, args.live_source_root,
                                      args.trusted_stage_root)
            result = run_live(bundle, LiveAdapter(), args.ledger,
                              mode="apply" if args.apply else "preview",
                              max_packets=args.max_packets)
        else:
            result = run(args.manifest, args.source_root, args.plan, args.snapshot,
                         args.revisions, live_adapter=LiveAdapter() if args.live else None,
                         live_snapshot_path=args.live_snapshot)
    except (ValueError, FileNotFoundError) as exc:
        parser.exit(1, f"CLIENT_PREFLIGHT_FAILED: {str(exc).split(':')[0]}\n")
    print(json.dumps(result, sort_keys=True))  # Counts and hashes only; no PII.


if __name__ == "__main__":
    main()
