#!/usr/bin/env python3
"""Review and, only on the CRM host, resume WF-27 create-only short-name packets.

The offline snapshot is reconnaissance, never an apply authorization. Every
command uses the original XLS attachment, a source-proven packet attachment,
an immutable operation key/body journal, a receipt, and a verified backup.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import fcntl
import json
import os
from pathlib import Path
import re
import sys
from typing import Any

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts/migration"))
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients import prepare_yclients_client_reconcile as base  # noqa: E402
from scripts.migration.yclients import prepare_yclients_short_name_clients as short  # noqa: E402
from scripts.migration.yclients import run_yclients_client_reconcile as transport  # noqa: E402
from scripts.migration.yclients.resolve_legacy_visits import email, name_tokens, phone  # noqa: E402


MANIFEST_SHA256 = "976e433fc04623c0b7ab9bbfa068e0ae7e53517840367ae2d0e896831e18b0af"
LEDGER_FORMAT = "epilaniya.yclients-client-short-name-wf27-ledger.v1"
SHA = re.compile(r"[a-f0-9]{64}\Z")
ID = re.compile(r"[1-9][0-9]*\Z")
PRIVATE = ROOT / ".runtime/yclients-client-short-name-20260926"


def _contacts(fields: dict[str, Any]) -> list[dict[str, Any]]:
    """Mirror sourceContacts() without using a packet's contact claims."""
    primary = phone(fields.get("phone"))
    if not primary:
        raise ValueError("SHORT_NAME_PHONE_REQUIRED")
    found = [{"kind": "phone", "value": "+" + primary,
              "raw": str(fields["phone"]), "primary": True}]
    for kind, field, normalizer in (("email", "email", email),
                                    ("phone", "additional_phone", phone)):
        raw = str(fields.get(field) or "")
        if not raw.strip():
            continue
        value = normalizer(raw)
        if not value:
            raise ValueError("SHORT_NAME_INVALID_EXTRA_CONTACT")
        if kind == "phone":
            value = "+" + value
        if not any(item["kind"] == kind and item["value"] == value for item in found):
            found.append({"kind": kind, "value": value,
                          "raw": raw, "primary": False})
    return found


def _source(source_root: Path, stage_root: Path, manifest: dict[str, Any]
            ) -> tuple[dict[str, dict[str, Any]], dict[str, Path],
                       dict[tuple[str, str], set[str]]]:
    spec = base.Spec()
    transport._private_directory(source_root)
    transport._private_directory(stage_root)
    by_key: dict[str, dict[str, Any]] = {}
    paths: dict[str, Path] = {}
    owners: dict[tuple[str, str], set[str]] = defaultdict(set)
    for tenant, (xls_sha, row_count) in spec.pins().items():
        branch_dir = source_root / tenant
        transport._private_directory(branch_dir)
        xls_path = branch_dir / "clients.xls"
        stage_path = stage_root / f"{tenant}.jsonl"
        transport._private_file(xls_path)
        transport._private_file(stage_path)
        xls, staged = xls_path.read_bytes(), stage_path.read_bytes()
        if (transport._sha(xls) != xls_sha or
                transport._sha(staged) != short.STAGE_SHA256[tenant]):
            raise ValueError("SHORT_NAME_SOURCE_SHA256_MISMATCH")
        parsed = base.parse_clients(base.load_pinned_xls_rows(xls), xls_sha, tenant)
        staged_rows = [json.loads(line) for line in staged.splitlines() if line.strip()]
        if len(parsed) != row_count or staged_rows != parsed:
            raise ValueError("SHORT_NAME_XLS_STAGE_MISMATCH")
        expected_source = {"xlsSha256": xls_sha, "xlsBytes": len(xls),
                           "stageSha256": short.STAGE_SHA256[tenant],
                           "rows": row_count}
        entry = manifest["tenants"][tenant]
        if (entry.get("source") != expected_source or
                entry.get("stageSha256") != short.STAGE_SHA256[tenant] or
                entry.get("mappingVersion") !=
                f"yclients-clients-{tenant}-20260926-short-name-v2"):
            raise ValueError("SHORT_NAME_SOURCE_MANIFEST_MISMATCH")
        paths[tenant] = xls_path
        for row in parsed:
            key = row["sourceKey"]
            if key in by_key:
                raise ValueError("SHORT_NAME_SOURCE_KEY_DUPLICATE")
            by_key[key] = row
            _, keys, _ = short._contacts(row["fields"])
            for contact in keys:
                owners[contact].add(key)
    if len(by_key) != 9171:
        raise ValueError("SHORT_NAME_SOURCE_COUNT_MISMATCH")
    return by_key, paths, owners


