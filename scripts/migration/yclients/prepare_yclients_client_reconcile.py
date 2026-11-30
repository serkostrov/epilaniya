#!/usr/bin/env python3
"""Prepare private, offline WF-27 YCLIENTS client-reconcile packets.

The pinned XLS bytes, staged JSONL, offline plan and non-atomic CRM snapshots are
independently reconciled before any output is written. The resulting JSON arrays
are *not* an apply authorization: WF-27 must attach the exact XLS and packet,
preview and recheck the current transactional identity state before apply.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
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
from scripts.migration.yclients.resolve_legacy_visits import email, name_tokens, phone
from scripts.migration.yclients.stage_legacy_xls import CLIENT_FIELDS, CLIENT_HEADER, digest, parse_clients, source_key


NETWORK_ID = "515236727552475137"
PLAN_SHA256 = "a9e8cc976369ded3b1c4efe7c5b9b708ef0cb1be7d8fac2943b2a4f887c4bf8c"
SNAPSHOT_SHA256 = "dabfb73b0ec694633feb2b24c6e1b4f0f9bf5e41372eb8598001ecc757a9d99a"
REVISIONS_SHA256 = "d8b82bb10d92506d661f93bc2ad7676cef1219914e89e1eb30c1fcd00ae05876"
SOURCE_PINS = {
    "1039752": ("6ec8c245abbc39511db0596a38ea6b48f743e2d9ce87bf26d491b6463152b335", 779),
    "641454": ("97823114a3b476281bcfaab5347f9d99ab676ad95c305f5cdf54cbc2f06f9b5e", 6221),
    "705004": ("d997049e3b80b1690977d61cce9f673ea9b3459b07e933069cf70dc696efca0a", 2171),
}
EXPECTED_STATUSES = {
    "match_existing_exact": 2168,
    "create_singleton": 3714,
    "repeated_source_contact": 1126,
    "existing_name_conflict": 409,
    "needs_full_name": 1740,
    "needs_contact": 14,
}
READY_STATUSES = frozenset(("match_existing_exact", "create_singleton"))
FORMAT = "epilaniya.yclients-client-reconcile-packets.v1"
MAX_PACKET_ROWS = 100
MAX_PACKET_BYTES = 900_000  # Strictly below the native 1 MiB attachment bound.
PLAN_FIELDS = frozenset(("branchId", "candidateClientId", "contact", "excelRow",
                         "fullName", "nameTokens", "sourceContentHash",
                         "sourceFileSha256", "sourceKey", "sourceTenant", "status"))


@dataclass(frozen=True)
class Spec:
    network_id: str = NETWORK_ID
    plan_sha256: str = PLAN_SHA256
    snapshot_sha256: str = SNAPSHOT_SHA256
    revisions_sha256: str = REVISIONS_SHA256
    source_pins: dict[str, tuple[str, int]] | None = None
    expected_statuses: dict[str, int] | None = None

    def pins(self) -> dict[str, tuple[str, int]]:
        return SOURCE_PINS if self.source_pins is None else self.source_pins

    def statuses(self) -> dict[str, int]:
        return EXPECTED_STATUSES if self.expected_statuses is None else self.expected_statuses


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def json_bytes(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"), allow_nan=False).encode("utf-8")


def checked_json(path: Path, expected_sha: str, code: str) -> tuple[Any, str]:
    raw = path.read_bytes()
    actual = sha256(raw)
    if actual != expected_sha:
        raise ValueError(code)
    return json.loads(raw), actual


def checked_jsonl(path: Path, expected_sha: str, code: str) -> tuple[list[dict[str, Any]], str]:
    raw = path.read_bytes()
    actual = sha256(raw)
    if actual != expected_sha:
        raise ValueError(code)
    rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
    if not all(type(row) is dict for row in rows):
        raise ValueError("JSONL_ROW_INVALID")
    return rows, actual


def load_pinned_xls_rows(contents: bytes) -> list[list[Any]]:
    """Parse the same bytes that passed SHA-256, without a path TOCTOU window."""
    try:
        import xlrd  # type: ignore[import-not-found]
    except ImportError as exc:
        raise ValueError("XLS_REQUIRES_XLRD_2_0_2") from exc
    book = xlrd.open_workbook(file_contents=contents, ignore_workbook_corruption=True)
    if book.nsheets != 1:
        raise ValueError("XLS_EXPECTED_ONE_SHEET")
    sheet = book.sheet_by_index(0)
    if sheet.ncols != len(CLIENT_FIELDS):
        raise ValueError("XLS_COLUMN_COUNT_CHANGED")
    for col, label in CLIENT_HEADER.items():
        if str(sheet.cell_value(0, col)).strip() != label:
            raise ValueError("XLS_HEADER_CHANGED")
    return [sheet.row_values(i) for i in range(1, sheet.nrows)]


def source_rows(source_root: Path, spec: Spec) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    """Reparse every XLS row, then require byte-for-byte equivalent staged rows."""
    indexed: dict[str, dict[str, Any]] = {}
    sources: dict[str, Any] = {}
    for tenant, (file_sha, expected_rows) in spec.pins().items():
        branch_dir = source_root / tenant
        xls_path = branch_dir / "clients.xls"
        xls_bytes = xls_path.read_bytes()
        if sha256(xls_bytes) != file_sha:
            raise ValueError("SOURCE_XLS_SHA256_MISMATCH")
        parsed = parse_clients(load_pinned_xls_rows(xls_bytes), file_sha, tenant)
        if len(parsed) != expected_rows:
            raise ValueError("SOURCE_XLS_ROW_COUNT_MISMATCH")
        staged_path = branch_dir / "stage" / f"clients-{file_sha}.jsonl"
        stage_bytes = staged_path.read_bytes()
        staged = [json.loads(line) for line in stage_bytes.splitlines() if line.strip()]
        if staged != parsed:
            raise ValueError("SOURCE_STAGE_XLS_MISMATCH")
        for row in parsed:
            if (type(row["excelRow"]) is not int or
                    row["sourceKey"] != source_key("client", file_sha, row["excelRow"], tenant) or
                    set(row["fields"]) != set(CLIENT_FIELDS) or
                    row["contentHash"] != digest(row["fields"]) or
                    row["sourceFileSha256"] != file_sha or
                    row["sourceBranchYclientsId"] != tenant or
                    row["sourceKind"] != "yclients_client_report"):
                raise ValueError("SOURCE_ROW_PROVENANCE_INVALID")
            if row["sourceKey"] in indexed:
                raise ValueError("SOURCE_ROW_KEY_DUPLICATE")
            indexed[row["sourceKey"]] = row
        sources[tenant] = {"xlsSha256": file_sha, "xlsBytes": len(xls_bytes),
                           "stageSha256": sha256(stage_bytes), "rows": len(parsed)}
    return indexed, sources


def _source_identity(fields: dict[str, Any]) -> tuple[str, list[str], dict[str, str] | None]:
    full_name = " ".join(str(fields.get(key) or "").strip() for key in
                         ("last_name", "first_name", "middle_name") if fields.get(key)).strip()
    # The reviewed offline plan deliberately represents a one-token name as
    # unresolved (empty tokens), even though the raw fullName is preserved.
    raw_tokens = list(name_tokens(full_name))
    tokens = raw_tokens if len(raw_tokens) >= 2 else []
    number = phone(fields.get("phone"))
    address = email(fields.get("email")) if not number else None
    contact = ({"kind": "phone", "value": "+" + number} if number else
               {"kind": "email", "value": address} if address else None)
    return full_name, tokens, contact


def _helper_contact_compatible(fields: dict[str, Any], contact: dict[str, str]) -> bool:
    """Mirror the narrower JS helper input acceptance before labeling a packet ready."""
    if contact["kind"] == "phone":
        raw = str(fields["phone"]).strip()
        if not re.fullmatch(r"\+?[0-9\s().-]+", raw):
            return False
        digits = re.sub(r"[^0-9]", "", raw)
        return (len(digits) == 11 and digits[0] in "78" and
                len(set(digits[1:])) > 1 and "+7" + digits[1:] == contact["value"])
    raw = str(fields["email"]).strip().lower()
    if len(raw) > 254 or raw.count("@") != 1 or re.search(r"\s", raw):
        return False
    local, domain = raw.split("@")
    if (not local or local.startswith(".") or local.endswith(".") or ".." in local or
            not re.fullmatch(r"[A-Za-z0-9_.!#$%&'*+/=?^`{|}~-]+", local)):
        return False
    labels = domain.split(".")
    return (len(labels) >= 2 and bool(re.search(r"[a-z]", labels[-1])) and
            all(label and not label.startswith("-") and not label.endswith("-") and
                re.fullmatch(r"[a-z0-9-]+", label) for label in labels) and
            raw == contact["value"])


def snapshot_identity(snapshot: Any, revisions: Any, spec: Spec
                      ) -> tuple[dict[str, str], dict[str, Any], dict[tuple[str, str], set[str]]]:
    if (type(snapshot) is not dict or snapshot.get("format") !=
            "epilaniya.amocrm-reconciliation-snapshot.v1" or
            snapshot.get("networkId") != spec.network_id or
            snapshot.get("atomic") is not False or
            type(snapshot.get("branches")) is not list or
            type(snapshot.get("clients")) is not list or
            type(snapshot.get("clientContacts")) is not list or
            type(revisions) is not dict or revisions.get("networkId") != spec.network_id or
            type(revisions.get("revisions")) is not dict):
        raise ValueError("CRM_SNAPSHOT_CONTEXT_INVALID")
    branches: dict[str, str] = {}
    for tenant in spec.pins():
        matches = [row for row in snapshot["branches"] if type(row) is dict and
                   row.get("code") == f"YC-{tenant}" and row.get("active") is True]
        if len(matches) != 1 or not re.fullmatch(r"[1-9][0-9]*", str(matches[0].get("id", ""))):
            raise ValueError("CRM_BRANCH_MAPPING_INVALID")
        branches[tenant] = matches[0]["id"]
    all_clients = snapshot["clients"]
    clients = {row["id"]: row for row in all_clients if type(row) is dict and
               row.get("active") is True and not row.get("mergedIntoId")}
    if len({row.get("id") for row in all_clients if type(row) is dict}) != len(all_clients):
        raise ValueError("CRM_CLIENT_ID_DUPLICATE")
    revs = revisions["revisions"]
    if (set(revs) != {row.get("id") for row in all_clients} or
            any(type(value) is not int or value < 1 for value in revs.values())):
        raise ValueError("CRM_REVISIONS_INVALID")
    owners: dict[tuple[str, str], set[str]] = defaultdict(set)
    for row in snapshot["clientContacts"]:
        if type(row) is not dict:
            raise ValueError("CRM_CONTACT_INVALID")
        if row.get("active") is True and row.get("clientId") in clients:
            key = (row.get("kind"), row.get("normalizedValue"))
            owners[key].add(row["clientId"])
    return branches, clients, owners


def verified_plan(plan: list[dict[str, Any]], source: dict[str, dict[str, Any]],
                  branches: dict[str, str], clients: dict[str, Any],
                  owners: dict[tuple[str, str], set[str]], revisions: dict[str, int],
                  spec: Spec) -> tuple[dict[str, list[tuple[dict[str, Any], dict[str, Any]]]],
                                       list[dict[str, Any]], Counter[str]]:
    if len(plan) != len(source):
        raise ValueError("PLAN_SOURCE_ROW_COUNT_MISMATCH")
    contacts = Counter()
    identities: dict[str, tuple[str, list[str], dict[str, str] | None]] = {}
    for source_key, row in source.items():
        identity = _source_identity(row["fields"])
        identities[source_key] = identity
        if identity[2]:
            contacts[(identity[2]["kind"], identity[2]["value"])] += 1
    selected: dict[str, list[tuple[dict[str, Any], dict[str, Any]]]] = {
        tenant: [] for tenant in spec.pins()}
    provenance: list[dict[str, Any]] = []
    counts: Counter[str] = Counter()
    seen: set[str] = set()
    for entry in plan:
        if set(entry) != PLAN_FIELDS or entry["sourceKey"] in seen:
            raise ValueError("PLAN_ROW_SHAPE_INVALID")
        source_key = entry["sourceKey"]
        seen.add(source_key)
        row = source.get(source_key)
        if row is None:
            raise ValueError("PLAN_SOURCE_KEY_INVALID")
        tenant = row["sourceBranchYclientsId"]
        full_name, tokens, contact = identities[source_key]
        if (entry["sourceTenant"] != tenant or
                entry["branchId"] != branches[tenant] or
                type(entry["excelRow"]) is not int or
                entry["excelRow"] != row["excelRow"] or
                entry["sourceFileSha256"] != row["sourceFileSha256"] or
                entry["sourceContentHash"] != row["contentHash"] or
                entry["fullName"] != full_name or
                entry["nameTokens"] != tokens or entry["contact"] != contact):
            raise ValueError("PLAN_SOURCE_ROW_MISMATCH")
        contact_key = (contact["kind"], contact["value"]) if contact else None
        active_owners = owners.get(contact_key, set()) if contact_key else set()
        matches = [client_id for client_id in active_owners if
                   list(name_tokens(clients[client_id]["fullName"])) == tokens]
        if not contact:
            status, target = "needs_contact", None
        elif len(tokens) < 2:
            status, target = "needs_full_name", None
        elif len(active_owners) == 1 and len(matches) == 1:
            status, target = "match_existing_exact", matches[0]
        elif active_owners:
            status, target = "existing_name_conflict", None
        elif contacts[contact_key] > 1:
            status, target = "repeated_source_contact", None
        else:
            status, target = "create_singleton", None
        if entry["status"] != status or entry["candidateClientId"] != target:
            raise ValueError("PLAN_CLASSIFICATION_MISMATCH")
        counts[status] += 1
        trace = {"sourceTenant": tenant, "sourceFileSha256": row["sourceFileSha256"],
                 "excelRow": row["excelRow"], "sourceKey": source_key,
                 "contentHash": row["contentHash"], "status": status,
                 "packet": None, "packetRow": None}
        if target:
            trace["targetClientId"] = target
            trace["expectedRevision"] = revisions[target]
        if status in READY_STATUSES:
            fields = row["fields"]
            data: dict[str, Any] = {
                "branch_id": branches[tenant], "source_file_sha256": row["sourceFileSha256"],
                "source_row_start": str(row["excelRow"]), "content_hash": row["contentHash"],
                "full_name": full_name,
                "decision": "link" if status == "match_existing_exact" else "create",
            }
            if contact["kind"] == "phone":
                data["phone"] = str(fields["phone"])
            else:
                data["email"] = str(fields["email"])
            if target:
                data["target_client_id"] = target
                data["expected_revision"] = revisions[target]
            record = {"module": "yclients_client_links", "externalId": source_key,
                      "data": data}
            name_issue = (len(full_name) > 240 or bool(re.search(r"[0-9@]", full_name)))
            contact_issue = not _helper_contact_compatible(fields, contact)
            incompatible = name_issue or contact_issue
            if incompatible:
                trace["helperCompatibility"] = "manual_review_required"
                if contact_issue:
                    trace["reviewReason"] = "contact_helper_mismatch"
            else:
                trace["helperCompatibility"] = "ready_for_live_preview"
            selected[tenant].append((record, trace))
        provenance.append(trace)
    if len(seen) != len(source) or dict(counts) != spec.statuses():
        raise ValueError("PLAN_COVERAGE_OR_COUNTS_MISMATCH")
    return selected, provenance, counts


def packet_batches(records: list[dict[str, Any]]) -> list[bytes]:
    batches: list[bytes] = []
    current: list[dict[str, Any]] = []
    for record in records:
        trial = current + [record]
        payload = json_bytes(trial) + b"\n"
        if current and (len(trial) > MAX_PACKET_ROWS or len(payload) > MAX_PACKET_BYTES):
            batches.append(json_bytes(current) + b"\n")
            current = [record]
        else:
            current = trial
        if len(json_bytes(current)) + 1 > MAX_PACKET_BYTES:
            raise ValueError("CLIENT_ROW_EXCEEDS_PACKET_LIMIT")
    if current:
        batches.append(json_bytes(current) + b"\n")
    if any(len(payload) >= 1024 * 1024 for payload in batches):
        raise ValueError("CLIENT_PACKET_EXCEEDS_NATIVE_LIMIT")
    return batches


def _private_write(path: Path, payload: bytes) -> None:
    missing: list[Path] = []
    cursor = path.parent
    while not cursor.exists():
        missing.append(cursor)
        cursor = cursor.parent
    for directory in reversed(missing):
        directory.mkdir(mode=0o700)
    if stat.S_IMODE(path.parent.stat().st_mode) != 0o700:
        raise ValueError("OUTPUT_DIRECTORY_NOT_PRIVATE")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(payload)
        stream.flush()
        os.fsync(stream.fileno())


def prepare(plan_path: Path, snapshot_path: Path, revisions_path: Path,
            source_root: Path, output_dir: Path, *, spec: Spec = Spec()) -> dict[str, Any]:
    """Validate all inputs first; create only a new private output directory."""
    plan, plan_sha = checked_jsonl(plan_path, spec.plan_sha256, "PLAN_SHA256_MISMATCH")
    snapshot, snapshot_sha = checked_json(snapshot_path, spec.snapshot_sha256,
                                          "SNAPSHOT_SHA256_MISMATCH")
    revisions, revisions_sha = checked_json(revisions_path, spec.revisions_sha256,
                                            "REVISIONS_SHA256_MISMATCH")
    source, source_info = source_rows(source_root, spec)
    branches, clients, owners = snapshot_identity(snapshot, revisions, spec)
    summary_path = plan_path.with_name("offline-plan-summary.json")
    if summary_path.exists():
        summary = json.loads(summary_path.read_bytes())
        if (summary.get("planSha256") != plan_sha or
                summary.get("snapshotSha256") != snapshot_sha or
                summary.get("sourceRows") != len(source) or
                summary.get("applyGate") is not False or
                summary.get("statuses") != spec.statuses()):
            raise ValueError("PLAN_SUMMARY_MISMATCH")
    selected, provenance, counts = verified_plan(
        plan, source, branches, clients, owners, revisions["revisions"], spec)
    files: dict[str, bytes] = {}
    tenants: dict[str, Any] = {}
    for tenant in spec.pins():
        entries = sorted(selected[tenant], key=lambda item: int(item[0]["data"]["source_row_start"]))
        ready = [(record, trace) for record, trace in entries if
                 trace["helperCompatibility"] == "ready_for_live_preview"]
        review = [(record, trace) for record, trace in entries if
                  trace["helperCompatibility"] != "ready_for_live_preview"]
        packet_info = []
        for cohort, cohort_entries in (("ready", ready),):
            payloads = packet_batches([record for record, _ in cohort_entries])
            offset = 0
            for number, payload in enumerate(payloads, 1):
                rows = json.loads(payload)
                name = f"{tenant}/{cohort}/client-reconcile-{number:03d}.json"
                files[name] = payload
                for row_number, (_, trace) in enumerate(cohort_entries[offset:offset + len(rows)]):
                    trace["packet"] = name
                    trace["packetRow"] = row_number
                offset += len(rows)
                packet_info.append({"name": name, "sha256": sha256(payload),
                                    "bytes": len(payload), "rows": len(rows),
                                    "cohort": cohort})
        # Exact source names remain in the private XLS and staged JSONL. Their
        # source keys stay in the review manifest, never in an executable packet.
        for record, trace in review:
            if "reviewReason" not in trace:
                trace["reviewReason"] = ("digit_name" if re.search(
                    r"[0-9@]", record["data"]["full_name"]) else "name_length")
        tenants[tenant] = {"branchId": branches[tenant], "source": source_info[tenant],
                           "candidateRows": len(entries), "readyRows": len(ready),
                           "nameReviewRows": len(review),
                           "blockedRows": source_info[tenant]["rows"] - len(entries),
                           "mappingVersion": f"yclients-clients-{tenant}-20260926-v1",
                           "packets": packet_info}
    provenance.sort(key=lambda trace: (trace["sourceTenant"], trace["excelRow"]))
    provenance_payload = b"".join(json_bytes(row) + b"\n" for row in provenance)
    files["row-provenance.jsonl"] = provenance_payload
    review_payload = b"".join(json_bytes(row) + b"\n" for row in provenance
                              if row.get("reviewReason"))
    files["review-manifest.jsonl"] = review_payload
    all_packets = [item for value in tenants.values() for item in value["packets"]]
    if (sum(item["rows"] for item in all_packets) !=
            sum(value["readyRows"] for value in tenants.values()) or
            sum(value["blockedRows"] for value in tenants.values()) !=
            len(source) - sum(counts[s] for s in READY_STATUSES) or
            any(row["packet"] is not None for row in provenance if row["status"] not in READY_STATUSES)):
        raise ValueError("PACKET_RECONCILIATION_FAILED")
    manifest = {
        "format": FORMAT, "mode": "offline_review_only", "networkId": spec.network_id,
        "snapshotAtomic": False, "liveApplyAuthorized": False,
        "planSha256": plan_sha, "snapshotSha256": snapshot_sha,
        "revisionsSha256": revisions_sha,
        "sourceRows": len(source), "statusCounts": dict(sorted(counts.items())),
        "candidateRows": sum(counts[s] for s in READY_STATUSES),
        "blockedRows": len(source) - sum(counts[s] for s in READY_STATUSES),
        "readyRows": sum(value["readyRows"] for value in tenants.values()),
        "nameReviewRows": sum(value["nameReviewRows"] for value in tenants.values()),
        "provenance": {"name": "row-provenance.jsonl",
                       "sha256": sha256(provenance_payload), "rows": len(provenance),
                       "sourceFieldNames": list(CLIENT_FIELDS)},
        "reviewManifest": {"name": "review-manifest.jsonl",
                           "sha256": sha256(review_payload),
                           "rows": sum(value["nameReviewRows"] for value in tenants.values())},
        "tenants": tenants,
    }
    manifest_payload = json_bytes(manifest) + b"\n"
    files["manifest.json"] = manifest_payload
    if output_dir.exists() or output_dir.is_symlink():
        raise ValueError("OUTPUT_ALREADY_EXISTS")
    parent = output_dir.parent
    if (not parent.is_dir() or parent.is_symlink() or
            stat.S_IMODE(parent.stat().st_mode) != 0o700):
        raise ValueError("OUTPUT_PARENT_NOT_PRIVATE")
    temp = Path(tempfile.mkdtemp(prefix=".client-reconcile-", dir=parent))
    try:
        for name, payload in files.items():
            _private_write(temp / name, payload)
        os.rename(temp, output_dir)
    except BaseException:
        shutil.rmtree(temp)
        raise
    return {"sourceRows": len(source), "candidateRows": manifest["candidateRows"],
            "blockedRows": manifest["blockedRows"], "readyRows": manifest["readyRows"],
            "nameReviewRows": manifest["nameReviewRows"],
            "candidateRowsByTenant": {tenant: value["candidateRows"] for tenant, value in tenants.items()},
            "packetCount": len(all_packets), "manifestSha256": sha256(manifest_payload)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", type=Path, default=Path(
        ".runtime/yclients-client-multibranch-20260926/offline-plan.jsonl"))
    parser.add_argument("--snapshot", type=Path, default=Path(
        ".runtime/yclients-client-multibranch-20260926/crm-snapshot.json"))
    parser.add_argument("--revisions", type=Path, default=Path(
        ".runtime/yclients-client-multibranch-20260926/crm-client-revisions.json"))
    parser.add_argument("--source-root", type=Path, default=Path(
        ".runtime/yclients-visits-multibranch-20260926"))
    parser.add_argument("--output-dir", type=Path, default=Path(
        ".runtime/yclients-client-multibranch-20260926/reconcile-packets"))
    args = parser.parse_args()
    try:
        result = prepare(args.plan, args.snapshot, args.revisions, args.source_root,
                         args.output_dir)
    except (ValueError, FileNotFoundError) as exc:
        parser.exit(1, f"PREPARATION_FAILED: {str(exc).split(':')[0]}\n")
    print(json.dumps(result, sort_keys=True))  # Aggregate counts and hashes only.


if __name__ == "__main__":
    main()
