#!/usr/bin/env python3
"""Offline, fail-closed plan for *new* amoCRM clients and exact-stage leads.

The plan is private: it contains names and phone numbers. It does not call CRM.
WF-01 requests omit sourceId, so they cannot invent an acquisition touchpoint.
Lead rows are deliberately templates without client_id; they cannot be sent to
WF-27 until the corresponding WF-01 result has been read back and approved.
No YCLIENTS/XLS external identity mapping is created by this plan.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import re
from typing import Any

from audit_amocrm_leads import (active, digest, file_sha256, lead_phone,
                                 name_tokens, parse_date, read_csv, _private_output,
                                 _write_private)
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.migration.yclients.resolve_legacy_visits import phone
from snapshot_amo_reconciliation import FORMAT as SNAPSHOT_FORMAT


PLAN_FORMAT = "epilaniya.amocrm-new-client-plan.v1"
APPROVED_SOURCE_TENANT = "epilaniya:amocrm:main"  # Project namespace, not an amo account ID.
NETWORK_ID_RE = re.compile(r"^[0-9]+$")
SOURCE_COLUMN = "Источник заявок"


def wf01_operation_key(source_hash: str, source_yclients_client_id: str) -> str:
    """Same CSV retries exactly; a future export gets a new receipt but same external ID."""
    if not re.fullmatch(r"[a-f0-9]{64}", source_hash) or not NETWORK_ID_RE.fullmatch(source_yclients_client_id):
        raise ValueError("WF01_OPERATION_KEY_CONTEXT_INVALID")
    return f"amocrm:client:{APPROVED_SOURCE_TENANT}:{source_hash}:{source_yclients_client_id}"


def _unique_by(rows: list[dict], field: str, code: str) -> dict[str, dict]:
    out = {}
    for row in rows:
        key = str(row[field])
        if key in out:
            raise ValueError(code)
        out[key] = row
    return out


def load_evidence(leads_path: Path, review_path: Path, summary_path: Path,
                  snapshot_path: Path, network_id: str) -> tuple[list[str], list[list[str]], list[dict],
                                                                    dict, dict]:
    if not NETWORK_ID_RE.fullmatch(network_id):
        raise ValueError("NETWORK_ID_INVALID")
    header, rows, source_hash = read_csv(leads_path)
    if SOURCE_COLUMN not in header:
        raise ValueError("SOURCE_CHANNEL_COLUMN_MISSING")
    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
    if (summary.get("mode") != "offline_audit_only" or
            summary.get("sourceTenant") != APPROVED_SOURCE_TENANT or
            summary.get("sourceFileSha256") != source_hash or
            summary.get("leadRows") != len(rows) or
            summary.get("evidenceFileSha256", {}).get("crmReconciliationSnapshot") != file_sha256(snapshot_path) or
            summary.get("crmReconciliation", {}).get("networkId") != network_id):
        raise ValueError("AUDIT_CONTEXT_STALE")
    if (snapshot.get("format") != SNAPSHOT_FORMAT or snapshot.get("networkId") != network_id or
            snapshot.get("atomic") is not False or
            not snapshot.get("containsPrivateContacts")):
        raise ValueError("SNAPSHOT_CONTEXT_INVALID")
    review = [json.loads(line) for line in review_path.read_text(encoding="utf-8").splitlines()]
    if len(review) != len(rows):
        raise ValueError("REVIEW_ROW_COUNT_MISMATCH")
    positions = {name: header.index(name) for name in header}
    for ordinal, (raw, audited) in enumerate(zip(rows, review), 2):
        if (audited.get("sourceSystem") != "amocrm" or
                audited.get("sourceTenant") != summary.get("sourceTenant") or
                audited.get("sourceFileSha256") != source_hash or
                audited.get("csvRecordOrdinal") != ordinal or
                audited.get("rowContentSha256") != digest(raw) or
                audited.get("sourceLeadId") != raw[positions["ID"]].strip() or
                audited.get("sourcePipeline") != raw[positions["Воронка"]].strip() or
                audited.get("sourceStage") != raw[positions["Этап сделки"]].strip() or
                audited.get("sourceYclientsClientId") !=
                (raw[positions["ID клиента, Yclients"]].strip() or None) or
                audited.get("sourceYclientsCompanyId") !=
                (raw[positions["ID компании YC1"]].strip() or None)):
            raise ValueError("REVIEW_ROW_PROVENANCE_MISMATCH")
    return header, rows, review, summary, snapshot


def prepare(leads_path: Path, review_path: Path, summary_path: Path,
            snapshot_path: Path, network_id: str,
            output_dir: Path | None = None) -> dict[str, Any]:
    header, rows, review, summary, snapshot = load_evidence(
        leads_path, review_path, summary_path, snapshot_path, network_id)
    positions = {name: header.index(name) for name in header}
    by_yc: dict[str, list[tuple[list[str], dict]]] = defaultdict(list)
    source_name_yc_ids: dict[tuple[str, ...], set[str]] = defaultdict(set)
    for raw, audited in zip(rows, review):
        if audited["sourceYclientsClientId"]:
            by_yc[audited["sourceYclientsClientId"]].append((raw, audited))
        tokens = name_tokens(raw[positions["Полное имя контакта"]].strip())
        if tokens:
            source_name_yc_ids[tokens].add(audited["sourceYclientsClientId"] or "<missing>")

    clients = _unique_by(snapshot["clients"], "id", "SNAPSHOT_DUPLICATE_CLIENT")
    active_names: dict[tuple[str, ...], set[str]] = defaultdict(set)
    for client in clients.values():
        if active(client["active"]) and not client["mergedIntoId"]:
            tokens = name_tokens(client.get("fullName") or "")
            if tokens:
                active_names[tokens].add(client["id"])
    active_phones: dict[str, set[str]] = defaultdict(set)
    for contact in snapshot["clientContacts"]:
        if contact["kind"] == "phone" and active(contact["active"]):
            normalized = phone(contact["normalizedValue"])
            if normalized:
                active_phones[normalized].add(contact["clientId"])
    stages: dict[str, list[dict]] = defaultdict(list)
    for stage in snapshot["lifecycleStates"]:
        if stage["entityKind"] == "lead" and active(stage["active"]):
            stages[stage["name"]].append(stage)
    channel = [row for row in snapshot["channels"]
               if row["code"] == "amocrm_import" and active(row["active"])]
    branches: dict[str, list[dict]] = defaultdict(list)
    for branch in snapshot["branches"]:
        if active(branch["active"]):
            branches[branch["code"]].append(branch)

    reasons: Counter[str] = Counter()
    plans: list[dict] = []
    for yc_id in sorted(by_yc, key=lambda x: (len(x), x)):
        group = by_yc[yc_id]
        if not all(audited["status"] == "new_client_candidate" and
                   audited.get("crmReconciliationCode") ==
                   "NO_LIVE_PHONE_COLLISION_CLIENT_ABSENCE_UNPROVEN"
                   for _, audited in group):
            reasons["NOT_ALL_ROWS_NEW_CANDIDATE"] += 1
            continue
        company_ids = {audited["sourceYclientsCompanyId"] for _, audited in group}
        ui_branches = {audited["uiBranchYclientsId"] for _, audited in group}
        if (len(company_ids) != 1 or len(ui_branches) != 1 or
                not next(iter(company_ids)) or company_ids != ui_branches):
            reasons["SOURCE_COMPANY_NOT_EXPLICIT_OR_CONFLICTS_WITH_UI"] += 1
            continue
        company = next(iter(company_ids))
        branch = branches.get("YC-" + company, [])
        if len(branch) != 1:
            reasons["TARGET_BRANCH_NOT_UNIQUE_ACTIVE"] += 1
            continue
        names = {raw[positions["Полное имя контакта"]].strip() for raw, _ in group}
        numbers = {lead_phone(raw, positions) for raw, _ in group}
        if len(names) != 1 or not name_tokens(next(iter(names))) or len(numbers) != 1 or None in numbers:
            reasons["CONTACT_NOT_STABLE_EXACT_NAME_AND_PHONE"] += 1
            continue
        full_name, number = next(iter(names)), next(iter(numbers))
        tokens = name_tokens(full_name)
        if len(tokens) not in (2, 3) or re.search(r"[0-9@]", full_name):
            reasons["NAME_SHAPE_NEEDS_REVIEW"] += 1
            continue
        if source_name_yc_ids[tokens] != {yc_id}:
            reasons["NAME_SHARED_WITH_OTHER_AMO_YCLIENTS_ID"] += 1
            continue
        if number in active_phones:
            reasons["LIVE_PHONE_COLLISION"] += 1
            continue
        if tokens in active_names:
            reasons["LIVE_NAME_ONLY_CANDIDATE"] += 1
            continue
        if len(channel) != 1:
            reasons["IMPORT_CHANNEL_NOT_UNIQUE_ACTIVE"] += 1
            continue
        if any(len(stages.get(audited["sourceStage"], [])) != 1
               for _, audited in group):
            reasons["SOURCE_STAGE_NOT_UNIQUE_ACTIVE"] += 1
            continue
        lead_templates = []
        for raw, audited in group:
            created = parse_date(raw[positions["Дата создания сделки"]].strip())
            updated = parse_date(raw[positions["Дата редактирования"]].strip())
            if not created or not updated or updated < created or not audited["sourcePipeline"].strip():
                break
            lead_templates.append({
                "externalId": audited["sourceLeadId"],
                "dataWithoutClientId": {
                    "branch_id": branch[0]["id"],
                    "stage_id": stages[audited["sourceStage"]][0]["id"],
                    "source_id": channel[0]["id"],
                    "origin": "import",
                    "source_system": "amocrm",
                    "source_tenant": summary["sourceTenant"],
                    "source_record_id": audited["sourceLeadId"],
                    "source_pipeline": audited["sourcePipeline"],
                    "source_stage": audited["sourceStage"],
                    "source_channel_raw": raw[positions[SOURCE_COLUMN]].strip(),
                    "source_company_yclients_id": company,
                    "source_created_at_local": created,
                    "source_updated_at_local": updated,
                    "source_file_sha256": summary["sourceFileSha256"],
                    "source_csv_record_ordinal": str(audited["csvRecordOrdinal"]),
                    "source_row_sha256": audited["rowContentSha256"],
                },
            })
        if len(lead_templates) != len(group):
            reasons["SOURCE_LOCAL_TIME_OR_PIPELINE_INVALID"] += 1
            continue
        request = {"networkId": network_id, "mode": "amocrm_import_client",
                   "sourceSystem": "amocrm", "sourceTenant": APPROVED_SOURCE_TENANT,
                   "sourceYclientsClientId": yc_id,
                   "sourceFileSha256": summary["sourceFileSha256"],
                   "fullName": full_name,
                   "contacts": [{"kind": "phone", "value": number, "primary": True}]}
        plans.append({
            "sourceYclientsClientId": yc_id,
            "sourceCompanyYclientsId": company,
            "sourceExternalId": "yc-client-id-from-amo:" + yc_id,
            "wf01OperationKey": wf01_operation_key(summary["sourceFileSha256"], yc_id),
            "wf01Request": request,
            "wf01RequestSha256": digest(request),
            "leadTemplates": lead_templates,
        })

    plan = {
        "format": PLAN_FORMAT,
        "mode": "offline_review_only",
        "networkId": network_id,
        "sourceSystem": "amocrm",
        "sourceTenant": summary["sourceTenant"],
        "sourceTenantKind": "project_approved_namespace_not_provider_account_id",
        "sourceFileSha256": summary["sourceFileSha256"],
        "auditSummarySha256": file_sha256(summary_path),
        "auditReviewSha256": file_sha256(review_path),
        "crmSnapshotSha256": file_sha256(snapshot_path),
        "crmSnapshotCapturedAt": snapshot["capturedAt"],
        "clientCount": len(plans),
        "leadCount": sum(len(item["leadTemplates"]) for item in plans),
        "clients": plans,
    }
    result = {
        "mode": "offline_review_only",
        "sourceRows": len(rows),
        "newCandidateYclientsIds": sum(
            all(audited["status"] == "new_client_candidate" for _, audited in group)
            for group in by_yc.values()),
        "clientPlanCount": plan["clientCount"],
        "leadTemplateCount": plan["leadCount"],
        "excludedYclientsIdReasons": dict(reasons),
        "activeExactLeadStages": len(stages),
        "activeAmoImportChannelCount": len(channel),
        "liveLeadsAtSnapshot": len(snapshot["leads"]),
        "requires": ["operator_review_of_private_plan",
                     "WF-01_same_actor_key_body_resume", "fresh_live_contact_and_name_check",
                     "WF-01_client_readback_before_WF-27_materialization",
                     "WF-27_preview_backup_confirmation"],
    }
    if output_dir:
        _private_output(output_dir)
        _write_private(output_dir / "plan.json",
                       json.dumps(plan, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n")
        _write_private(output_dir / "summary.json",
                       json.dumps(result, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--leads", required=True, type=Path)
    parser.add_argument("--lead-review", required=True, type=Path)
    parser.add_argument("--audit-summary", required=True, type=Path)
    parser.add_argument("--crm-snapshot", required=True, type=Path)
    parser.add_argument("--network-id", required=True)
    parser.add_argument("--output-dir", type=Path)
    args = parser.parse_args()
    result = prepare(args.leads, args.lead_review, args.audit_summary,
                     args.crm_snapshot, args.network_id, args.output_dir)
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