def load_bundle(manifest_path: Path, source_root: Path, stage_root: Path,
                *, manifest_sha256: str = MANIFEST_SHA256) -> dict[str, Any]:
    """Independently reparse all 9,171 rows and prove every create packet field."""
    if not SHA.fullmatch(manifest_sha256):
        raise ValueError("SHORT_NAME_MANIFEST_PIN_INVALID")
    transport._private_directory(manifest_path.parent)
    transport._private_file(manifest_path)
    body = manifest_path.read_bytes()
    if transport._sha(body) != manifest_sha256:
        raise ValueError("SHORT_NAME_MANIFEST_SHA256_MISMATCH")
    manifest = json.loads(body)
    if (type(manifest) is not dict or manifest.get("format") != short.FORMAT or
            manifest.get("mode") != "offline_review_only" or
            manifest.get("liveApplyAuthorized") is not False or
            manifest.get("snapshotAtomic") is not False or
            manifest.get("networkId") != base.NETWORK_ID or
            manifest.get("sourcePlanSha256") != base.PLAN_SHA256 or
            manifest.get("sourceSnapshotSha256") != base.SNAPSHOT_SHA256 or
            manifest.get("revisionsSha256") != base.REVISIONS_SHA256 or
            manifest.get("currentSnapshotSha256") != short.CURRENT_SNAPSHOT_SHA256 or
            set(manifest.get("tenants", {})) != set(base.SOURCE_PINS) or
            manifest.get("sourceRows") != 9171 or
            manifest.get("candidateRows") != short.EXPECTED_TOTAL or
            not SHA.fullmatch(str(manifest.get("sourceProofHelperSha256", ""))) or
            not SHA.fullmatch(str(manifest.get("sourceProofOperationsSha256", "")))):
        raise ValueError("SHORT_NAME_MANIFEST_CONTEXT_INVALID")
    source, source_paths, all_owners = _source(source_root, stage_root, manifest)
    trace_info = manifest.get("provenance")
    if (type(trace_info) is not dict or
            trace_info.get("name") != "row-provenance.jsonl" or
            trace_info.get("rows") != short.EXPECTED_TOTAL):
        raise ValueError("SHORT_NAME_PROVENANCE_CONTEXT_INVALID")
    traces = transport._read_jsonl(manifest_path.parent / trace_info["name"],
                                   trace_info.get("sha256", ""))
    trace_by_key = {item.get("sourceKey"): item for item in traces}
    if len(trace_by_key) != short.EXPECTED_TOTAL:
        raise ValueError("SHORT_NAME_PROVENANCE_DUPLICATE")
    packets: list[dict[str, Any]] = []
    selected: set[str] = set()
    observed = Counter()
    for tenant in base.SOURCE_PINS:
        details = manifest["tenants"][tenant]
        expected_branch = details.get("branchId")
        if (not ID.fullmatch(str(expected_branch)) or
                details.get("rows") != short.EXPECTED_ROWS[tenant] or
                type(details.get("packets")) is not list):
            raise ValueError("SHORT_NAME_TENANT_CONTEXT_INVALID")
        prev_excel_row = 1
        for number, packet_info in enumerate(details["packets"], 1):
            name = f"{tenant}/create-one-token-{number:03d}.json"
            if (type(packet_info) is not dict or
                    packet_info.get("name") != name or
                    type(packet_info.get("rows")) is not int or
                    not 1 <= packet_info["rows"] <= base.MAX_PACKET_ROWS or
                    type(packet_info.get("bytes")) is not int or
                    not 1 <= packet_info["bytes"] <= base.MAX_PACKET_BYTES or
                    not SHA.fullmatch(str(packet_info.get("sha256", "")))):
                raise ValueError("SHORT_NAME_PACKET_INVENTORY_INVALID")
            path = manifest_path.parent / name
            transport._private_directory(path.parent)
            transport._private_file(path)
            packet_body = path.read_bytes()
            if (len(packet_body) != packet_info["bytes"] or
                    transport._sha(packet_body) != packet_info["sha256"]):
                raise ValueError("SHORT_NAME_PACKET_SHA256_MISMATCH")
            rows = json.loads(packet_body)
            if type(rows) is not list or len(rows) != packet_info["rows"]:
                raise ValueError("SHORT_NAME_PACKET_ROWS_INVALID")
            for position, record in enumerate(rows):
                if (type(record) is not dict or
                        set(record) != {"module", "externalId", "data"} or
                        record.get("module") != "yclients_client_links" or
                        type(record.get("data")) is not dict):
                    raise ValueError("SHORT_NAME_PACKET_RECORD_INVALID")
                key = record["externalId"]
                row, trace = source.get(key), trace_by_key.get(key)
                if row is None or trace is None or key in selected:
                    raise ValueError("SHORT_NAME_PACKET_SOURCE_KEY_INVALID")
                selected.add(key)
                fields = row["fields"]
                full_name = " ".join(str(fields.get(part) or "").strip() for part in
                                     ("last_name", "first_name", "middle_name")
                                     if fields.get(part)).strip()
                contacts = _contacts(fields)
                if (row["sourceBranchYclientsId"] != tenant or
                        len(name_tokens(full_name)) != 1 or
                        len(full_name) > 240 or re.search(r"[0-9@]", full_name) or
                        row["excelRow"] <= prev_excel_row or
                        any(not base._helper_contact_compatible(
                            {"phone": item["raw"]} if item["kind"] == "phone" else
                            {"email": item["raw"]},
                            {"kind": item["kind"], "value": item["value"]})
                            for item in contacts) or
                        any(all_owners[(item["kind"], item["value"])] != {key}
                            for item in contacts)):
                    raise ValueError("SHORT_NAME_SOURCE_IDENTITY_INVALID")
                prev_excel_row = row["excelRow"]
                expected_data = {"branch_id": expected_branch,
                                 "source_file_sha256": row["sourceFileSha256"],
                                 "source_row_start": str(row["excelRow"]),
                                 "content_hash": row["contentHash"],
                                 "full_name": full_name,
                                 "phone": str(fields["phone"]),
                                 "decision": "create"}
                if record["data"] != expected_data:
                    raise ValueError("SHORT_NAME_PACKET_SOURCE_SEMANTICS_INVALID")
                expected_trace = {"sourceTenant": tenant, "sourceKey": key,
                                  "sourceFileSha256": row["sourceFileSha256"],
                                  "excelRow": row["excelRow"],
                                  "contentHash": row["contentHash"],
                                  "sourceContactCount": len(contacts),
                                  "packet": name, "packetRow": position}
                if trace != expected_trace:
                    raise ValueError("SHORT_NAME_PACKET_PROVENANCE_INVALID")
                observed[tenant] += 1
            packets.append({"tenant": tenant, "name": name, "rows": rows,
                            "body": packet_body, "sha256": packet_info["sha256"]})
        if observed[tenant] != short.EXPECTED_ROWS[tenant]:
            raise ValueError("SHORT_NAME_TENANT_COUNT_INVALID")
    if (len(packets) != 14 or len(selected) != short.EXPECTED_TOTAL or
            set(trace_by_key) != selected or
            manifest.get("packetCount") != len(packets) or
            sum(manifest["tenants"][tenant]["rows"] for tenant in base.SOURCE_PINS)
            != len(selected)):
        raise ValueError("SHORT_NAME_PACKET_COVERAGE_INVALID")
    expected_traces = sorted(traces, key=lambda row:
                             (row["sourceTenant"], row["excelRow"]))
    if expected_traces != traces:
        raise ValueError("SHORT_NAME_PROVENANCE_ORDER_INVALID")
    return {"manifest": manifest, "manifestSha256": manifest_sha256,
            "packets": packets, "source": source, "sourcePaths": source_paths,
            "stageShas": dict(short.STAGE_SHA256),
            "counts": {"sourceRows": 9171, "candidateRows": len(selected),
                       "packetCount": len(packets), "tenantRows": dict(observed)}}


