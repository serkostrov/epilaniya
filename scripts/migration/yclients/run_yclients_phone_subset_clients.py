#!/usr/bin/env python3
"""Inspect or resume the reviewed, source-backed WF-27 phone-subset links.

The private proof and packet manifest are separate immutable inputs.  A local
snapshot is only a preflight; WF-27 checks the pinned source and live identity
again in its transaction.  An unknown outcome is retried with the original
actor, operation key, request body and attachments, never rebuilt for another
client.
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
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts/migration"))
from scripts.migration.yclients import prepare_yclients_client_reconcile as source_tools  # noqa: E402
from scripts.migration.yclients import prepare_yclients_short_name_clients as short  # noqa: E402
from scripts.migration.yclients import run_yclients_client_reconcile as transport  # noqa: E402
from scripts.migration.audit_amocrm_leads import compatible_display_name, ui_phone  # noqa: E402
from scripts.migration.yclients.resolve_legacy_visits import email, name_tokens, phone  # noqa: E402


PRIVATE = ROOT / ".runtime/yclients-client-phone-subset-20260927"
PROOF_FORMAT = "epilaniya.yclients-client-phone-subset-proof.v3"
MANIFEST_FORMAT = "epilaniya.yclients-client-phone-subset-packets.v1"
LEDGER_FORMAT = "epilaniya.yclients-client-phone-subset-wf27-ledger.v1"
TENANTS = ("1039752", "641454", "705004")
ALL_TENANTS = (*TENANTS, "710247")
BRANCH_IDS = {"1039752": "8000000000000001344",
              "641454": "8000000000000001335",
              "705004": "8000000000000001338"}
NETWORK_ID = "515236727552475137"
FOURTH_XLS_SHA256 = "2359a37a7e07b252db7cf3161b9e3b8c43d0381dbd7c930be444ec4052dc863b"
FOURTH_STAGE_SHA256 = "0da3d5b1cee6aa9a73f24d236137650d1f1bc177f971fc9d55afa13e4cbd16e5"
SHA = re.compile(r"[a-f0-9]{64}\Z")
ID = re.compile(r"[1-9][0-9]*\Z")
PHONE = re.compile(r"\+7[0-9]{10}\Z")
PROOF_FIELDS = {"sourceTenant", "sourceKey", "sourceFileSha256", "excelRow",
                "contentHash", "sourceFullName", "normalizedPhone",
                "sourceUiId", "targetClientId", "expectedRevision",
                "targetFullName"}


def _read_pinned(path: Path, expected: str, code: str) -> bytes:
    transport._private_directory(path.parent)
    transport._private_file(path)
    if not SHA.fullmatch(str(expected)):
        raise ValueError(code + "_PIN_INVALID")
    body = path.read_bytes()
    if transport._sha(body) != expected:
        raise ValueError(code + "_SHA256_MISMATCH")
    return body


def _stage_rows(body: bytes) -> list[dict[str, Any]]:
    rows = [json.loads(line) for line in body.splitlines() if line.strip()]
    if not all(type(row) is dict for row in rows):
        raise ValueError("PHONE_SUBSET_STAGE_INVALID")
    return rows


def _source_full_name(fields: dict[str, Any]) -> str:
    return " ".join(str(fields.get(key) or "").strip() for key in
                    ("last_name", "first_name", "middle_name") if fields.get(key)).strip()


def _ui_phones(row: dict[str, Any]) -> set[str]:
    if (type(row) is not dict or not ID.fullmatch(str(row.get("source_id", ""))) or
            not isinstance(row.get("name"), str) or
            not isinstance(row.get("row_text"), str)):
        raise ValueError("PHONE_SUBSET_UI_ROW_INVALID")
    # Mirror the WF-27 helper: one distinct valid whole tab field, never a
    # phone-shaped substring inside text, a date or a price.
    number = ui_phone(row)
    return {number} if number else set()


def _two_three_name_subset(left: str, right: str) -> bool:
    source, target = name_tokens(left), name_tokens(right)
    if sorted((len(source), len(target))) != [2, 3]:
        return False
    shorter, longer = (source, target) if len(source) == 2 else (target, source)
    remaining = list(longer)
    for token in shorter:
        if token not in remaining:
            return False
        remaining.remove(token)
    return True


def _snapshot_identity(crm: dict[str, Any], revisions: dict[str, Any]
                       ) -> tuple[dict[str, dict], dict[tuple[str, str], set[str]]]:
    if (crm.get("networkId") != NETWORK_ID or
            crm.get("format") != "epilaniya.amocrm-reconciliation-snapshot.v1" or
            crm.get("atomic") is not False or
            revisions.get("networkId") != NETWORK_ID or
            type(revisions.get("revisions")) is not dict):
        raise ValueError("PHONE_SUBSET_SNAPSHOT_CONTEXT_INVALID")
    clients = {row["id"]: row for row in crm["clients"]}
    if len(clients) != len(crm["clients"]):
        raise ValueError("PHONE_SUBSET_CLIENT_DUPLICATE")
    owners: dict[tuple[str, str], set[str]] = defaultdict(set)
    for row in crm["clientContacts"]:
        if row.get("active") not in (True, "true", "1"):
            continue
        kind = row.get("kind")
        value = ("+" + phone(row.get("normalizedValue"))
                 if kind == "phone" and phone(row.get("normalizedValue")) else
                 email(row.get("normalizedValue")) if kind == "email" else None)
        if value:
            owners[(kind, value)].add(row["clientId"])
    return clients, owners


def load_bundle(manifest_path: Path, proof_path: Path, source_root: Path,
                trusted_stage_root: Path, ui_root: Path, crm_snapshot_path: Path,
                revisions_path: Path, visit_snapshot_path: Path, *,
                manifest_sha256: str, expected_rows: int = 136,
                expected_visits: int = 1257) -> dict[str, Any]:
    """Reparse pinned sources and compare every packet row with the v3 proof."""
    manifest = json.loads(_read_pinned(manifest_path, manifest_sha256,
                                       "PHONE_SUBSET_MANIFEST"))
    if (manifest.get("format") != MANIFEST_FORMAT or
            manifest.get("networkId") != NETWORK_ID or
            type(manifest.get("tenants")) is not dict or
            set(manifest["tenants"]) != set(TENANTS) or
            type(manifest.get("candidateRows")) is not int or
            manifest["candidateRows"] != expected_rows or expected_rows < 1):
        raise ValueError("PHONE_SUBSET_MANIFEST_CONTEXT_INVALID")
    proof_body = _read_pinned(proof_path, manifest.get("proofSha256"),
                              "PHONE_SUBSET_PROOF")
    proof = json.loads(proof_body)
    if (set(proof) != {"format", "networkId", "sourceManifest", "matches"} or
            proof.get("format") != PROOF_FORMAT or proof.get("networkId") != NETWORK_ID or
            type(proof.get("sourceManifest")) is not dict or
            set(proof["sourceManifest"]) != set(ALL_TENANTS) or
            type(proof.get("matches")) is not list or
            len(proof["matches"]) != expected_rows):
        raise ValueError("PHONE_SUBSET_PROOF_CONTEXT_INVALID")
    for tenant, info in proof["sourceManifest"].items():
        if (type(info) is not dict or
                set(info) != {"xlsSha256", "stageSha256", "uiSnapshotSha256"} or
                any(not SHA.fullmatch(str(info.get(key, ""))) for key in
                ("xlsSha256", "stageSha256", "uiSnapshotSha256"))):
            raise ValueError("PHONE_SUBSET_SOURCE_MANIFEST_INVALID")
        expected_xls = (source_tools.SOURCE_PINS[tenant][0] if tenant in TENANTS
                        else FOURTH_XLS_SHA256)
        expected_stage = (short.STAGE_SHA256[tenant] if tenant in TENANTS
                          else FOURTH_STAGE_SHA256)
        if info["xlsSha256"] != expected_xls or info["stageSha256"] != expected_stage:
            raise ValueError("PHONE_SUBSET_SOURCE_PIN_DRIFT")
    crm = json.loads(_read_pinned(crm_snapshot_path, manifest.get("crmSnapshotSha256"),
                                  "PHONE_SUBSET_CRM_SNAPSHOT"))
    revisions = json.loads(_read_pinned(revisions_path, manifest.get("revisionsSha256"),
                                        "PHONE_SUBSET_REVISIONS"))
    visits = json.loads(_read_pinned(visit_snapshot_path,
                                     manifest.get("visitSnapshotSha256"),
                                     "PHONE_SUBSET_VISIT_SNAPSHOT"))
    if (visits.get("networkId") != NETWORK_ID or
            visits.get("format") != "epilaniya.yclients-visit-link-snapshot.v1" or
            visits.get("count") != len(visits.get("visits", []))):
        raise ValueError("PHONE_SUBSET_VISIT_SNAPSHOT_CONTEXT_INVALID")
    clients, owners = _snapshot_identity(crm, revisions)
    source: dict[str, dict[str, Any]] = {}
    source_paths: dict[str, Path] = {}
    ui_by_phone: dict[str, dict[str, list[dict[str, Any]]]] = {}
    all_ui_phone_owners: dict[str, set[tuple[str, str]]] = defaultdict(set)
    source_phone_counts: dict[str, Counter[str]] = {}
    all_source_contact_owners: dict[tuple[str, str], set[str]] = defaultdict(set)
    stage_shas: dict[str, str] = {}
    for tenant in ALL_TENANTS:
        info = proof["sourceManifest"][tenant]
        ui_path = ui_root / f"{tenant}.json"
        ui = json.loads(_read_pinned(ui_path, info["uiSnapshotSha256"],
                                    "PHONE_SUBSET_UI"))
        if (str(ui.get("branch_yclients_id")) != tenant or
                type(ui.get("records")) is not list or
                ui.get("count") != len(ui["records"])):
            raise ValueError("PHONE_SUBSET_UI_CONTEXT_INVALID")
        by_phone: dict[str, list[dict[str, Any]]] = defaultdict(list)
        ui_ids = set()
        for row in ui["records"]:
            source_id = str(row.get("source_id", ""))
            if not ID.fullmatch(source_id) or source_id in ui_ids:
                raise ValueError("PHONE_SUBSET_UI_ID_INVALID")
            ui_ids.add(source_id)
            for number in _ui_phones(row):
                by_phone[number].append(row)
                all_ui_phone_owners[number].add((tenant, source_id))
        ui_by_phone[tenant] = by_phone
        stage_path = (trusted_stage_root / f"{tenant}.jsonl" if tenant in TENANTS
                      else proof_path.parent / "stages/710247.jsonl")
        stage_body = _read_pinned(stage_path, info["stageSha256"],
                                  "PHONE_SUBSET_STAGE")
        stage_shas[tenant] = info["stageSha256"]
        staged = _stage_rows(stage_body)
        for row in staged:
            if (row.get("sourceKind") != "yclients_client_report" or
                    row.get("sourceBranchYclientsId") != tenant or
                    not SHA.fullmatch(str(row.get("sourceKey", "")))):
                raise ValueError("PHONE_SUBSET_STAGE_ROW_INVALID")
            _, contacts, _ = short._contacts(row["fields"])
            for contact in contacts:
                all_source_contact_owners[contact].add(row["sourceKey"])
        if tenant not in TENANTS:
            continue
        tenant_info = manifest["tenants"][tenant]
        if (tenant_info.get("branchId") != BRANCH_IDS[tenant] or
                tenant_info.get("mappingVersion") !=
                f"yclients-clients-{tenant}-20260927-phone-subset-v3" or
                type(tenant_info.get("source")) is not dict or
                tenant_info["source"].get("xlsSha256") != info["xlsSha256"] or
                tenant_info["source"].get("stageSha256") != info["stageSha256"] or
                type(tenant_info.get("packets")) is not list):
            raise ValueError("PHONE_SUBSET_TENANT_MANIFEST_INVALID")
        xls_path = source_root / tenant / "clients.xls"
        xls_body = _read_pinned(xls_path, info["xlsSha256"],
                                "PHONE_SUBSET_XLS")
        parsed = source_tools.parse_clients(source_tools.load_pinned_xls_rows(xls_body),
                                            info["xlsSha256"], tenant)
        if (staged != parsed or
                len(parsed) != source_tools.SOURCE_PINS[tenant][1] or
                tenant_info["source"].get("rows") != len(parsed)):
            raise ValueError("PHONE_SUBSET_XLS_STAGE_MISMATCH")
        source_paths[tenant] = xls_path
        counts: Counter[str] = Counter()
        for row in parsed:
            if row["sourceKey"] in source:
                raise ValueError("PHONE_SUBSET_SOURCE_KEY_DUPLICATE")
            source[row["sourceKey"]] = row
            number = phone(row["fields"].get("phone"))
            if number:
                counts[number] += 1
        source_phone_counts[tenant] = counts
    matches: dict[str, dict[str, Any]] = {}
    by_tenant: Counter[str] = Counter()
    seen_phones: set[str] = set()
    seen_ui_ids: set[tuple[str, str]] = set()
    previous_sort_key = ""
    for match in proof["matches"]:
        if type(match) is not dict or set(match) != PROOF_FIELDS:
            raise ValueError("PHONE_SUBSET_MATCH_SHAPE_INVALID")
        tenant, key = match["sourceTenant"], match["sourceKey"]
        row = source.get(key)
        sort_key = f"{tenant}:{str(match['excelRow']).zfill(8)}:{key}"
        if (tenant not in TENANTS or key in matches or row is None or
                row["sourceBranchYclientsId"] != tenant or
                not SHA.fullmatch(str(key)) or
                match["sourceFileSha256"] != row["sourceFileSha256"] or
                match["excelRow"] != row["excelRow"] or
                match["contentHash"] != row["contentHash"] or
                match["sourceFullName"] != _source_full_name(row["fields"]) or
                sort_key <= previous_sort_key or
                (tenant, match["sourceUiId"]) in seen_ui_ids):
            raise ValueError("PHONE_SUBSET_SOURCE_MATCH_INVALID")
        previous_sort_key = sort_key
        seen_ui_ids.add((tenant, match["sourceUiId"]))
        number = match["normalizedPhone"]
        if (not isinstance(number, str) or not PHONE.fullmatch(number) or
                phone(row["fields"].get("phone")) != number[1:] or
                source_phone_counts[tenant][number[1:]] != 1 or
                number in seen_phones):
            raise ValueError("PHONE_SUBSET_SOURCE_PHONE_NOT_UNIQUE")
        seen_phones.add(number)
        primary, source_contacts, invalid_extra = short._contacts(row["fields"])
        if (primary != ("phone", number) or invalid_extra or
                any(all_source_contact_owners[contact] != {key}
                    for contact in source_contacts)):
            raise ValueError("PHONE_SUBSET_SOURCE_CONTACT_REVIEW_REQUIRED")
        ui_rows = ui_by_phone[tenant].get(number[1:], [])
        if (len(ui_rows) != 1 or str(ui_rows[0]["source_id"]) != match["sourceUiId"] or
                all_ui_phone_owners[number[1:]] != {(tenant, match["sourceUiId"])} or
                not compatible_display_name(ui_rows[0]["name"], match["sourceFullName"])):
            raise ValueError("PHONE_SUBSET_UI_MATCH_INVALID")
        target_id = match["targetClientId"]
        client = clients.get(target_id)
        if (not ID.fullmatch(str(target_id)) or client is None or
                client.get("active") not in (True, "true", "1") or
                client.get("mergedIntoId") or
                client.get("fullName") != match["targetFullName"] or
                not _two_three_name_subset(match["sourceFullName"],
                                           match["targetFullName"]) or
                owners.get(("phone", number)) != {target_id} or
                any(owners.get(contact, set()) not in (set(), {target_id})
                    for contact in source_contacts if contact != primary) or
                type(match["expectedRevision"]) is not int or
                match["expectedRevision"] < 1 or
                revisions["revisions"].get(target_id) != match["expectedRevision"]):
            raise ValueError("PHONE_SUBSET_TARGET_MATCH_INVALID")
        matches[key] = match
        by_tenant[tenant] += 1
    visit_rows = [visit for visit in visits["visits"]
                  if visit.get("clientSourceKey") in matches]
    if (len(visit_rows) != expected_visits or
            len({visit.get("sourceKey") for visit in visit_rows}) != len(visit_rows) or
            {visit["clientSourceKey"] for visit in visit_rows} != set(matches) or
            any(visit.get("branchId") != BRANCH_IDS[
                matches[visit["clientSourceKey"]]["sourceTenant"]] or
                visit.get("reviewState") != "client_candidate" or
                visit.get("correctedClientId") is not None or
                type(visit.get("revision")) is not int or visit["revision"] < 1
                for visit in visit_rows)):
        raise ValueError("PHONE_SUBSET_VISIT_COHORT_INVALID")
    packets: list[dict[str, Any]] = []
    selected: set[str] = set()
    for tenant in TENANTS:
        tenant_info = manifest["tenants"][tenant]
        observed = 0
        for index, item in enumerate(tenant_info["packets"], 1):
            expected_name = f"{tenant}/client-phone-subset-{index:03d}.json"
            if (type(item) is not dict or item.get("name") != expected_name or
                    type(item.get("rows")) is not int or
                    not 1 <= item["rows"] <= source_tools.MAX_PACKET_ROWS or
                    type(item.get("bytes")) is not int or
                    not 1 <= item["bytes"] < source_tools.MAX_PACKET_BYTES):
                raise ValueError("PHONE_SUBSET_PACKET_INVENTORY_INVALID")
            packet_path = manifest_path.parent / expected_name
            body = _read_pinned(packet_path, item.get("sha256"),
                                "PHONE_SUBSET_PACKET")
            if len(body) != item["bytes"]:
                raise ValueError("PHONE_SUBSET_PACKET_SIZE_INVALID")
            records = json.loads(body)
            if type(records) is not list or len(records) != item["rows"]:
                raise ValueError("PHONE_SUBSET_PACKET_ROWS_INVALID")
            for record in records:
                if (type(record) is not dict or set(record) !=
                        {"module", "externalId", "data"} or
                        record["module"] != "yclients_client_links" or
                        record["externalId"] in selected or
                        record["externalId"] not in matches):
                    raise ValueError("PHONE_SUBSET_PACKET_KEY_INVALID")
                key = record["externalId"]
                match, row = matches[key], source[key]
                if match["sourceTenant"] != tenant:
                    raise ValueError("PHONE_SUBSET_PACKET_TENANT_INVALID")
                expected_data = {"branch_id": BRANCH_IDS[tenant],
                                 "source_file_sha256": match["sourceFileSha256"],
                                 "source_row_start": str(match["excelRow"]),
                                 "content_hash": match["contentHash"],
                                 "full_name": match["sourceFullName"],
                                 "phone": str(row["fields"]["phone"]),
                                 "decision": "link",
                                 "target_client_id": match["targetClientId"],
                                 "expected_revision": match["expectedRevision"]}
                if record["data"] != expected_data:
                    raise ValueError("PHONE_SUBSET_PACKET_SEMANTICS_INVALID")
                selected.add(key)
                observed += 1
            packets.append({"tenant": tenant, "name": expected_name,
                            "sha256": item["sha256"], "body": body,
                            "rows": records})
        if observed != tenant_info.get("candidateRows") or observed != by_tenant[tenant]:
            raise ValueError("PHONE_SUBSET_TENANT_COVERAGE_INVALID")
    if selected != set(matches) or len(selected) != expected_rows:
        raise ValueError("PHONE_SUBSET_PACKET_COVERAGE_INVALID")
    expected_runtime = {"helperSha256": transport._sha((ROOT /
        "modules/domain/imports/yclients-client-reconcile.mjs").read_bytes()),
        "operationsSha256": transport._sha((ROOT /
        "modules/domain/operations/operations.mjs").read_bytes()),
        "stageShas": stage_shas, "proofSha256": manifest["proofSha256"],
        "uiShas": {tenant: proof["sourceManifest"][tenant]["uiSnapshotSha256"]
                   for tenant in ALL_TENANTS}}
    return {"manifest": manifest, "manifestSha256": manifest_sha256,
            "proofSha256": manifest["proofSha256"], "matches": matches,
            "packets": packets, "source": source, "sourcePaths": source_paths,
            "runtimeProof": expected_runtime,
            "counts": {"clientRows": len(selected), "packetCount": len(packets),
                       "tenantRows": dict(by_tenant), "visitRows": len(visit_rows)}}


class LiveAdapter(transport.LiveAdapter):
    """Use the same transport but include the new trusted proof/UI files."""

    def runtime_proof(self) -> dict[str, Any]:
        stage_paths = {tenant: (ROOT /
            ".runtime/yclients-client-source-proof-20260926" / f"{tenant}.jsonl")
            for tenant in TENANTS}
        stage_paths["710247"] = PRIVATE / "stages/710247.jsonl"
        ui_paths = {tenant: PRIVATE / "ui" / f"{tenant}.json"
                    for tenant in ALL_TENANTS}
        for path in (*stage_paths.values(), *ui_paths.values(), PRIVATE / "proof.json"):
            transport._private_file(path)
        return {"helperSha256": transport._sha((ROOT /
            "modules/domain/imports/yclients-client-reconcile.mjs").read_bytes()),
            "operationsSha256": transport._sha((ROOT /
            "modules/domain/operations/operations.mjs").read_bytes()),
            "stageShas": {tenant: transport._sha(path.read_bytes()) for tenant, path in
                          stage_paths.items()},
            "proofSha256": transport._sha((PRIVATE / "proof.json").read_bytes()),
            "uiShas": {tenant: transport._sha(path.read_bytes()) for tenant, path in
                       ui_paths.items()}}


def check_live(bundle: dict[str, Any], snapshot: dict[str, Any],
               committed_keys: set[str] = frozenset(),
               uncertain_keys: set[str] = frozenset()) -> dict[str, Any]:
    """Reject identity drift; only a bound receipt authorizes a mapped row."""
    if (snapshot.get("networkId") != bundle["manifest"]["networkId"] or
            snapshot.get("atomic") is not False or
            any(type(snapshot.get(key)) is not list for key in
                ("networks", "branches", "clients", "client_contacts", "external_ids"))):
        raise ValueError("PHONE_SUBSET_LIVE_CONTEXT_INVALID")
    network_id = bundle["manifest"]["networkId"]
    networks = [row for row in snapshot["networks"] if row.get("id") == network_id]
    if (len(networks) != 1 or
            transport._value(networks[0], "code") != transport.NETWORK_CODE or
            not transport._active(transport._value(networks[0], "active"))):
        raise ValueError("PHONE_SUBSET_NETWORK_DRIFT")
    branches = {row["id"]: row for row in snapshot["branches"]}
    clients = {row["id"]: row for row in snapshot["clients"]}
    if len(branches) != len(snapshot["branches"]) or len(clients) != len(snapshot["clients"]):
        raise ValueError("PHONE_SUBSET_LIVE_ID_DUPLICATE")
    links: dict[tuple[str, str, str], list[dict[str, Any]]] = defaultdict(list)
    for row in snapshot["external_ids"]:
        if transport._value(row, "source_system") == "yclients":
            links[(str(transport._value(row, "source_tenant")),
                   str(transport._value(row, "entity_kind")),
                   str(transport._value(row, "external_id")))].append(row)
    owners: dict[tuple[str, str], set[str]] = defaultdict(set)
    for row in snapshot["client_contacts"]:
        if not transport._active(transport._value(row, "active")):
            continue
        kind, raw = (transport._value(row, "kind"),
                     transport._value(row, "normalized_value"))
        value = ("+" + phone(raw) if kind == "phone" and phone(raw) else
                 email(raw) if kind == "email" else None)
        if value:
            owners[(kind, value)].add(str(transport._value(row, "client_id")))
    for tenant in TENANTS:
        branch_id = bundle["manifest"]["tenants"][tenant]["branchId"]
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
            raise ValueError("PHONE_SUBSET_BRANCH_DRIFT")
    mapped: set[str] = set()
    for key, match in bundle["matches"].items():
        tenant = match["sourceTenant"]
        client = clients.get(match["targetClientId"])
        primary, contacts, invalid_extra = short._contacts(bundle["source"][key]["fields"])
        if (client is None or transport._value(client, "network_id") != network_id or
                not transport._active(transport._value(client, "active")) or
                transport._value(client, "merged_into_id") not in (None, "") or
                transport._value(client, "full_name") != match["targetFullName"] or
                client.get("revision") != match["expectedRevision"] or
                not _two_three_name_subset(_source_full_name(bundle["source"][key]["fields"]),
                                           match["targetFullName"]) or
                invalid_extra or primary != ("phone", match["normalizedPhone"]) or
                owners.get(primary) != {match["targetClientId"]} or
                any(owners.get(contact, set()) not in (set(), {match["targetClientId"]})
                    for contact in contacts if contact != primary)):
            raise ValueError("PHONE_SUBSET_TARGET_LIVE_DRIFT")
        external = links.get((tenant, "clients", key), [])
        if len(external) > 1:
            raise ValueError("PHONE_SUBSET_MAPPING_DUPLICATE")
        if external:
            if (key not in committed_keys and key not in uncertain_keys or
                    transport._value(external[0], "target_module") != "clients" or
                    transport._value(external[0], "target_record_id") != match["targetClientId"]):
                raise ValueError("PHONE_SUBSET_UNLEDGERED_OR_WRONG_MAPPING")
            mapped.add(key)
        elif key in committed_keys:
            raise ValueError("PHONE_SUBSET_COMMITTED_MAPPING_MISSING")
    return {"mappedKeys": mapped, "capturedAt": snapshot.get("capturedAt"),
            "snapshotAtomic": False}


def _key_base(bundle: dict[str, Any], packet: dict[str, Any], number: int) -> str:
    return (f"yclients:phone-subset-v3:{packet['tenant']}:"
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


def _applied_result(result: dict[str, Any], count: int, preview_hash: str) -> None:
    transport._apply_result(result, count, preview_hash)
    if (result["inserted"] != count or result["skipped"] != 0 or
            result["createdClients"] != 0 or result["linkedClients"] != count):
        raise ValueError("PHONE_SUBSET_LINK_ONLY_RESULT_INVALID")


def _context(bundle: dict[str, Any], actor_id: str) -> dict[str, Any]:
    return {"format": LEDGER_FORMAT, "manifestSha256": bundle["manifestSha256"],
            "proofSha256": bundle["proofSha256"],
            "networkId": bundle["manifest"]["networkId"], "actorId": actor_id,
            "runtimeProof": bundle["runtimeProof"],
            "sourceXlsSha256": {tenant: details["source"]["xlsSha256"] for tenant,
                                 details in bundle["manifest"]["tenants"].items()},
            "packetCount": len(bundle["packets"])}


def _receipt_state(bundle: dict[str, Any], adapter: Any,
                   state: dict[str, Any]) -> tuple[set[str], set[str]]:
    committed: set[str] = set()
    uncertain: set[str] = set()
    for number, packet in enumerate(bundle["packets"], 1):
        entry = state["packets"].get(packet["name"], {})
        phase = entry.get("apply")
        if phase is None:
            if entry.get("verified") is True:
                raise ValueError("PHONE_SUBSET_VERIFIED_WITHOUT_APPLY")
            continue
        source = state["sources"].get(packet["tenant"])
        attachment = entry.get("attachment")
        reference = state.get("backup", {}).get("reference")
        preview_hash = entry.get("previewHash")
        if (type(source) is not dict or type(attachment) is not dict or
                not isinstance(reference, str) or not SHA.fullmatch(str(preview_hash))):
            raise ValueError("PHONE_SUBSET_APPLY_CONTEXT_INCOMPLETE")
        request = {**_request(bundle, packet, source, attachment),
                   "mode": "apply", "confirm": True,
                   "previewHash": preview_hash, "backupReference": reference}
        envelope = transport._envelope(_key_base(bundle, packet, number) + ":apply",
                                       request)
        if phase.get("envelope") != envelope:
            raise ValueError("PHONE_SUBSET_APPLY_ENVELOPE_DRIFT")
        result = transport._receipt_result(adapter.receipt(state["networkId"],
                                          envelope["operationKey"]),
                                           envelope, state["actorId"])
        keys = {row["externalId"] for row in packet["rows"]}
        if result is not None:
            _applied_result(result, len(keys), preview_hash)
            committed.update(keys)
        elif type(phase.get("attempts")) is int and phase["attempts"] > 0:
            if entry.get("verified") is True:
                raise ValueError("PHONE_SUBSET_VERIFIED_RECEIPT_MISSING")
            uncertain.update(keys)
        elif entry.get("verified") is True:
            raise ValueError("PHONE_SUBSET_VERIFIED_RECEIPT_MISSING")
    return committed, uncertain


def run_live(bundle: dict[str, Any], adapter: Any, ledger_path: Path, *,
             mode: str, max_packets: int, backup_verifier: Any | None = None
             ) -> dict[str, Any]:
    if (mode not in ("preview", "apply") or type(max_packets) is not int or
            not 1 <= max_packets <= len(bundle["packets"])):
        raise ValueError("PHONE_SUBSET_RUN_MODE_OR_LIMIT_INVALID")
    transport._private_directory(ledger_path.parent)
    lock_path = ledger_path.with_name(ledger_path.name + ".lock")
    if lock_path.is_symlink():
        raise ValueError("PHONE_SUBSET_LEDGER_LOCK_SYMLINK")
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        transport._private_file(lock_path)
        actor_id = adapter.actor_id()
        if not ID.fullmatch(actor_id) or adapter.runtime_proof() != bundle["runtimeProof"]:
            raise ValueError("PHONE_SUBSET_ACTOR_OR_RUNTIME_PROOF_DRIFT")
        state = transport._load_ledger(ledger_path, _context(bundle, actor_id))
        backup_check = backup_verifier or transport.verify_backup
        if "backup" in state:
            reference, hashes = backup_check(state["backup"]["reference"],
                                             state["backup"]["sha256"])
            if (reference != state["backup"]["reference"] or
                    hashes != state["backup"]["sha256"]):
                raise ValueError("PHONE_SUBSET_SAVED_BACKUP_DRIFT")
        committed, uncertain = _receipt_state(bundle, adapter, state)
        check_live(bundle, adapter.snapshot(state["networkId"]), committed, uncertain)
        for number, packet in enumerate(bundle["packets"][:max_packets], 1):
            tenant, name = packet["tenant"], packet["name"]
            xls = bundle["sourcePaths"][tenant].read_bytes()
            xls_sha = bundle["manifest"]["tenants"][tenant]["source"]["xlsSha256"]
            if transport._sha(xls) != xls_sha:
                raise ValueError("PHONE_SUBSET_SOURCE_XLS_CHANGED")
            source = state["sources"].get(tenant)
            if source is None:
                source = transport._attachment(adapter, actor_id, xls,
                                               f"yclients-phone-subset-{tenant}.xls", xls_sha)
                state["sources"][tenant] = source
                transport._save_ledger(ledger_path, state)
            transport._check_saved_attachment(adapter, actor_id, source, xls_sha, len(xls))
            entry = state["packets"].get(name)
            if entry is None:
                entry = {"sha256": packet["sha256"], "rows": len(packet["rows"])}
                state["packets"][name] = entry
                transport._save_ledger(ledger_path, state)
            elif (entry.get("sha256") != packet["sha256"] or
                  entry.get("rows") != len(packet["rows"])):
                raise ValueError("PHONE_SUBSET_LEDGER_PACKET_DRIFT")
            attachment = entry.get("attachment")
            if attachment is None:
                attachment = transport._attachment(adapter, actor_id, packet["body"],
                                                   Path(name).name, packet["sha256"])
                entry["attachment"] = attachment
                transport._save_ledger(ledger_path, state)
            transport._check_saved_attachment(adapter, actor_id, attachment,
                                              packet["sha256"], len(packet["body"]))
            request = _request(bundle, packet, source, attachment)
            preview_phase = transport._journal(state, ledger_path, entry, "preview",
                transport._envelope(_key_base(bundle, packet, number) + ":preview", request))
            packet_keys = {row["externalId"] for row in packet["rows"]}

            def fresh_check() -> None:
                if adapter.runtime_proof() != bundle["runtimeProof"]:
                    raise ValueError("PHONE_SUBSET_RUNTIME_SOURCE_PROOF_DRIFT")
                committed_now, uncertain_now = _receipt_state(bundle, adapter, state)
                check_live(bundle, adapter.snapshot(state["networkId"]),
                           committed_now, uncertain_now)
                transport._check_saved_attachment(adapter, actor_id, source,
                                                  xls_sha, len(xls))
                transport._check_saved_attachment(adapter, actor_id, attachment,
                                                  packet["sha256"], len(packet["body"]))

            fresh_check()
            preview = transport._execute(adapter, state, ledger_path,
                                         preview_phase, fresh_check)
            preview_hash = transport._preview_result(preview, len(packet["rows"]), 0)
            if entry.get("previewHash") not in (None, preview_hash):
                raise ValueError("PHONE_SUBSET_PREVIEW_HASH_DRIFT")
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
            apply_phase = transport._journal(state, ledger_path, entry, "apply",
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
                raise ValueError("PHONE_SUBSET_APPLY_READBACK_INCOMPLETE")
            entry["verified"] = True
            transport._save_ledger(ledger_path, state)
        committed, uncertain = _receipt_state(bundle, adapter, state)
        final = check_live(bundle, adapter.snapshot(state["networkId"]),
                           committed, uncertain)
        selected = {row["externalId"] for packet in bundle["packets"][:max_packets]
                    for row in packet["rows"]}
        if mode == "apply" and not selected <= final["mappedKeys"]:
            raise ValueError("PHONE_SUBSET_FINAL_READBACK_INCOMPLETE")
        return {"mode": mode, "packets": max_packets, "rows": len(selected),
                "mappedRows": len(final["mappedKeys"]),
                "manifestSha256": bundle["manifestSha256"],
                "snapshotAtomic": False}
    finally:
        os.close(lock_fd)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=PRIVATE / "packets/manifest.json")
    parser.add_argument("--proof", type=Path, default=PRIVATE / "proof.json")
    parser.add_argument("--manifest-sha256", required=True,
                        help="Reviewed out-of-band SHA-256 of packet manifest")
    parser.add_argument("--source-root", type=Path,
                        default=ROOT / ".runtime/yclients-client-multibranch-20260926")
    parser.add_argument("--trusted-stage-root", type=Path,
                        default=ROOT / ".runtime/yclients-client-source-proof-20260926")
    parser.add_argument("--ui-root", type=Path, default=PRIVATE / "ui")
    parser.add_argument("--crm-snapshot", type=Path,
                        default=PRIVATE / "crm-snapshot.json")
    parser.add_argument("--revisions", type=Path,
                        default=PRIVATE / "crm-client-revisions.json")
    parser.add_argument("--visit-snapshot", type=Path,
                        default=PRIVATE / "visits-snapshot.json")
    parser.add_argument("--ledger", type=Path, default=PRIVATE / "run-ledger.json")
    parser.add_argument("--max-packets", type=int, default=1)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--inspect", action="store_true")
    mode.add_argument("--preview", action="store_true")
    mode.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    try:
        if args.preview or args.apply:
            if (ROOT.resolve() != Path("/srv/epilaniya") or
                    args.proof.resolve() != (PRIVATE / "proof.json").resolve() or
                    args.manifest.resolve() != (PRIVATE / "packets/manifest.json").resolve() or
                    args.ledger.resolve() != (PRIVATE / "run-ledger.json").resolve()):
                raise ValueError("PHONE_SUBSET_COMMAND_REQUIRES_FIXED_CRM_HOST_CONTEXT")
        bundle = load_bundle(args.manifest, args.proof, args.source_root,
                             args.trusted_stage_root, args.ui_root,
                             args.crm_snapshot, args.revisions, args.visit_snapshot,
                             manifest_sha256=args.manifest_sha256)
        if args.preview or args.apply:
            result = run_live(bundle, LiveAdapter(), args.ledger,
                              mode="apply" if args.apply else "preview",
                              max_packets=args.max_packets)
        else:
            result = {"mode": "inspect", "validated": True,
                      "manifestSha256": bundle["manifestSha256"],
                      **bundle["counts"]}
    except (ValueError, FileNotFoundError, KeyError, TypeError) as exc:
        parser.exit(1, f"PHONE_SUBSET_RUN_FAILED: {str(exc).split(':')[0]}\n")
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
