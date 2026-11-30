#!/usr/bin/env python3
"""One restart-safe, synthetic TEST pilot of client ↔ archived visit linkage."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.config.common import read_json
from scripts.migration.yclients.live_catalog import ROOT, backup, canonical, in_network, sha, upload, value, workflow
from scripts.migration.yclients.import_legacy_clients_visits import action

STATE = ROOT / ".runtime/legacy-client-link-test-pilot.json"
NETWORK = "8000000000000000000"
BRANCH = "8000000000000000002"
TENANT = "legacy-client-link-pilot-20260925"


def save(state: dict) -> None:
    fd = os.open(STATE.with_suffix(".tmp"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as stream:
        json.dump(state, stream, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(STATE.with_suffix(".tmp"), STATE)


def run() -> None:
    branches = {row["id"] for row in in_network("branches", NETWORK)}
    if BRANCH not in branches:
        raise RuntimeError("TEST_BRANCH_NOT_FOUND")
    client_key = sha(f"{TENANT}:client".encode())
    visit_key = sha(f"{TENANT}:visit".encode())
    source = b"TEST synthetic client and archived visit; no external contact\n"
    source_hash = sha(source)
    client = {"module": "clients", "externalId": client_key,
              "data": {"full_name": "TEST Клиент Архива", "active": True}}
    visit = {"module": "legacy_visits", "externalId": visit_key,
             "data": {"branch_id": BRANCH, "source_key": visit_key,
                      "source_file_sha256": source_hash, "source_row_start": "3",
                      "source_row_end": "3", "content_hash": sha(b"test-visit-content"),
                      "logical_candidate_key": sha(b"test-visit-candidate"),
                      "starts_at_local": "2026-10-02T14:30:00",
                      "visit_date_local": "2026-10-02", "employee_name": "TEST Специалист",
                      "client_name": "TEST Клиент Архива", "status": "Ожидание клиента",
                      "services_json": [], "source_visit_json": {"test": True},
                      "client_source_key": client_key, "review_state": "client_candidate"}}
    rows = [client, visit]
    packet = (json.dumps(rows, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
    fingerprint = sha(canonical({"network": NETWORK, "tenant": TENANT,
                                 "source": source_hash, "packet": sha(packet)}).encode())
    if STATE.exists():
        state = read_json(STATE)
        if state["fingerprint"] != fingerprint:
            raise RuntimeError("TEST_PILOT_CONTEXT_CHANGED")
    else:
        state = {"fingerprint": fingerprint, "backupReference": backup(),
                 "previewKey": "test:legacy-link:preview:" + uuid.uuid4().hex,
                 "applyKey": "test:legacy-link:apply:" + uuid.uuid4().hex,
                 "contactKey": "test:legacy-link:contact:" + uuid.uuid4().hex}
        save(state)
    if "attachments" not in state:
        state["attachments"] = [upload(source, "legacy-link-pilot-source.txt"),
                                upload(packet, "legacy-link-pilot-packet.json")]
        save(state)
    if "previewRequest" not in state:
        (source_id, source_sha), (packet_id, packet_sha) = state["attachments"]
        state["previewRequest"] = {"networkId": NETWORK, "mode": "preview",
                                   "sourceSystem": "test", "sourceTenant": TENANT,
                                   "sourceFileIds": [source_id, packet_id],
                                   "checksums": {source_id: source_sha, packet_id: packet_sha},
                                   "mappingVersion": "legacy-client-link-test-v1", "records": rows}
        save(state)
    if "applyRequest" not in state:
        preview = workflow(state["previewRequest"], state["previewKey"])
        if preview["issues"] or preview["counts"] != {"clients": 1, "legacy_visits": 1}:
            raise RuntimeError("TEST_PILOT_PREVIEW_FAILED: " + str(preview["issues"]))
        state["applyRequest"] = {**state["previewRequest"], "mode": "apply",
                                 "previewHash": preview["previewHash"], "confirm": True,
                                 "backupReference": state["backupReference"]}
        save(state)
    applied = workflow(state["applyRequest"], state["applyKey"])
    if applied["issues"] or applied["inserted"] + applied["skipped"] != 2:
        raise RuntimeError("TEST_PILOT_APPLY_FAILED")
    links = {value(row, "external_id"): value(row, "target_record_id")
             for row in in_network("external_ids", NETWORK)
             if value(row, "source_system") == "test" and
             value(row, "source_tenant") == TENANT}
    if set(links) != {client_key, visit_key}:
        raise RuntimeError("TEST_PILOT_LINKS_MISSING")
    if "contactRequest" not in state:
        state["contactRequest"] = {"networkId": NETWORK, "clientId": links[client_key],
                                   "contacts": [{"kind": "phone", "value": "+79999990027",
                                                 "primary": True}]}
        save(state)
    result = action("WF-01", state["contactRequest"], state["contactKey"])
    if str(result["client"]["recordID"]) != links[client_key]:
        raise RuntimeError("TEST_PILOT_CONTACT_MISMATCH")
    print(json.dumps({"network": "TEST", "clients": 1, "archivedVisits": 1,
                      "contacts": 1, "sourceMapping": True}), flush=True)


if __name__ == "__main__":
    run()