def verify_offline_selection(bundle: dict[str, Any], offline_root: Path,
                             snapshot_path: Path) -> dict[str, int]:
    """Cross-check packet membership against both pinned plans and read-only CRM."""
    for path in (offline_root / "offline-plan.jsonl", offline_root / "crm-snapshot.json",
                 offline_root / "crm-client-revisions.json", snapshot_path):
        transport._private_file(path)
    spec = base.Spec()
    plan, _ = base.checked_jsonl(offline_root / "offline-plan.jsonl",
                                spec.plan_sha256, "SHORT_NAME_PLAN_SHA_CHANGED")
    old_snapshot, _ = base.checked_json(offline_root / "crm-snapshot.json",
                                        spec.snapshot_sha256, "SHORT_NAME_OLD_SNAPSHOT_CHANGED")
    revisions, _ = base.checked_json(offline_root / "crm-client-revisions.json",
                                     spec.revisions_sha256,
                                     "SHORT_NAME_REVISIONS_CHANGED")
    branches, clients, owners = base.snapshot_identity(old_snapshot, revisions, spec)
    base.verified_plan(plan, bundle["source"], branches, clients,
                       owners, revisions["revisions"], spec)
    body = snapshot_path.read_bytes()
    if transport._sha(body) != short.CURRENT_SNAPSHOT_SHA256:
        raise ValueError("SHORT_NAME_CURRENT_SNAPSHOT_CHANGED")
    current_branches, live_owners, mapped = short._identity_snapshot(
        json.loads(body), spec.network_id, tuple(spec.pins()))
    if branches != current_branches:
        raise ValueError("SHORT_NAME_BRANCH_MAPPING_CHANGED")
    all_owners: dict[tuple[str, str], set[str]] = defaultdict(set)
    for row in bundle["source"].values():
        _, contacts, _ = short._contacts(row["fields"])
        for contact in contacts:
            all_owners[contact].add(row["sourceKey"])
    selected = set()
    reasons = Counter()
    for entry in plan:
        row = bundle["source"][entry["sourceKey"]]
        ready, reason, _ = short._candidate(entry, row, all_owners,
                                            live_owners, mapped)
        reasons[reason] += 1
        if ready:
            selected.add(row["sourceKey"])
    packet_keys = {row["externalId"] for packet in bundle["packets"]
                   for row in packet["rows"]}
    if (selected != packet_keys or
            dict(sorted(reasons.items())) != bundle["manifest"]["reviewReasons"]):
        raise ValueError("SHORT_NAME_OFFLINE_SELECTION_DRIFT")
    return dict(sorted(reasons.items()))


