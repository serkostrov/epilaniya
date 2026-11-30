#!/usr/bin/env python3
"""Resume-safe native WF-27/WF-01 import of verified YCLIENTS client rows.

Run on the CRM host. Only source clients, their unique contacts, and new
read-only legacy visit rows are created. Never creates active appointments,
sales, payments, inventory movements, or marketing consent.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import time
import urllib.error
import urllib.request
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.config.common import config, read_json
from scripts.migration.yclients.live_catalog import (ROOT, backup, canonical, in_network,
                                            sha, upload, value, workflow)

STATE = ROOT / ".runtime/legacy-client-visits-import-state.json"
NETWORK_CODE = "EPILANIYA_MIGRATION_20260925"
FACTS = ("visits", "reservations", "scheduled_actions", "sales", "money_movements")


def save(state: dict) -> None:
    STATE.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    temporary = STATE.with_suffix(".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(state, stream, ensure_ascii=False, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, STATE)


def counts(network_id: str) -> dict[str, int]:
    return {handle: len(in_network(handle, network_id)) for handle in FACTS}


def mappings(network_id: str, tenant: str, kind: str) -> dict[str, str]:
    result = {}
    for row in in_network("external_ids", network_id):
        if value(row, "source_system") != "yclients" or value(row, "source_tenant") != tenant \
                or value(row, "entity_kind") != kind:
            continue
        key = value(row, "external_id")
        if key in result:
            raise RuntimeError("DUPLICATE_EXTERNAL_MAPPING")
        result[key] = value(row, "target_record_id")
    return result


def verify_target(network_id: str, branch_id: str, tenant: str) -> None:
    from scripts.migration.yclients.live_catalog import records
    network = [row for row in records("networks") if row["id"] == network_id
               and value(row, "code") == NETWORK_CODE]
    branch = [row for row in in_network("branches", network_id)
              if row["id"] == branch_id and value(row, "code") == "YC-" + tenant]
    branch_map = [row for row in in_network("external_ids", network_id)
                  if value(row, "source_system") == "yclients" and
                  value(row, "entity_kind") == "branches" and
                  value(row, "external_id") == tenant and
                  value(row, "target_record_id") == branch_id]
    if len(network) != 1 or len(branch) != 1 or len(branch_map) != 1:
        raise RuntimeError("WORKING_NETWORK_OR_BRANCH_MISMATCH")


def source_manifest(folder: Path, kind: str, source_path: Path,
                    branch_id: str, tenant: str) -> tuple[dict, list[tuple[dict, list]]]:
    manifest = read_json(folder / "manifest.json")
    if manifest.get("format") != "epilaniya.legacy-wf27-packets.v1" or \
            manifest.get("kind") != kind or manifest.get("sourceSystem") != "yclients" or \
            manifest.get("sourceTenant") != tenant or manifest.get("targetBranchId") != branch_id or \
            sha(source_path.read_bytes()) != manifest.get("sourceFileSha256"):
        raise RuntimeError("PACKET_CONTEXT_OR_SOURCE_MISMATCH")
    batches, seen = [], set()
    for entry in manifest["packets"]:
        name = entry["name"]
        if Path(name).name != name or not name.endswith(".json"):
            raise RuntimeError("INVALID_PACKET_NAME")
        payload = (folder / name).read_bytes()
        if len(payload) != entry["bytes"] or sha(payload) != entry["sha256"]:
            raise RuntimeError("PACKET_CHECKSUM_MISMATCH")
        rows = json.loads(payload)
        if not isinstance(rows, list) or len(rows) != entry["count"] or not rows:
            raise RuntimeError("PACKET_COUNT_MISMATCH")
        for row in rows:
            key = row["externalId"]
            if row["module"] != kind or key in seen:
                raise RuntimeError("PACKET_DUPLICATE_OR_MODULE_MISMATCH")
            if kind == "legacy_visits" and (row["data"].get("branch_id") != branch_id or
                                            row["data"].get("source_file_sha256") != manifest["sourceFileSha256"]):
                raise RuntimeError("VISIT_SOURCE_OR_BRANCH_MISMATCH")
            seen.add(key)
        batches.append((entry, rows))
    if len(seen) != manifest["rowCount"]:
        raise RuntimeError("MANIFEST_TOTAL_MISMATCH")
    return manifest, batches


def action(code: str, request: dict, key: str) -> dict:
    token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
    data = json.dumps({"operationKey": key, "request": request},
                      ensure_ascii=False, separators=(",", ":")).encode()
    call = urllib.request.Request(
        f"http://127.0.0.1:{config()['domain_port']}/v1/actions/{code}",
        data=data, method="POST", headers={"Authorization": "Bearer " + token,
                                           "Content-Type": "application/json", "Accept": "application/json"})
    for attempt in range(10):
        try:
            with urllib.request.urlopen(call, timeout=130) as response:
                result = json.load(response)
            break
        except urllib.error.HTTPError as error:
            result = json.load(error)
            break
        except urllib.error.URLError:
            # A restart or unknown response must replay this exact saved
            # operation key and request, never create a fresh intent.
            if attempt == 9:
                raise
            time.sleep(2)
    if not result.get("ok"):
        raise RuntimeError(f"{code} rejected: {result.get('error', {}).get('code', 'UNKNOWN')}")
    return result["result"]


def check_rows(network_id: str, tenant: str, kind: str, rows: list[dict]) -> None:
    links = mappings(network_id, tenant, kind)
    actual = {row["id"]: row for row in in_network(kind, network_id)}
    for item in rows:
        key = item["externalId"]
        row = actual.get(links.get(key))
        if not row:
            raise RuntimeError("IMPORTED_ROW_NOT_FOUND")
        for field, expected in item["data"].items():
            if kind == "clients" and field == "active":
                if value(row, field) not in (expected, "1" if expected else "0", "true" if expected else "false"):
                    raise RuntimeError("CLIENT_ACTIVE_MISMATCH")
            elif field in ("services_json", "source_visit_json"):
                found = value(row, field)
                if (json.loads(found) if isinstance(found, str) else found) != expected:
                    raise RuntimeError("VISIT_PAYLOAD_MISMATCH")
            elif str(value(row, field)) != str(expected):
                raise RuntimeError("IMPORTED_FIELD_MISMATCH: " + field)


def run_packets(state: dict, network_id: str, tenant: str, kind: str,
                folder: Path, source_path: Path, branch_id: str) -> None:
    manifest, batches = source_manifest(folder, kind, source_path, branch_id, tenant)
    group = state["phases"].setdefault(kind, {"packets": {}})
    if "sourceAttachment" not in group:
        group["sourceAttachment"] = upload(source_path.read_bytes(), f"yclients-{kind}-710247.xls")
        save(state)
    for index, (entry, rows) in enumerate(batches, 1):
        name = entry["name"]
        item = group["packets"].get(name)
        if item is None:
            packet_id, packet_sha = upload((folder / name).read_bytes(), name)
            source_id, source_sha = group["sourceAttachment"]
            request = {"networkId": network_id, "mode": "preview",
                       "sourceSystem": "yclients", "sourceTenant": tenant,
                       "sourceFileIds": [source_id, packet_id],
                       "checksums": {source_id: source_sha, packet_id: packet_sha},
                       "mappingVersion": "legacy-clients-visits-v1", "records": rows}
            item = {"previewRequest": request,
                    "previewKey": f"legacy:{kind}:{tenant}:{index}:preview:{uuid.uuid4().hex}",
                    "applyKey": f"legacy:{kind}:{tenant}:{index}:apply:{uuid.uuid4().hex}"}
            group["packets"][name] = item
            save(state)
        if "applyRequest" not in item:
            preview = workflow(item["previewRequest"], item["previewKey"])
            if preview["issues"] or preview["counts"] != {kind: len(rows)}:
                raise RuntimeError(f"PREVIEW_FAILED {kind} {index}: " +
                                   ",".join(sorted({v.get("code", "UNKNOWN") for v in preview["issues"]})))
            item["applyRequest"] = {**item["previewRequest"], "mode": "apply",
                                    "previewHash": preview["previewHash"], "confirm": True,
                                    "backupReference": state["backupReference"]}
            save(state)
        result = workflow(item["applyRequest"], item["applyKey"])
        if result["issues"] or result["inserted"] + result["skipped"] != len(rows):
            raise RuntimeError(f"APPLY_COUNT_MISMATCH {kind} {index}")
        check_rows(network_id, tenant, kind, rows)
        item["verified"] = True
        save(state)
        if counts(network_id) != state["factsBefore"]:
            raise RuntimeError("BUSINESS_FACTS_CHANGED")
        print(json.dumps({"phase": kind, "packet": index, "total": len(batches),
                          "verifiedRows": len(rows), "inserted": result["inserted"],
                          "skipped": result["skipped"]}), flush=True)
    if len(mappings(network_id, tenant, kind)) < manifest["rowCount"]:
        raise RuntimeError("PHASE_MAPPING_COUNT_MISMATCH")


def run_contacts(state: dict, network_id: str, tenant: str, plan_path: Path) -> None:
    plan = [json.loads(line) for line in plan_path.read_text().splitlines() if line.strip()]
    source_keys = [row["clientSourceKey"] for row in plan]
    if len(set(source_keys)) != len(source_keys):
        raise RuntimeError("CONTACT_PLAN_DUPLICATE")
    links = mappings(network_id, tenant, "clients")
    if any(key not in links for key in source_keys):
        raise RuntimeError("CLIENTS_NOT_IMPORTED")
    state.setdefault("contactActions", {})
    for index, row in enumerate(plan, 1):
        source_key = row["clientSourceKey"]
        item = state["contactActions"].get(source_key)
        if item is None:
            item = {"request": {"networkId": network_id, "clientId": links[source_key],
                                "contacts": row["contacts"]},
                    "key": f"legacy:client-contacts:{tenant}:{source_key}:{uuid.uuid4().hex}"}
            state["contactActions"][source_key] = item
            save(state)
        if item["request"]["clientId"] != links[source_key] or item["request"]["contacts"] != row["contacts"]:
            raise RuntimeError("SAVED_CONTACT_INTENT_CHANGED")
        if not item.get("verified"):
            result = action("WF-01", item["request"], item["key"])
            if str(result["client"]["recordID"]) != links[source_key]:
                raise RuntimeError("CONTACT_CLIENT_RESPONSE_MISMATCH")
            item["verified"] = True
            save(state)
        if index % 100 == 0 or index == len(plan):
            print(json.dumps({"phase": "contacts", "verified": index,
                              "total": len(plan)}), flush=True)
    actual = {(value(row, "client_id"), value(row, "kind"), value(row, "normalized_value"))
              for row in in_network("client_contacts", network_id) if value(row, "active") in (True, "1", "true")}
    for row in plan:
        for contact in row["contacts"]:
            key = (links[row["clientSourceKey"]], contact["kind"], contact["value"])
            if key not in actual:
                raise RuntimeError("CONTACT_READBACK_MISMATCH")
    if counts(network_id) != state["factsBefore"]:
        raise RuntimeError("BUSINESS_FACTS_CHANGED")


def run(root: Path, client_source: Path, visit_source: Path,
        network_id: str, branch_id: str, tenant: str) -> None:
    verify_target(network_id, branch_id, tenant)
    clients = source_manifest(root / "clients", "clients", client_source, branch_id, tenant)[0]
    visits = source_manifest(root / "visits", "legacy_visits", visit_source, branch_id, tenant)[0]
    contact_path = root / "contacts.jsonl"
    fingerprint = sha(canonical({"clients": clients, "visits": visits,
                                 "contacts": sha(contact_path.read_bytes()),
                                 "network": network_id, "branch": branch_id,
                                 "clientSource": str(client_source.resolve()),
                                 "visitSource": str(visit_source.resolve())}).encode())
    if STATE.exists():
        state = read_json(STATE)
        if state["fingerprint"] != fingerprint:
            raise RuntimeError("SAVED_IMPORT_CONTEXT_CHANGED")
    else:
        if in_network("clients", network_id):
            raise RuntimeError("WORKING_CLIENTS_ALREADY_EXIST_WITHOUT_STATE")
        if len(in_network("legacy_visits", network_id)) != 3542:
            raise RuntimeError("ARCHIVE_BASELINE_CHANGED")
        state = {"fingerprint": fingerprint, "backupReference": backup(),
                 "factsBefore": counts(network_id), "phases": {}, "contactActions": {}}
        save(state)
    run_packets(state, network_id, tenant, "clients", root / "clients", client_source, branch_id)
    run_contacts(state, network_id, tenant, contact_path)
    run_packets(state, network_id, tenant, "legacy_visits", root / "visits", visit_source, branch_id)
    if len(in_network("clients", network_id)) != clients["rowCount"] or \
            len(in_network("legacy_visits", network_id)) != 3542 + visits["rowCount"] or \
            counts(network_id) != state["factsBefore"]:
        raise RuntimeError("FINAL_COUNTS_MISMATCH")
    print(json.dumps({"clients": clients["rowCount"], "futureArchive": visits["rowCount"],
                      "allArchive": 3542 + visits["rowCount"],
                      "businessFactsUnchanged": True}), flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--packets", required=True, type=Path)
    parser.add_argument("--client-source", required=True, type=Path)
    parser.add_argument("--visit-source", required=True, type=Path)
    parser.add_argument("--network-id", required=True)
    parser.add_argument("--branch-id", required=True)
    parser.add_argument("--source-tenant", required=True)
    args = parser.parse_args()
    run(args.packets, args.client_source, args.visit_source,
        args.network_id, args.branch_id, args.source_tenant)


if __name__ == "__main__":
    main()
