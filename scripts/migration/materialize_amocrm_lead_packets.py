#!/usr/bin/env python3
"""Create private WF-27 lead packets only after WF-01 receipt and CRM readback.

No CRM writes, uploads or workflow invocations happen here. An approved private
plan hash, fresh read-only snapshot and exact WF-01 command receipts are required.
The source CSV and each resulting JSON packet must later be attached to WF-27.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
from typing import Any

from audit_amocrm_leads import active, digest, file_sha256, name_tokens, _private_output, _write_private
from prepare_amocrm_new_clients import APPROVED_SOURCE_TENANT, PLAN_FORMAT
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.migration.yclients.resolve_legacy_visits import phone
from snapshot_amo_reconciliation import FORMAT as SNAPSHOT_FORMAT


APPROVAL_FORMAT = "epilaniya.amocrm-new-client-approval.v1"
PACKET_FORMAT = "epilaniya.amocrm-lead-wf27-packets.v1"
MAX_PACKET_BYTES = 900_000
MAX_PACKET_ROWS = 250


def packet_batches(rows: list[dict]) -> list[bytes]:
    batches, current = [], []
    for row in rows:
        trial = current + [row]
        encoded = json.dumps(trial, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if current and (len(trial) > MAX_PACKET_ROWS or len(encoded) > MAX_PACKET_BYTES):
            batches.append(json.dumps(current, ensure_ascii=False,
                                      separators=(",", ":")).encode("utf-8"))
            current = [row]
            encoded = json.dumps(current, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        else:
            current = trial
        if len(encoded) > MAX_PACKET_BYTES:
            raise ValueError("SINGLE_LEAD_EXCEEDS_PACKET_LIMIT")
    if current:
        batches.append(json.dumps(current, ensure_ascii=False,
                                  separators=(",", ":")).encode("utf-8"))
    return batches


def _one_by(rows: list[dict], key: str, duplicate_code: str) -> dict[str, dict]:
    out = {}
    for row in rows:
        value = str(row[key])
        if value in out:
            raise ValueError(duplicate_code)
        out[value] = row
    return out


def materialize(plan_path: Path, approval_path: Path, snapshot_path: Path,
                source_path: Path, output_dir: Path) -> dict[str, Any]:
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    approval = json.loads(approval_path.read_text(encoding="utf-8"))
    snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
    plan_hash = file_sha256(plan_path)
    if (plan.get("format") != PLAN_FORMAT or plan.get("mode") != "offline_review_only" or
            plan.get("sourceTenant") != APPROVED_SOURCE_TENANT or
            plan.get("sourceTenantKind") != "project_approved_namespace_not_provider_account_id" or
            file_sha256(source_path) != plan.get("sourceFileSha256") or
            len(plan.get("clients", [])) != plan.get("clientCount") or
            sum(len(item["leadTemplates"]) for item in plan["clients"]) != plan.get("leadCount")):
        raise ValueError("PLAN_CONTEXT_INVALID")
    reviewed_at = approval.get("approvedAtUtc")
    try:
        approval_time = datetime.fromisoformat(reviewed_at.replace("Z", "+00:00"))
    except (AttributeError, ValueError) as exc:
        raise ValueError("APPROVAL_TIME_INVALID") from exc
    if (approval.get("format") != APPROVAL_FORMAT or
            approval.get("planSha256") != plan_hash or
            approval.get("networkId") != plan["networkId"] or
            approval.get("sourceTenant") != APPROVED_SOURCE_TENANT or
            approval.get("sourceFileSha256") != plan["sourceFileSha256"] or
            not str(approval.get("approvedBy", "")).strip() or
            approval_time.utcoffset() is None or
            approval.get("confirmNewClientIdentityReview") is not True or
            not isinstance(approval.get("approvedSourceYclientsClientIds"), list)):
        raise ValueError("APPROVAL_CONTEXT_INVALID")
    if (snapshot.get("format") != SNAPSHOT_FORMAT or
            snapshot.get("networkId") != plan["networkId"] or
            snapshot.get("atomic") is not False or
            not isinstance(snapshot.get("clientCommandReceipts"), list) or
            not isinstance(snapshot.get("leadExternalIds"), list)):
        raise ValueError("READBACK_SNAPSHOT_INVALID")
    if datetime.fromisoformat(snapshot["capturedAt"]) < approval_time:
        raise ValueError("READBACK_PRECEDES_APPROVAL")
    approved_ids = approval["approvedSourceYclientsClientIds"]
    if not approved_ids or len(approved_ids) != len(set(approved_ids)):
        raise ValueError("APPROVED_CLIENT_ID_SET_INVALID")
    plans = _one_by(plan["clients"], "sourceYclientsClientId", "PLAN_DUPLICATE_YCLIENTS_ID")
    if any(client_id not in plans for client_id in approved_ids):
        raise ValueError("APPROVED_CLIENT_NOT_IN_PLAN")
    receipts = _one_by(snapshot["clientCommandReceipts"], "operationKey",
                       "DUPLICATE_WF01_RECEIPT")
    clients = _one_by(snapshot["clients"], "id", "DUPLICATE_READBACK_CLIENT")
    client_links = {}
    for link in snapshot["clientExternalIds"]:
        if link["sourceSystem"] != "amocrm" or link["sourceTenant"] != APPROVED_SOURCE_TENANT:
            continue
        external_id = link["externalId"]
        if external_id in client_links:
            raise ValueError("DUPLICATE_AMO_CLIENT_EXTERNAL_ID")
        client_links[external_id] = link
    contacts: dict[str, set[str]] = defaultdict(set)
    for row in snapshot["clientContacts"]:
        if row["kind"] == "phone" and active(row["active"]):
            number = phone(row["normalizedValue"])
            if number:
                contacts[number].add(row["clientId"])
    branches = _one_by(snapshot["branches"], "id", "DUPLICATE_READBACK_BRANCH")
    stages = _one_by(snapshot["lifecycleStates"], "id", "DUPLICATE_READBACK_STAGE")
    channels = _one_by(snapshot["channels"], "id", "DUPLICATE_READBACK_CHANNEL")
    leads = _one_by(snapshot["leads"], "id", "DUPLICATE_READBACK_LEAD")
    lead_links = {}
    for link in snapshot["leadExternalIds"]:
        if link["sourceSystem"] != "amocrm" or link["sourceTenant"] != APPROVED_SOURCE_TENANT:
            continue
        external_id = link["externalId"]
        if external_id in lead_links:
            raise ValueError("DUPLICATE_AMO_LEAD_EXTERNAL_ID")
        lead_links[external_id] = link
    rows = []
    pending = []
    for source_yc_id in sorted(approved_ids, key=lambda x: (len(x), x)):
        item = plans[source_yc_id]
        request = item["wf01Request"]
        key = item["wf01OperationKey"]
        receipt = receipts.get(key)
        if not receipt:
            pending.append(source_yc_id)
            continue
        if (receipt.get("command") != "WF-01" or
                receipt.get("requestHash") != digest({"code": "WF-01", "request": request}) or
                receipt.get("status") != 200 or receipt.get("ok") != "true" or
                not re.fullmatch(r"[0-9]+", str(receipt.get("clientId", "")))):
            raise ValueError("WF01_RECEIPT_NOT_MATCHED_SUCCESS")
        client_id = str(receipt["clientId"])
        client = clients.get(client_id)
        link = client_links.get(item["sourceExternalId"])
        if (not client or not active(client["active"]) or client["mergedIntoId"] or
                client.get("fullName") != request["fullName"] or
                item["wf01RequestSha256"] != digest(request) or
                not link or link["entityKind"] != "clients" or
                link["targetModule"] != "clients" or link["targetRecordId"] != client_id):
            raise ValueError("WF01_CLIENT_READBACK_MISMATCH")
        number = phone(request["contacts"][0]["value"])
        if not number or contacts[number] != {client_id}:
            raise ValueError("WF01_CONTACT_READBACK_MISMATCH")
        for template in item["leadTemplates"]:
            raw = template["dataWithoutClientId"]
            branch = branches.get(raw["branch_id"])
            stage = stages.get(raw["stage_id"])
            channel = channels.get(raw["source_id"])
            if (not branch or not active(branch["active"]) or
                    branch["code"] != "YC-" + raw["source_company_yclients_id"] or
                    not stage or not active(stage["active"]) or
                    stage["entityKind"] != "lead" or stage["name"] != raw["source_stage"] or
                    not channel or not active(channel["active"]) or
                    channel["code"] != "amocrm_import" or
                    raw["source_tenant"] != APPROVED_SOURCE_TENANT or
                    raw["source_file_sha256"] != plan["sourceFileSha256"] or
                    raw["source_record_id"] != template["externalId"]):
                raise ValueError("LEAD_TARGET_READBACK_MISMATCH")
            existing = lead_links.get(template["externalId"])
            if existing:
                prior = leads.get(existing["targetRecordId"])
                if (existing["targetModule"] != "leads" or not prior or
                        prior["clientId"] != client_id or
                        prior["branchId"] != raw["branch_id"] or
                        prior["stageId"] != raw["stage_id"] or
                        prior["sourceId"] != raw["source_id"] or
                        prior["sourceSystem"] != "amocrm" or
                        prior["sourceTenant"] != APPROVED_SOURCE_TENANT or
                        prior["sourceRecordId"] != template["externalId"]):
                    raise ValueError("EXISTING_AMO_LEAD_COLLISION")
            rows.append({"module": "leads", "externalId": template["externalId"],
                         "data": {"client_id": client_id, **raw}})
    if not rows:
        raise ValueError("NO_CONFIRMED_WF01_CLIENTS")
    if len({row["externalId"] for row in rows}) != len(rows):
        raise ValueError("DUPLICATE_AMO_LEAD_ID_IN_PLAN")
    _private_output(output_dir)
    manifest = {
        "format": PACKET_FORMAT,
        "mode": "offline_packets_only",
        "networkId": plan["networkId"],
        "sourceSystem": "amocrm",
        "sourceTenant": APPROVED_SOURCE_TENANT,
        "sourceTenantKind": "project_approved_namespace_not_provider_account_id",
        "sourceFileSha256": plan["sourceFileSha256"],
        "planSha256": plan_hash,
        "approvalSha256": file_sha256(approval_path),
        "readbackSnapshotSha256": file_sha256(snapshot_path),
        "mappingVersion": "amocrm-leads-v1:" + plan_hash[:16],
        "clientCount": len(approved_ids) - len(pending),
        "leadCount": len(rows),
        "pendingApprovedClientCount": len(pending),
        "packets": [],
    }
    for index, body in enumerate(packet_batches(rows), 1):
        filename = f"amocrm-leads-{index:03d}.json"
        stored = body + b"\n"
        _write_private(output_dir / filename, stored.decode("utf-8"))
        manifest["packets"].append({
            "name": filename, "count": len(json.loads(body)),
            "bytes": len(stored), "sha256": hashlib.sha256(stored).hexdigest()})
    if sum(item["count"] for item in manifest["packets"]) != len(rows):
        raise ValueError("PACKET_COUNT_MISMATCH")
    _write_private(output_dir / "manifest.json",
                   json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
    return {"mode": "offline_packets_only", "clientCount": manifest["clientCount"],
            "leadCount": manifest["leadCount"], "pendingApprovedClientCount": len(pending),
            "packetCount": len(manifest["packets"])}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", required=True, type=Path)
    parser.add_argument("--approval", required=True, type=Path)
    parser.add_argument("--crm-readback-snapshot", required=True, type=Path)
    parser.add_argument("--source-csv", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    args = parser.parse_args()
    print(json.dumps(materialize(args.plan, args.approval, args.crm_readback_snapshot,
                                 args.source_csv, args.output_dir),
                     ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