def check_live(bundle: dict[str, Any], snapshot: dict[str, Any],
               committed_keys: set[str] = frozenset(),
               uncertain_keys: set[str] = frozenset()) -> dict[str, Any]:
    """Non-atomic preflight/readback; only WF-27's transaction is authoritative."""
    network_id = bundle["manifest"]["networkId"]
    if (type(snapshot) is not dict or snapshot.get("networkId") != network_id or
            snapshot.get("atomic") is not False or
            any(type(snapshot.get(key)) is not list for key in
                ("networks", "branches", "clients", "client_contacts", "external_ids"))):
        raise ValueError("SHORT_NAME_LIVE_SNAPSHOT_INVALID")
    networks = [row for row in snapshot["networks"] if row.get("id") == network_id]
    if (len(networks) != 1 or
            transport._value(networks[0], "code") != transport.NETWORK_CODE or
            not transport._active(transport._value(networks[0], "active"))):
        raise ValueError("SHORT_NAME_NETWORK_DRIFT")
    branches = {row["id"]: row for row in snapshot["branches"]}
    clients = {row["id"]: row for row in snapshot["clients"]}
    if (len(branches) != len(snapshot["branches"]) or
            len(clients) != len(snapshot["clients"])):
        raise ValueError("SHORT_NAME_LIVE_RECORD_ID_DUPLICATE")
    links: dict[tuple[str, str, str], list[dict[str, Any]]] = defaultdict(list)
    for row in snapshot["external_ids"]:
        if transport._value(row, "source_system") == "yclients":
            links[(str(transport._value(row, "source_tenant")),
                   str(transport._value(row, "entity_kind")),
                   str(transport._value(row, "external_id")))].append(row)
    by_contact: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for row in snapshot["client_contacts"]:
        if not transport._active(transport._value(row, "active")):
            continue
        kind, raw = transport._value(row, "kind"), transport._value(row, "normalized_value")
        normalized = (("+" + phone(raw)) if kind == "phone" and phone(raw) else
                      email(raw) if kind == "email" else None)
        if normalized:
            by_contact[(kind, normalized)].append(row)
    mapped: set[str] = set()
    for tenant, details in bundle["manifest"]["tenants"].items():
        branch_id = details["branchId"]
        branch = branches.get(branch_id)
        branch_links = [row for row in snapshot["external_ids"] if
                        transport._value(row, "source_system") == "yclients" and
                        transport._value(row, "entity_kind") == "branches" and
                        transport._value(row, "external_id") == tenant]
        if (branch is None or transport._value(branch, "code") != f"YC-{tenant}" or
                transport._value(branch, "network_id") != network_id or
                not transport._active(transport._value(branch, "active")) or
                len([row for row in branches.values() if
                     transport._value(row, "code") == f"YC-{tenant}"]) != 1 or
                len(branch_links) != 1 or
                transport._value(branch_links[0], "target_module") != "branches" or
                transport._value(branch_links[0], "target_record_id") != branch_id):
            raise ValueError("SHORT_NAME_BRANCH_DRIFT")
    for packet in bundle["packets"]:
        tenant = packet["tenant"]
        for record in packet["rows"]:
            key = record["externalId"]
            contacts = _contacts(bundle["source"][key]["fields"])
            external = links.get((tenant, "clients", key), [])
            if len(external) > 1:
                raise ValueError("SHORT_NAME_MAPPING_DUPLICATE")
            if not external:
                if key in committed_keys:
                    raise ValueError("SHORT_NAME_COMMITTED_MAPPING_MISSING")
                if any(by_contact.get((item["kind"], item["value"]))
                       for item in contacts):
                    raise ValueError("SHORT_NAME_CONTACT_NOW_OWNED")
                continue
            if key not in committed_keys and key not in uncertain_keys:
                raise ValueError("SHORT_NAME_UNLEDGERED_MAPPING")
            mapped.add(key)
            target_id = str(transport._value(external[0], "target_record_id"))
            client = clients.get(target_id)
            if (transport._value(external[0], "target_module") != "clients" or
                    client is None or
                    transport._value(client, "network_id") != network_id or
                    not transport._active(transport._value(client, "active")) or
                    transport._value(client, "merged_into_id") not in (None, "") or
                    transport._value(client, "full_name") != record["data"]["full_name"]):
                raise ValueError("SHORT_NAME_MAPPED_CLIENT_DRIFT")
            for expected in contacts:
                found = by_contact.get((expected["kind"], expected["value"]), [])
                owners = {str(transport._value(row, "client_id")) for row in found}
                if (owners != {target_id} or not any(
                        str(transport._value(row, "client_id")) == target_id and
                        transport._value(row, "raw_value") == expected["raw"] and
                        transport._active(transport._value(row, "is_primary")) is
                        expected["primary"] for row in found)):
                    raise ValueError("SHORT_NAME_MAPPED_CONTACT_DRIFT")
    return {"mappedKeys": mapped, "unmappedRows": short.EXPECTED_TOTAL - len(mapped),
            "capturedAt": snapshot.get("capturedAt"), "snapshotAtomic": False}


