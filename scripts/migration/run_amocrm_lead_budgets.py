#!/usr/bin/env python3
"""Resume-safe WF-35 supplement for the verified 1,019 amoCRM leads.

Default is read-only live dry-run. --apply writes only through WF-35. All
requests are persisted with exact key/body before dispatch; unknown outcomes
must be resumed with the same actor, key and body after receipt readback.
Run on the CRM host with the existing migration admin token and a verified
backup reference. Never use this runner for the 6,326 unresolved deals.
"""
from __future__ import annotations

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from audit_amocrm_leads import file_sha256, digest  # noqa: E402
from plan_amocrm_lead_budgets import FORMAT as PLAN_FORMAT  # noqa: E402
from reconcile_amocrm_import_ledger import _source_rows, _packets  # noqa: E402
from run_amocrm_live_import import (LiveAdapter, KEY_RE, _atomic_json,
                                    _private_dir, execute_command)  # noqa: E402
from verify_amocrm_budget_source import verify  # noqa: E402

STATE_FORMAT = "epilaniya.amocrm-lead-budget-ledger.v1"
SOURCE_TENANT = "epilaniya:amocrm:main"
SOURCE_SHA = "8214cf736277d4a857f380d76cac39e0ed447d0e1496b79a2b6f1ca16f5165f5"
NETWORK_ID = "515236727552475137"
HASH = re.compile(r"^[a-f0-9]{64}$")
ID = re.compile(r"^[1-9][0-9]*$")


def _read(path: Path) -> dict:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError("JSON_OBJECT_REQUIRED")
    return value


def check_packet_binding(rows: list[dict], original_packets: dict[str, dict]) -> None:
    """Reject any budget row not tied to its original, checksum-verified WF-27 packet."""
    for row in rows:
        original = original_packets.get(row["sourceLeadId"])
        if (not original or original["branch_id"] != row["crmBranchId"] or
                original["client_id"] != row["crmClientId"] or
                original["source_csv_record_ordinal"] != row["sourceCsvRecordOrdinal"] or
                original["source_row_sha256"] != row["sourceRowSha256"]):
            raise ValueError("BUDGET_PLAN_PACKET_BRANCH_MISMATCH")


def load_plan(plan_dir: Path, source: Path, packet_manifest: Path) -> tuple[dict, list[dict], str]:
    summary_path = plan_dir / "summary.json"
    rows_path = plan_dir / "rows.jsonl"
    summary = _read(summary_path)
    if (summary.get("format") != PLAN_FORMAT or summary.get("applied") is not False
            or summary.get("networkId") != NETWORK_ID
            or summary.get("sourceTenant") != SOURCE_TENANT
            or summary.get("sourceFileSha256") != SOURCE_SHA
            or summary.get("plannedLeads") != 1019
            or summary.get("nonzeroBudgets") != 984
            or summary.get("rowManifest") != "rows.jsonl"
            or summary.get("packetManifestSha256") != file_sha256(packet_manifest)
            or file_sha256(source) != SOURCE_SHA):
        raise ValueError("BUDGET_PLAN_CONTEXT_INVALID")
    source_by_id, positions, source_hash = _source_rows(source)
    manifest, original_packets = _packets(packet_manifest, source_hash,
                                          source_by_id, positions)
    if (manifest.get("networkId") != NETWORK_ID or
            manifest.get("sourceTenant") != SOURCE_TENANT or
            len(original_packets) != 1019):
        raise ValueError("BUDGET_PACKET_COHORT_INVALID")
    rows = [json.loads(line) for line in rows_path.read_text(encoding="utf-8").splitlines()
            if line.strip()]
    if (len(rows) != 1019 or sum(row["budgetMinor"] != "0" for row in rows) != 984
            or [int(row["sourceCsvRecordOrdinal"]) for row in rows] != sorted(
                int(row["sourceCsvRecordOrdinal"]) for row in rows)):
        raise ValueError("BUDGET_PLAN_ROWS_INVALID")
    ids = [row["sourceLeadId"] for row in rows]
    target_ids = [row["crmLeadId"] for row in rows]
    if (len(set(ids)) != len(rows) or len(set(target_ids)) != len(rows) or
            not all(ID.fullmatch(str(row.get("crmBranchId", ""))) for row in rows) or
            not HASH.fullmatch(str(summary.get("packetManifestSha256", "")))):
        raise ValueError("BUDGET_PLAN_DUPLICATE_ID")
    check_packet_binding(rows, original_packets)
    for start in range(0, len(rows), 100):
        updates = [update(row, 1) for row in rows[start:start + 100]]
        checked = verify(source, {"sourceFileSha256": SOURCE_SHA,
                                  "budgetUpdates": updates})
        if checked["verified"] != len(updates):
            raise ValueError("BUDGET_PLAN_SOURCE_MISMATCH")
    return summary, rows, file_sha256(rows_path)


