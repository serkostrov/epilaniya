#!/usr/bin/env python3
"""Resume-safe WF-27 import of verified YCLIENTS visit-report rows.

Run on the CRM host after provisioning legacy_visits. This creates archival
source records only: never appointments, clients, sales or financial entries.
All uploads, operation keys and exact requests are persisted privately before
their first workflow call, so an uncertain response is retried unchanged.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.config.common import read_json
from scripts.migration.yclients.live_catalog import (ROOT, backup, canonical, in_network,
                                            records, sha, upload, value, workflow)

NETWORK_CODE = "EPILANIYA_MIGRATION_20260925"
STATE = ROOT / ".runtime/legacy-visit-archive-import-state.json"
FACTS = ("visits", "reservations", "scheduled_actions", "sales", "money_movements")


def save(state: dict) -> None:
    STATE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = STATE.with_suffix(".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(state, stream, ensure_ascii=False, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, STATE)


def count_facts(network_id: str) -> dict[str, int]:
    return {handle: len(in_network(handle, network_id)) for handle in FACTS}


def verify_target(network_id: str, branch_id: str, tenant: str) -> None:
    networks = [row for row in records("networks")
                if row["id"] == network_id and value(row, "code") == NETWORK_CODE]
    branches = [row for row in in_network("branches", network_id)
                if row["id"] == branch_id and value(row, "code") == "YC-" + tenant]
    mappings = [row for row in in_network("external_ids", network_id)
                if value(row, "source_system") == "yclients"
                and value(row, "entity_kind") == "branches"
                and value(row, "external_id") == tenant
                and value(row, "target_record_id") == branch_id]
    if len(networks) != 1 or len(branches) != 1 or len(mappings) != 1:
        raise RuntimeError("Working network, branch or source mapping mismatch")


def read_manifest(manifest_path: Path, source_path: Path) -> tuple[dict, list[tuple[dict, list]]]:
    manifest = read_json(manifest_path)
    if manifest.get("format") != "epilaniya.legacy-visit-wf27-packets.v1" or \
            manifest.get("sourceSystem") != "yclients" or \
            not str(manifest.get("sourceTenant", "")).isdigit() or \
            not str(manifest.get("targetBranchId", "")).isdigit():
        raise RuntimeError("Unrecognized manifest or missing branch")
    if sha(source_path.read_bytes()) != manifest.get("sourceFileSha256"):
        raise RuntimeError("Original XLS checksum mismatch")
    packets = []
    seen = set()
    for entry in manifest["packets"]:
        filename = entry["name"]
        if Path(filename).name != filename or not filename.endswith(".json"):
            raise RuntimeError("Invalid packet filename")
        payload = (manifest_path.parent / filename).read_bytes()
        if len(payload) != entry["bytes"] or sha(payload) != entry["sha256"]:
            raise RuntimeError("Packet checksum mismatch")
        rows = json.loads(payload)
        if not isinstance(rows, list) or len(rows) != entry["count"] or not rows:
            raise RuntimeError("Packet row count mismatch")
        for row in rows:
            key = row["externalId"]
            if key in seen or row["module"] != "legacy_visits" or \
                    row["data"]["branch_id"] != manifest["targetBranchId"] or \
                    row["data"]["source_file_sha256"] != manifest["sourceFileSha256"]:
                raise RuntimeError("Packet has duplicate, wrong module, branch or source")
            seen.add(key)
        packets.append((entry, rows))
    if len(seen) != manifest["visitCount"]:
        raise RuntimeError("Manifest total does not match unique visits")
    return manifest, packets


def readback(network_id: str, expected: list[dict]) -> int:
    wanted = {row["externalId"]: row["data"] for row in expected}
    found = {}
    for record in in_network("legacy_visits", network_id):
        key = value(record, "source_key")
        if key in wanted:
            if key in found:
                raise RuntimeError("Duplicate archive key on readback")
            found[key] = record
    if set(found) != set(wanted):
        raise RuntimeError("Archive readback keys do not match packet")
    for key, row in wanted.items():
        actual = found[key]
        for field in ("network_id", "branch_id", "content_hash", "source_file_sha256",
                      "source_row_start", "source_row_end", "visit_date_local"):
            expected_value = network_id if field == "network_id" else row[field]
            if str(value(actual, field)) != str(expected_value):
                raise RuntimeError("Archive readback field mismatch: " + field)
    return len(found)


def run(manifest_path: Path, source_path: Path, network_id: str) -> None:
    if not network_id.isdigit():
        raise RuntimeError("Numeric network ID required")
    manifest, packets = read_manifest(manifest_path, source_path)
    tenant = manifest["sourceTenant"]
    branch_id = manifest["targetBranchId"]
    verify_target(network_id, branch_id, tenant)
    fingerprint = sha(canonical(manifest).encode())
    existing = read_json(STATE) if STATE.exists() else None
    if existing and (existing["fingerprint"] != fingerprint or existing["networkId"] != network_id
                     or existing["sourcePath"] != str(source_path.resolve())):
        raise RuntimeError("Saved import context differs; do not retry with a new context")
    if existing is None:
        if in_network("legacy_visits", network_id):
            raise RuntimeError("Working-network archive already contains rows without this state")
        reference = backup()
        existing = {"fingerprint": fingerprint, "networkId": network_id,
                    "sourcePath": str(source_path.resolve()), "backupReference": reference,
                    "factsBefore": count_facts(network_id), "packets": {}}
        save(existing)
    state = existing
    if "sourceAttachment" not in state:
        file_id, digest = upload(source_path.read_bytes(), "yclients-visits-710247.xls")
        state["sourceAttachment"] = [file_id, digest]
        save(state)
    all_rows = []
    for number, (entry, rows) in enumerate(packets, start=1):
        all_rows.extend(rows)
        name = entry["name"]
        packet_state = state["packets"].get(name)
        if packet_state is None:
            packet_id, packet_sha = upload((manifest_path.parent / name).read_bytes(), name)
            source_id, source_sha = state["sourceAttachment"]
            request = {"networkId": network_id, "mode": "preview",
                       "sourceSystem": "yclients", "sourceTenant": tenant,
                       "sourceFileIds": [source_id, packet_id],
                       "checksums": {source_id: source_sha, packet_id: packet_sha},
                       "mappingVersion": "legacy-visit-archive-v1", "records": rows}
            packet_state = {"previewRequest": request,
                            "previewKey": f"legacy:visits:{tenant}:{number}:preview:" + uuid.uuid4().hex,
                            "applyKey": f"legacy:visits:{tenant}:{number}:apply:" + uuid.uuid4().hex}
            state["packets"][name] = packet_state
            save(state)
        if "applyRequest" not in packet_state:
            preview = workflow(packet_state["previewRequest"], packet_state["previewKey"])
            if preview["issues"] or preview["counts"] != {"legacy_visits": len(rows)}:
                codes = sorted({item.get("code", "UNKNOWN") for item in preview["issues"]})
                raise RuntimeError(f"Packet {number} preview failed: {codes}")
            packet_state["applyRequest"] = {**packet_state["previewRequest"], "mode": "apply",
                                           "previewHash": preview["previewHash"],
                                           "confirm": True,
                                           "backupReference": state["backupReference"]}
            save(state)
        result = workflow(packet_state["applyRequest"], packet_state["applyKey"])
        if result["issues"] or result["inserted"] + result["skipped"] != len(rows):
            raise RuntimeError(f"Packet {number} apply count mismatch")
        readback(network_id, rows)
        packet_state["verified"] = True
        save(state)
        if count_facts(network_id) != state["factsBefore"]:
            raise RuntimeError("Working-network business facts changed")
        print(json.dumps({"packet": number, "totalPackets": len(packets),
                          "verifiedRows": len(rows), "inserted": result["inserted"],
                          "skipped": result["skipped"]}), flush=True)
    readback(network_id, all_rows)
    if len(in_network("legacy_visits", network_id)) != manifest["visitCount"]:
        raise RuntimeError("Final archive count mismatch")
    if count_facts(network_id) != state["factsBefore"]:
        raise RuntimeError("Final business fact counts changed")
    print(json.dumps({"network": NETWORK_CODE, "sourceTenant": tenant,
                      "archived": len(all_rows), "packetsVerified": len(packets),
                      "businessFactsUnchanged": True}), flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True, type=Path)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--network-id", required=True)
    args = parser.parse_args()
    run(args.manifest, args.source, args.network_id)


if __name__ == "__main__":
    main()