def _runtime_proof(bundle: dict[str, Any], adapter: Any) -> dict[str, Any]:
    proof = adapter.runtime_proof()
    manifest = bundle["manifest"]
    expected = {"helperSha256": manifest["sourceProofHelperSha256"],
                "operationsSha256": manifest["sourceProofOperationsSha256"],
                "stageShas": bundle["stageShas"]}
    if proof != expected:
        raise ValueError("SHORT_NAME_RUNTIME_SOURCE_PROOF_DRIFT")
    return proof


def _context(bundle: dict[str, Any], actor_id: str, proof: dict[str, Any]
             ) -> dict[str, Any]:
    return {"format": LEDGER_FORMAT, "manifestSha256": bundle["manifestSha256"],
            "networkId": bundle["manifest"]["networkId"], "actorId": actor_id,
            "sourceProof": proof,
            "sourceXlsSha256": {tenant: details["source"]["xlsSha256"] for
                                 tenant, details in bundle["manifest"]["tenants"].items()},
            "packetCount": len(bundle["packets"])}


def _key_base(bundle: dict[str, Any], packet: dict[str, Any], number: int) -> str:
    return (f"yclients:short-name:{packet['tenant']}:"
            f"{bundle['manifestSha256'][:20]}:{number:03d}:{packet['sha256'][:12]}")