def update(row: dict, revision: int) -> dict:
    return {"leadId": row["crmLeadId"],
            "branchId": row["crmBranchId"],
            "sourceRecordId": row["sourceLeadId"],
            "sourceCsvRecordOrdinal": row["sourceCsvRecordOrdinal"],
            "sourceRowSha256": row["sourceRowSha256"],
            "budgetMinor": row["budgetMinor"],
            "expectedRevision": revision}


def packet_rows(rows: list[dict]) -> list[list[dict]]:
    return [rows[start:start + 100] for start in range(0, len(rows), 100)]


def attachment_id(import_ledger: Path, actor_id: str, namespace_id: str) -> str:
    from scripts.config.common import query

    ledger = _read(import_ledger)
    packets = ledger.get("packets")
    if (ledger.get("networkId") != NETWORK_ID or
            ledger.get("sourceTenant") != SOURCE_TENANT or
            ledger.get("sourceFileSha256") != SOURCE_SHA or
            ledger.get("actorId") != actor_id or
            not isinstance(packets, dict) or len(packets) != 5 or
            not all(item.get("verified") is True for item in packets.values())):
        raise ValueError("AMO_IMPORT_LEDGER_NOT_VERIFIED")
    raw_ids = {str(item.get("sourceAttachmentId", "")) for item in packets.values()}
    if len(raw_ids) != 5 or not all(ID.fullmatch(value) for value in raw_ids):
        raise ValueError("AMO_SOURCE_ATTACHMENTS_INVALID")
    ids = sorted(raw_ids, key=int)
    for item_id in ids:
        data = json.loads(query(
            "SELECT row_to_json(x) FROM (SELECT id::text, rel_namespace::text, "
            "rel_owner::text, kind, url FROM compose_attachment WHERE id=" +
            item_id + " AND deleted_at IS NULL) x") or "null")
        if (not data or data["rel_namespace"] != namespace_id or
                data["rel_owner"] != actor_id or data["kind"] != "record"):
            continue
        root = (ROOT / ".runtime/storage/compose").resolve(strict=True)
        target = Path(data["url"]).resolve(strict=True)
        if target.is_relative_to(root) and target.is_file() and target.stat().st_size <= 32 * 1024 * 1024 and file_sha256(target) == SOURCE_SHA:
            return item_id
    raise ValueError("AMO_SOURCE_ATTACHMENT_NOT_ACCESSIBLE_TO_ACTOR")


