#!/usr/bin/env python3
"""Build private WF-27 *preview* packets for read-only YCLIENTS visit archives.

No CRM mutation or source upload is performed here. Packet application requires
the original XLS plus exact packet as native attachments, workflow permission,
preview hash, backup reference and a separately verified target branch.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from typing import Any

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.resolve_legacy_visits import read_jsonl
from scripts.migration.yclients.stage_legacy_xls import _write_private


MAX_PACKET_BYTES = 900_000  # WF-27 attachment limit is 1 MiB.
MAX_PACKET_ROWS = 250
CANDIDATE_REASONS = frozenset({"UNIQUE_PHONE", "EXACT_PHONE_AND_NAME",
                               "UNIQUE_EMAIL", "EXACT_EMAIL_AND_NAME",
                               "VISIT_ONLY_PHONE_AND_NAME"})


def import_rows(visits: list[dict[str, Any]], resolutions: list[dict[str, Any]],
                branch_id: str, source_tenant: str) -> list[dict[str, Any]]:
    if not branch_id.isdigit() or not source_tenant.isdigit():
        raise ValueError("TARGET_OR_SOURCE_BRANCH_REQUIRED")
    by_key = {row["visitSourceKey"]: row for row in resolutions}
    if len(by_key) != len(resolutions) or len(resolutions) != len(visits):
        raise ValueError("RESOLUTION_SET_MISMATCH")
    output = []
    for visit in visits:
        key = visit["sourceKey"]
        match = by_key.get(key)
        if not match or match["sourceBranchYclientsId"] != source_tenant or visit[
            "sourceBranchYclientsId"] != source_tenant:
            raise ValueError("SOURCE_BRANCH_OR_RESOLUTION_MISMATCH")
        status = match["status"]
        source_client_key = match["clientSourceKey"]
        if (status == "candidate" and match["reason"] in CANDIDATE_REASONS
                and isinstance(source_client_key, str) and source_client_key
                and source_client_key != key):
            client_key = source_client_key
        elif (status == "review" and match["reason"] not in CANDIDATE_REASONS
              and source_client_key is None):
            client_key = None
        else:
            raise ValueError("RESOLUTION_REASON_MISMATCH")
        raw = visit["visit"]
        data = {
            "branch_id": branch_id, "source_key": key,
            "source_file_sha256": visit["sourceFileSha256"],
            "source_row_start": str(visit["excelRowStart"]),
            "source_row_end": str(visit["excelRowEnd"]),
            "content_hash": visit["contentHash"],
            "logical_candidate_key": visit["logicalCandidateKey"],
            "starts_at_local": raw["starts_at_local"].replace(" ", "T"),
            "visit_date_local": raw["starts_at_local"][:10],
            "employee_name": raw["employee_name"],
            "client_name": raw["client_name"],
            "status": raw["status"],
            "services_json": visit["services"],
            "source_visit_json": raw,
            "client_source_key": client_key,
            "review_state": "client_candidate" if client_key else "needs_review",
        }
        output.append({"module": "legacy_visits", "externalId": key, "data": data})
    return output


def packets(rows: list[dict[str, Any]]) -> list[bytes]:
    output: list[bytes] = []
    batch: list[dict[str, Any]] = []
    for row in rows:
        candidate = batch + [row]
        payload = json.dumps(candidate, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if batch and (len(candidate) > MAX_PACKET_ROWS or len(payload) > MAX_PACKET_BYTES):
            output.append(json.dumps(batch, ensure_ascii=False,
                                     separators=(",", ":")).encode("utf-8"))
            batch = [row]
            payload = json.dumps(batch, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        else:
            batch = candidate
        if len(payload) > MAX_PACKET_BYTES:
            raise ValueError("SINGLE_VISIT_EXCEEDS_PACKET_LIMIT")
    if batch:
        output.append(json.dumps(batch, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    return output


def build(visits_path: Path, resolutions_path: Path, branch_id: str,
          source_tenant: str, output_dir: Path) -> dict[str, Any]:
    visits = read_jsonl(visits_path)
    resolutions = read_jsonl(resolutions_path)
    rows = import_rows(visits, resolutions, branch_id, source_tenant)
    if output_dir.is_symlink():
        raise ValueError("OUTPUT_SYMLINK_FORBIDDEN")
    output_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    if output_dir.stat().st_mode & 0o077:
        raise ValueError("OUTPUT_DIRECTORY_NOT_PRIVATE")
    manifest: dict[str, Any] = {"format": "epilaniya.legacy-visit-wf27-packets.v1",
                                "sourceSystem": "yclients", "sourceTenant": source_tenant,
                                "targetBranchId": branch_id, "sourceFileSha256":
                                visits[0]["sourceFileSha256"] if visits else None,
                                "visitCount": len(rows), "packets": []}
    for index, payload in enumerate(packets(rows), start=1):
        name = f"legacy-visits-{index:03d}.json"
        _write_private(output_dir / name, payload.decode("utf-8") + "\n")
        count = len(json.loads(payload))
        manifest["packets"].append({"name": name, "count": count, "bytes": len(payload) + 1,
                                    "sha256": hashlib.sha256(payload + b"\n").hexdigest()})
    if sum(item["count"] for item in manifest["packets"]) != len(rows):
        raise ValueError("PACKET_COUNT_MISMATCH")
    _write_private(output_dir / "manifest.json", json.dumps(manifest, ensure_ascii=False,
                                                             indent=2) + "\n")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--visits-jsonl", type=Path, required=True)
    parser.add_argument("--resolutions-jsonl", type=Path, required=True)
    parser.add_argument("--target-branch-id", required=True)
    parser.add_argument("--source-tenant", required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    result = build(args.visits_jsonl, args.resolutions_jsonl,
                   args.target_branch_id, args.source_tenant, args.output_dir)
    print(json.dumps({"visitCount": result["visitCount"], "packetCount": len(result["packets"]),
                      "maxPacketBytes": max((p["bytes"] for p in result["packets"]),
                                            default=0)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