def _request(bundle: dict[str, Any], packet: dict[str, Any], source: dict[str, Any],
             attachment: dict[str, Any]) -> dict[str, Any]:
    tenant = packet["tenant"]
    return {"networkId": bundle["manifest"]["networkId"], "mode": "preview",
            "sourceSystem": "yclients", "sourceTenant": tenant,
            "sourceFileIds": [source["id"], attachment["id"]],
            "checksums": {source["id"]: source["sha256"],
                          attachment["id"]: attachment["sha256"]},
            "mappingVersion": bundle["manifest"]["tenants"][tenant]["mappingVersion"],
            "records": packet["rows"]}


def _receipt_state(bundle: dict[str, Any], adapter: Any,
                   state: dict[str, Any]) -> tuple[set[str], set[str]]:
    """Only a bound successful receipt establishes a committed apply.

    An attempted envelope without receipt has an unknown outcome. It may have
    committed, so allow its exact source identity through preflight solely to
    replay the same command key/body. Never treat it as verified success.
    """
    committed: set[str] = set()
    uncertain: set[str] = set()
    for number, packet in enumerate(bundle["packets"], 1):
        entry = state["packets"].get(packet["name"], {})
        phase = entry.get("apply")
        if phase is None:
            if entry.get("verified") is True:
                raise ValueError("SHORT_NAME_VERIFIED_WITHOUT_APPLY")
            continue
        source = state["sources"].get(packet["tenant"])
        attachment = entry.get("attachment")
        reference = state.get("backup", {}).get("reference")
        preview_hash = entry.get("previewHash")
        if (type(source) is not dict or type(attachment) is not dict or
                not isinstance(reference, str) or
                not SHA.fullmatch(str(preview_hash))):
            raise ValueError("SHORT_NAME_APPLY_CONTEXT_INCOMPLETE")
        request = {**_request(bundle, packet, source, attachment),
                   "mode": "apply", "confirm": True,
                   "previewHash": preview_hash,
                   "backupReference": reference}
        expected_envelope = transport._envelope(
            _key_base(bundle, packet, number) + ":apply", request)
        envelope = phase.get("envelope")
        if envelope != expected_envelope:
            raise ValueError("SHORT_NAME_APPLY_ENVELOPE_DRIFT")
        receipt = adapter.receipt(state["networkId"], envelope["operationKey"])
        result = transport._receipt_result(receipt, envelope, state["actorId"])
        keys = {row["externalId"] for row in packet["rows"]}
        if result is not None:
            _applied_result(result, len(packet["rows"]), entry.get("previewHash"))
            committed.update(keys)
        elif type(phase.get("attempts")) is int and phase["attempts"] > 0:
            if entry.get("verified") is True:
                raise ValueError("SHORT_NAME_VERIFIED_RECEIPT_MISSING")
            uncertain.update(keys)
        elif entry.get("verified") is True:
            raise ValueError("SHORT_NAME_VERIFIED_RECEIPT_MISSING")
    return committed, uncertain


def _applied_result(result: dict[str, Any], count: int, preview_hash: str) -> None:
    transport._apply_result(result, count, preview_hash)
    if (result["inserted"] != count or result["skipped"] != 0 or
            result["createdClients"] != count or result["linkedClients"] != 0):
        raise ValueError("SHORT_NAME_CREATE_ONLY_APPLY_RESULT_INVALID")