def live_rows(network_id: str) -> dict[str, dict]:
    from scripts.migration.yclients.live_catalog import in_network, value

    leads = [row for row in in_network("leads", network_id)
             if value(row, "source_system") == "amocrm"
             and value(row, "source_tenant") == SOURCE_TENANT
             and value(row, "source_file_sha256") == SOURCE_SHA]
    links = [row for row in in_network("external_ids", network_id)
             if value(row, "source_system") == "amocrm"
             and value(row, "source_tenant") == SOURCE_TENANT
             and value(row, "entity_kind") == "leads"]
    mapped = {}
    for link in links:
        key = value(link, "external_id")
        if key in mapped:
            raise ValueError("BUDGET_EXTERNAL_MAPPING_DUPLICATE")
        mapped[key] = (value(link, "target_module"), value(link, "target_record_id"))
    result = {}
    for row in leads:
        key = value(row, "source_record_id")
        if key in result:
            raise ValueError("BUDGET_LEAD_SOURCE_DUPLICATE")
        result[key] = {"leadId": row["id"], "revision": row["revision"],
                       "clientId": value(row, "client_id"),
                       "branchId": value(row, "branch_id"),
                       "sourceCsvRecordOrdinal": value(row, "source_csv_record_ordinal"),
                       "sourceRowSha256": value(row, "source_row_sha256"),
                       "sourceFileSha256": value(row, "source_file_sha256"),
                       "origin": value(row, "origin"),
                       "budgetMinor": value(row, "source_planned_budget_minor")}
        if mapped.get(key) != ("leads", row["id"]):
            raise ValueError("BUDGET_EXTERNAL_MAPPING_MISMATCH")
    return result


def check_live(rows: list[dict], readback: dict[str, dict]) -> None:
    if len(readback) != len(rows):
        raise ValueError("BUDGET_LEAD_COHORT_CHANGED")
    for row in rows:
        found = readback.get(row["sourceLeadId"])
        if (not found or found["leadId"] != row["crmLeadId"] or
                found["clientId"] != row["crmClientId"] or
                found["sourceCsvRecordOrdinal"] != row["sourceCsvRecordOrdinal"] or
                found["sourceRowSha256"] != row["sourceRowSha256"] or
                found["sourceFileSha256"] != SOURCE_SHA or
                found["origin"] != "import" or
                not ID.fullmatch(str(found["revision"])) or
                found["branchId"] != row["crmBranchId"]):
            raise ValueError("BUDGET_LEAD_READBACK_MISMATCH")
        if found["budgetMinor"] not in (None, row["budgetMinor"]):
            raise ValueError("BUDGET_ALREADY_DIFFERS")


def check_native() -> str:
    from scripts.config.common import api, read_json

    registry = read_json(ROOT / "config/generated/registry.json")
    namespace_id = str(registry.get("namespaceID", ""))
    lead = registry.get("modules", {}).get("leads", {})
    workflow = registry.get("workflows", {}).get("WF-35", {})
    module_id = str(lead.get("moduleID", ""))
    workflow_id = str(workflow.get("workflowID", ""))
    trigger_id = str(workflow.get("triggerID", ""))
    if not all(ID.fullmatch(x) for x in (namespace_id, module_id, workflow_id, trigger_id)) or workflow.get("stepID") != "10":
        raise ValueError("WF35_NATIVE_NOT_PROVISIONED")
    field = next((item for item in lead.get("fields", [])
                  if item.get("name") == "source_planned_budget_minor"), None)
    if not field or not ID.fullmatch(str(field.get("fieldID", ""))):
        raise ValueError("WF35_FIELD_NOT_PROVISIONED")
    native = api(f"/compose/namespace/{namespace_id}/module/{module_id}")
    found = next((item for item in native.get("fields", [])
                  if item.get("name") == "source_planned_budget_minor"), None)
    if (native.get("handle") != "leads" or not found or
            str(found.get("fieldID")) != str(field["fieldID"]) or
            found.get("kind") != "Number"):
        raise ValueError("WF35_NATIVE_FIELD_MISMATCH")
    wf = api("/automation/workflows/" + workflow_id)
    trigger = api("/automation/triggers/" + trigger_id)
    if (wf.get("handle") != "epilaniya_wf_35" or not wf.get("enabled") or
            wf.get("issues") or trigger.get("workflowID") != workflow_id or
            trigger.get("resourceType") != "compose:page" or
            trigger.get("eventType") != "onManual"):
        raise ValueError("WF35_NATIVE_WORKFLOW_MISMATCH")
    return namespace_id


