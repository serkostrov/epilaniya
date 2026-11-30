#!/usr/bin/env python3
"""One restart-safe synthetic TEST-only proof of the archival WF-27 path."""
from __future__ import annotations

import hashlib
import json
import os
import sys
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.live_catalog import (ROOT, backup, canonical, in_network,
                                            sha, upload, value, workflow)
from scripts.config.common import read_json


STATE = ROOT / ".runtime/legacy-xls-test-pilot.json"
SOURCE = b"Epilaniya synthetic legacy archive TEST source v1\n"


def save(state: dict) -> None:
    STATE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = STATE.with_suffix(".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(state, stream, ensure_ascii=False, sort_keys=True)
    os.replace(temporary, STATE)


def counts(network_id: str) -> dict[str, int]:
    return {handle: len(in_network(handle, network_id)) for handle in
            ("visits", "reservations", "scheduled_actions", "sales", "money_movements")}


def main() -> None:
    fixture = read_json(ROOT / ".runtime/test-fixture.json")
    network_id = str(fixture["networkId"])
    branch_id = str(fixture["branchA"])
    if not network_id.isdigit() or not branch_id.isdigit():
        raise RuntimeError("TEST fixture IDs are invalid")
    digest = hashlib.sha256(SOURCE).hexdigest()
    key = sha(b"TEST legacy visit report row 3 v1")
    row = {"module": "legacy_visits", "externalId": key, "data": {
        "branch_id": branch_id, "source_key": key, "source_file_sha256": digest,
        "source_row_start": "3", "source_row_end": "3", "content_hash": sha(b"TEST visit content v1"),
        "logical_candidate_key": sha(b"TEST logical visit v1"),
        "starts_at_local": "2026-09-24T12:00:00", "visit_date_local": "2026-09-24",
        "employee_name": "TEST мастер", "client_name": "TEST клиент", "status": "TEST архив",
        "services_json": [{"excelRow": 3, "service_name": "TEST услуга"}],
        "source_visit_json": {"starts_at_local": "2026-09-24 12:00:00",
                              "client_name": "TEST клиент"},
        "review_state": "needs_review"}}
    rows = [row]
    fingerprint = sha(canonical(rows).encode())
    state = read_json(STATE) if STATE.exists() else None
    if state and (state["fingerprint"] != fingerprint or state["networkId"] != network_id):
        raise RuntimeError("Saved TEST operation differs; do not retry with new context")
    if state is None:
        baseline = counts(network_id)
        reference = backup()
        source_id, source_sha = upload(SOURCE, "test-legacy-source.txt")
        packet_id, packet_sha = upload(canonical(rows).encode(), "test-legacy-packet.json")
        request = {"networkId": network_id, "mode": "preview", "sourceSystem": "test",
                   "sourceTenant": "test-legacy-xls-pilot-v1", "sourceFileIds": [source_id, packet_id],
                   "checksums": {source_id: source_sha, packet_id: packet_sha},
                   "mappingVersion": "legacy-archive-test-v1", "records": rows}
        state = {"fingerprint": fingerprint, "networkId": network_id,
                 "backupReference": reference, "baseline": baseline,
                 "previewRequest": request, "previewKey": "legacy:test:preview:" + uuid.uuid4().hex,
                 "applyKey": "legacy:test:apply:" + uuid.uuid4().hex}
        save(state)
    if "applyRequest" not in state:
        preview = workflow(state["previewRequest"], state["previewKey"])
        if preview["issues"] or preview["counts"] != {"legacy_visits": 1}:
            raise RuntimeError("TEST archive preview failed; no apply")
        state["applyRequest"] = {**state["previewRequest"], "mode": "apply",
                                 "previewHash": preview["previewHash"], "confirm": True,
                                 "backupReference": state["backupReference"]}
        save(state)
    result = workflow(state["applyRequest"], state["applyKey"])
    actual = [item for item in in_network("legacy_visits", network_id)
              if value(item, "source_key") == key]
    if len(actual) != 1 or value(actual[0], "branch_id") != branch_id:
        raise RuntimeError("TEST archive readback mismatch")
    after = counts(network_id)
    if after != state["baseline"]:
        raise RuntimeError("TEST business fact counts changed")
    print(json.dumps({"network": "TEST", "archived": len(actual),
                      "inserted": result["inserted"], "skipped": result["skipped"],
                      "businessFactsUnchanged": True}, ensure_ascii=False))


if __name__ == "__main__":
    main()