def run_live(bundle: dict[str, Any], adapter: Any, ledger_path: Path, *,
             mode: str, max_packets: int, backup_verifier: Any | None = None
             ) -> dict[str, Any]:
    if mode not in ("preview", "apply") or not 1 <= max_packets <= len(bundle["packets"]):
        raise ValueError("SHORT_NAME_RUN_MODE_OR_LIMIT_INVALID")
    transport._private_directory(ledger_path.parent)
    lock_path = ledger_path.with_name(ledger_path.name + ".lock")
    if lock_path.is_symlink():
        raise ValueError("SHORT_NAME_LEDGER_LOCK_SYMLINK")
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        transport._private_file(lock_path)
        actor_id = adapter.actor_id()
        if not ID.fullmatch(actor_id):
            raise ValueError("SHORT_NAME_ACTOR_INVALID")
        proof = _runtime_proof(bundle, adapter)
        state = transport._load_ledger(ledger_path, _context(bundle, actor_id, proof))
        backup_check = backup_verifier or transport.verify_backup
        if "backup" in state:
            reference, hashes = backup_check(state["backup"]["reference"],
                                             state["backup"]["sha256"])
            if (reference != state["backup"]["reference"] or
                    hashes != state["backup"]["sha256"]):
                raise ValueError("SHORT_NAME_SAVED_BACKUP_DRIFT")
        committed, uncertain = _receipt_state(bundle, adapter, state)
        check_live(bundle, adapter.snapshot(state["networkId"]),
                   committed, uncertain)
        for number, packet in enumerate(bundle["packets"][:max_packets], 1):
            _runtime_proof(bundle, adapter)
            tenant, name = packet["tenant"], packet["name"]
            xls = bundle["sourcePaths"][tenant].read_bytes()
            xls_sha = bundle["manifest"]["tenants"][tenant]["source"]["xlsSha256"]
            if transport._sha(xls) != xls_sha:
                raise ValueError("SHORT_NAME_SOURCE_XLS_CHANGED")
            source = state["sources"].get(tenant)
            if source is None:
                source = transport._attachment(adapter, actor_id, xls,
                                               f"yclients-short-name-{tenant}.xls", xls_sha)
                state["sources"][tenant] = source
                transport._save_ledger(ledger_path, state)
            transport._check_saved_attachment(adapter, actor_id, source, xls_sha,
                                              len(xls))
            entry = state["packets"].get(name)
            if entry is None:
                entry = {"sha256": packet["sha256"], "rows": len(packet["rows"])}
                state["packets"][name] = entry
                transport._save_ledger(ledger_path, state)
            elif (entry.get("sha256") != packet["sha256"] or
                  entry.get("rows") != len(packet["rows"])):
                raise ValueError("SHORT_NAME_LEDGER_PACKET_DRIFT")
            attachment = entry.get("attachment")
            if attachment is None:
                attachment = transport._attachment(adapter, actor_id,
                                                   packet["body"], Path(name).name,
                                                   packet["sha256"])
                entry["attachment"] = attachment
                transport._save_ledger(ledger_path, state)
            transport._check_saved_attachment(adapter, actor_id, attachment,
                                              packet["sha256"], len(packet["body"]))
            request = _request(bundle, packet, source, attachment)
            preview_phase = transport._journal(
                state, ledger_path, entry, "preview",
                transport._envelope(_key_base(bundle, packet, number) + ":preview", request))
            packet_keys = {row["externalId"] for row in packet["rows"]}

            def fresh_check() -> None:
                _runtime_proof(bundle, adapter)
                committed, uncertain = _receipt_state(bundle, adapter, state)
                check_live(bundle, adapter.snapshot(state["networkId"]),
                           committed, uncertain)
                transport._check_saved_attachment(adapter, actor_id, source,
                                                  xls_sha, len(xls))
                transport._check_saved_attachment(adapter, actor_id, attachment,
                                                  packet["sha256"], len(packet["body"]))

            fresh_check()
            preview = transport._execute(adapter, state, ledger_path,
                                         preview_phase, fresh_check)
            preview_hash = transport._preview_result(preview, len(packet["rows"]), 0)
            if entry.get("previewHash") not in (None, preview_hash):
                raise ValueError("SHORT_NAME_PREVIEW_HASH_DRIFT")
            entry["previewHash"] = preview_hash
            transport._save_ledger(ledger_path, state)
            if mode == "preview":
                fresh_check()
                continue
            if "backup" not in state:
                reference, hashes = backup_check(adapter.backup(), None)
                state["backup"] = {"reference": reference, "sha256": hashes}
                transport._save_ledger(ledger_path, state)
            reference = state["backup"]["reference"]
            apply_request = {**request, "mode": "apply", "confirm": True,
                             "previewHash": preview_hash,
                             "backupReference": reference}
            apply_phase = transport._journal(
                state, ledger_path, entry, "apply",
                transport._envelope(_key_base(bundle, packet, number) + ":apply",
                                    apply_request))

            def apply_recheck() -> None:
                fresh_check()
                backup_check(reference, state["backup"]["sha256"])

            result = transport._execute(adapter, state, ledger_path,
                                        apply_phase, apply_recheck)
            _applied_result(result, len(packet["rows"]), preview_hash)
            committed, uncertain = _receipt_state(bundle, adapter, state)
            current = check_live(bundle, adapter.snapshot(state["networkId"]),
                                 committed, uncertain)
            if not packet_keys <= current["mappedKeys"]:
                raise ValueError("SHORT_NAME_APPLY_READBACK_INCOMPLETE")
            entry["verified"] = True
            transport._save_ledger(ledger_path, state)
        committed, uncertain = _receipt_state(bundle, adapter, state)
        final = check_live(bundle, adapter.snapshot(state["networkId"]),
                           committed, uncertain)
        selected = {row["externalId"] for packet in bundle["packets"][:max_packets]
                    for row in packet["rows"]}
        if mode == "apply" and not selected <= final["mappedKeys"]:
            raise ValueError("SHORT_NAME_FINAL_READBACK_INCOMPLETE")
        return {"mode": mode, "packets": max_packets,
                "rows": len(selected), "mappedRows": len(final["mappedKeys"]),
                "manifestSha256": bundle["manifestSha256"],
                "snapshotAtomic": False}
    finally:
        os.close(lock_fd)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=PRIVATE / "packets/manifest.json")
    parser.add_argument("--source-root", type=Path,
                        default=ROOT / ".runtime/yclients-visits-multibranch-20260926")
    parser.add_argument("--live-source-root", type=Path,
                        default=ROOT / ".runtime/yclients-client-multibranch-20260926")
    parser.add_argument("--trusted-stage-root", type=Path,
                        default=ROOT / ".runtime/yclients-client-source-proof-20260926")
    parser.add_argument("--live-snapshot", type=Path)
    parser.add_argument("--offline-review", action="store_true",
                        help="cross-check membership against pinned plans and snapshot")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--inspect", action="store_true")
    mode.add_argument("--preview", action="store_true")
    mode.add_argument("--apply", action="store_true")
    parser.add_argument("--max-packets", type=int, default=1)
    parser.add_argument("--ledger", type=Path, default=PRIVATE / "run-ledger.json")
    args = parser.parse_args()
    try:
        if args.preview or args.apply:
            if ROOT.resolve() != Path("/srv/epilaniya"):
                raise ValueError("SHORT_NAME_COMMAND_REQUIRES_CRM_HOST")
            if (args.live_snapshot is not None or args.ledger.resolve() !=
                    (PRIVATE / "run-ledger.json").resolve()):
                raise ValueError("SHORT_NAME_COMMAND_CONTEXT_INVALID")
            bundle = load_bundle(args.manifest, args.live_source_root,
                                 args.trusted_stage_root)
            result = run_live(bundle, transport.LiveAdapter(), args.ledger,
                              mode="apply" if args.apply else "preview",
                              max_packets=args.max_packets)
        else:
            bundle = load_bundle(args.manifest, args.source_root,
                                 args.trusted_stage_root)
            review = None
            if args.offline_review:
                review = verify_offline_selection(
                    bundle, ROOT / ".runtime/yclients-client-multibranch-20260926",
                    PRIVATE / "crm-snapshot-readonly.json")
            live = None
            if args.live_snapshot is not None:
                transport._private_file(args.live_snapshot)
                live = check_live(bundle, json.loads(args.live_snapshot.read_bytes()))
            result = {"mode": "inspect", "sourceValidated": True,
                      "sourceXlsReparsed": True,
                      "offlineSelectionVerified": review is not None,
                      "liveChecked": live is not None,
                      "snapshotAtomic": False if live else None,
                      "capturedAt": live["capturedAt"] if live else None,
                      "manifestSha256": bundle["manifestSha256"],
                      **bundle["counts"]}
    except (ValueError, FileNotFoundError, KeyError, TypeError) as exc:
        parser.exit(1, f"SHORT_NAME_RUN_FAILED: {str(exc).split(':')[0]}\n")
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