def backup(path: Path) -> None:
    from scripts.runtime.runtime import PG_BIN

    target = path.resolve(strict=True)
    if (ROOT / ".runtime/backups").resolve(strict=True) not in target.parents or not target.is_dir():
        raise ValueError("BUDGET_BACKUP_REFERENCE_INVALID")
    for name in ("database.dump", "runtime-private.tar.gz"):
        file = target / name
        if not file.is_file() or not file.stat().st_size or stat.S_IMODE(file.stat().st_mode) & 0o077:
            raise ValueError("BUDGET_BACKUP_REFERENCE_INVALID")
    subprocess.run([str(PG_BIN / "pg_restore"), "--list", str(target / "database.dump")],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def envelope(key: str, request: dict) -> dict:
    if len(key) > 200 or not KEY_RE.fullmatch(key):
        raise ValueError("BUDGET_COMMAND_KEY_INVALID")
    return {"code": "WF-35", "operationKey": key, "request": request,
            "requestHash": digest({"code": "WF-35", "request": request})}


def packet_key(rows: list[dict]) -> str:
    return digest(rows)


def prepare_preview(rows: list[dict], live: dict[str, dict], attachment: str) -> dict:
    return {"networkId": NETWORK_ID, "mode": "preview",
            "sourceTenant": SOURCE_TENANT, "sourceFileId": attachment,
            "sourceFileSha256": SOURCE_SHA,
            "budgetUpdates": [update(row, live[row["sourceLeadId"]]["revision"])
                              for row in rows]}


def expected_state(summary: Path, rows_sha: str, source: Path, actor: str,
                   attachment: str, backup_reference: str) -> dict:
    return {"format": STATE_FORMAT, "networkId": NETWORK_ID,
            "sourceTenant": SOURCE_TENANT, "sourceFileSha256": SOURCE_SHA,
            "planRowsSha256": rows_sha, "planSummarySha256": file_sha256(summary),
            "sourcePath": str(source.resolve()), "actorId": actor,
            "sourceAttachmentId": attachment, "backupReference": backup_reference,
            "packets": {}}


def validate_state(state: dict, expected: dict) -> None:
    for key in expected:
        if key != "packets" and state.get(key) != expected[key]:
            raise ValueError("BUDGET_DURABLE_CONTEXT_DRIFT")
    if not isinstance(state.get("packets"), dict):
        raise ValueError("BUDGET_DURABLE_PACKETS_INVALID")


def run(adapter, rows: list[dict], state: dict, state_path: Path) -> dict:
    confirmed_applied = 0
    for packet in packet_rows(rows):
        key = packet_key(packet)
        entry = state["packets"].get(key)
        live = live_rows(NETWORK_ID)
        check_live(rows, live)
        if entry and entry.get("verified"):
            if any(live[row["sourceLeadId"]]["budgetMinor"] != row["budgetMinor"]
                   for row in packet):
                raise ValueError("BUDGET_VERIFIED_READBACK_CHANGED")
            continue
        if entry is None:
            if any(live[row["sourceLeadId"]]["budgetMinor"] is not None
                   for row in packet):
                raise ValueError("BUDGET_UNJOURNALED_VALUE_FOUND")
            request = prepare_preview(packet, live, state["sourceAttachmentId"])
            key_base = f"amocrm:budget:{SOURCE_SHA}:{key}"
            entry = {"count": len(packet), "preview": {"envelope": envelope(key_base + ":preview", request), "attempts": 0}}
            state["packets"][key] = entry
            _atomic_json(state_path, state)
        if entry.get("count") != len(packet):
            raise ValueError("BUDGET_PACKET_CONTEXT_DRIFT")
        preview_envelope = entry["preview"]["envelope"]
        if (preview_envelope["code"] != "WF-35" or
                preview_envelope["request"]["sourceFileId"] != state["sourceAttachmentId"] or
                [item["leadId"] for item in preview_envelope["request"]["budgetUpdates"]] !=
                [row["crmLeadId"] for row in packet]):
            raise ValueError("BUDGET_SAVED_PREVIEW_DRIFT")
        preview = execute_command(adapter, state, state_path, entry["preview"], preview_envelope)
        if preview.get("verified") != len(packet) or not HASH.fullmatch(preview.get("previewHash", "")):
            raise ValueError("BUDGET_PREVIEW_RESULT_INVALID")
        if "apply" not in entry:
            apply_request = {**preview_envelope["request"], "mode": "apply",
                             "previewHash": preview["previewHash"], "confirm": True,
                             "backupReference": state["backupReference"]}
            entry["apply"] = {"envelope": envelope(preview_envelope["operationKey"].removesuffix(":preview") + ":apply", apply_request), "attempts": 0}
            _atomic_json(state_path, state)
        apply_envelope = entry["apply"]["envelope"]
        if (apply_envelope["request"].get("previewHash") != preview["previewHash"] or
                apply_envelope["request"].get("budgetUpdates") != preview_envelope["request"]["budgetUpdates"]):
            raise ValueError("BUDGET_SAVED_APPLY_DRIFT")
        result = execute_command(adapter, state, state_path, entry["apply"], apply_envelope)
        if result.get("verified") != len(packet) or result.get("previewHash") != preview["previewHash"]:
            raise ValueError("BUDGET_APPLY_RESULT_INVALID")
        fresh = live_rows(NETWORK_ID)
        check_live(rows, fresh)
        for row in packet:
            if fresh[row["sourceLeadId"]]["budgetMinor"] != row["budgetMinor"]:
                raise ValueError("BUDGET_APPLY_READBACK_MISMATCH")
        entry["verified"] = True
        _atomic_json(state_path, state)
        confirmed_applied += result.get("applied", 0)
    return {"packetsVerified": sum(bool(item.get("verified")) for item in state["packets"].values()),
            "confirmedAppliedInNewlyVerifiedPackets": confirmed_applied}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-csv", required=True, type=Path)
    parser.add_argument("--budget-plan-dir", required=True, type=Path)
    parser.add_argument("--packet-manifest", required=True, type=Path)
    parser.add_argument("--import-ledger", required=True, type=Path)
    parser.add_argument("--state-dir", required=True, type=Path)
    parser.add_argument("--backup-reference", type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    summary, rows, rows_sha = load_plan(args.budget_plan_dir, args.source_csv,
                                        args.packet_manifest)
    adapter = LiveAdapter()
    actor = adapter.actor_id()
    namespace_id = check_native()
    attachment = attachment_id(args.import_ledger, actor, namespace_id)
    live = live_rows(NETWORK_ID)
    check_live(rows, live)
    if not args.apply:
        print(json.dumps({"mode": "dry_run", "networkId": NETWORK_ID,
                          "leadsVerified": len(rows), "nonzeroBudgets": 984,
                          "zeroBudgets": 35, "packets": len(packet_rows(rows)),
                          "alreadyPopulated": sum(live[row["sourceLeadId"]]["budgetMinor"] is not None for row in rows),
                          "sourceAttachmentId": attachment}, sort_keys=True))
        return
    if not args.backup_reference:
        raise ValueError("BUDGET_BACKUP_REFERENCE_REQUIRED")
    backup(args.backup_reference)
    _private_dir(args.state_dir)
    state_path = args.state_dir / "ledger.json"
    lock_fd = os.open(args.state_dir / ".lock", os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        expected = expected_state(args.budget_plan_dir / "summary.json", rows_sha,
                                  args.source_csv, actor, attachment,
                                  str(args.backup_reference.resolve()))
        state = _read(state_path) if state_path.exists() else expected
        validate_state(state, expected)
        if not state_path.exists():
            if any(live[row["sourceLeadId"]]["budgetMinor"] is not None for row in rows):
                raise ValueError("BUDGET_UNJOURNALED_VALUE_FOUND")
            _atomic_json(state_path, state)
        result = run(adapter, rows, state, state_path)
        final = live_rows(NETWORK_ID)
        check_live(rows, final)
        if any(final[row["sourceLeadId"]]["budgetMinor"] != row["budgetMinor"] for row in rows):
            raise ValueError("BUDGET_FINAL_READBACK_INCOMPLETE")
    finally:
        os.close(lock_fd)
    print(json.dumps({**result, "mode": "apply", "leadsVerified": len(rows),
                      "nonzeroBudgets": 984, "zeroBudgets": 35}, sort_keys=True))


if __name__ == "__main__":
    main()
