#!/usr/bin/env python3
"""Verify row-level amoCRM lead readback and mark only a partial source import.

This reads private source/packet/readback files. It never writes CRM. Optional
--migration-index updates only the local migration-file index after verification;
0 verified rows cannot change a pending source into an imported source.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
from typing import Any

from audit_amocrm_leads import digest, file_sha256, parse_date, read_csv, _private_output, _write_private
from materialize_amocrm_lead_packets import PACKET_FORMAT
from prepare_amocrm_new_clients import APPROVED_SOURCE_TENANT
from snapshot_amocrm_import_ledger import FORMAT as SNAPSHOT_FORMAT


def _source_rows(source_path: Path) -> tuple[dict[str, tuple[int, list[str]]], dict[str, int], str]:
    header, rows, source_hash = read_csv(source_path)
    positions = {name: header.index(name) for name in header}
    by_id = {row[positions["ID"]].strip(): (ordinal, row)
             for ordinal, row in enumerate(rows, 2)}
    return by_id, positions, source_hash


def _check_source_row(lead_id: str, data: dict, source: dict, positions: dict, source_hash: str) -> None:
    found = source.get(lead_id)
    if not found:
        raise ValueError("IMPORTED_LEAD_NOT_IN_SOURCE_CSV")
    ordinal, raw = found
    expected = {
        "source_system": "amocrm",
        "source_tenant": APPROVED_SOURCE_TENANT,
        "source_record_id": lead_id,
        "source_pipeline": raw[positions["Воронка"]].strip(),
        "source_stage": raw[positions["Этап сделки"]].strip(),
        "source_channel_raw": raw[positions["Источник заявок"]].strip(),
        "source_company_yclients_id": raw[positions["ID компании YC1"]].strip(),
        "source_created_at_local": parse_date(raw[positions["Дата создания сделки"]].strip()),
        "source_updated_at_local": parse_date(raw[positions["Дата редактирования"]].strip()),
        "source_file_sha256": source_hash,
        "source_csv_record_ordinal": str(ordinal),
        "source_row_sha256": digest(raw),
    }
    for key, value in expected.items():
        actual = data.get(key)
        if key == "source_channel_raw" and not value and actual is None:
            actual = ""
        if value is None or actual != value:
            raise ValueError("IMPORTED_LEAD_SOURCE_ROW_MISMATCH")


def _packets(manifest_path: Path, source_hash: str, source: dict,
             positions: dict) -> tuple[dict, dict[str, dict]]:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if (manifest.get("format") != PACKET_FORMAT or
            manifest.get("sourceTenant") != APPROVED_SOURCE_TENANT or
            manifest.get("sourceSystem") != "amocrm" or
            manifest.get("sourceFileSha256") != source_hash):
        raise ValueError("PACKET_MANIFEST_CONTEXT_INVALID")
    planned: dict[str, dict] = {}
    for entry in manifest["packets"]:
        filename = entry["name"]
        if Path(filename).name != filename or not filename.endswith(".json"):
            raise ValueError("PACKET_FILENAME_INVALID")
        body = (manifest_path.parent / filename).read_bytes()
        if len(body) != entry["bytes"] or hashlib.sha256(body).hexdigest() != entry["sha256"]:
            raise ValueError("PACKET_CHECKSUM_MISMATCH")
        rows = json.loads(body)
        if not isinstance(rows, list) or len(rows) != entry["count"] or not rows:
            raise ValueError("PACKET_ROW_COUNT_MISMATCH")
        for row in rows:
            lead_id = str(row.get("externalId", ""))
            data = row.get("data")
            if row.get("module") != "leads" or not isinstance(data, dict) or lead_id in planned:
                raise ValueError("PACKET_DUPLICATE_OR_KIND_INVALID")
            _check_source_row(lead_id, data, source, positions, source_hash)
            planned[lead_id] = data
    if len(planned) != manifest.get("leadCount"):
        raise ValueError("PACKET_TOTAL_MISMATCH")
    return manifest, planned


def verify_packet_sources(source_path: Path, manifest_path: Path) -> dict[str, int]:
    """Mandatory pre-upload check: recompute every packet row against the CSV."""
    source, positions, source_hash = _source_rows(source_path)
    if "Источник заявок" not in positions:
        raise ValueError("SOURCE_CHANNEL_COLUMN_MISSING")
    _, planned = _packets(manifest_path, source_hash, source, positions)
    return {"sourceRows": len(source), "packetLeadRows": len(planned)}


def reconcile(source_path: Path, manifest_path: Path, snapshot_path: Path,
              output_dir: Path, migration_index: Path | None = None) -> dict[str, Any]:
    source, positions, source_hash = _source_rows(source_path)
    if "Источник заявок" not in positions:
        raise ValueError("SOURCE_CHANNEL_COLUMN_MISSING")
    manifest, planned = _packets(manifest_path, source_hash, source, positions)
    snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
    if (snapshot.get("format") != SNAPSHOT_FORMAT or snapshot.get("atomic") is not False or
            snapshot.get("networkId") != manifest["networkId"] or
            snapshot.get("sourceTenant") != APPROVED_SOURCE_TENANT):
        raise ValueError("LEDGER_READBACK_CONTEXT_INVALID")
    leads = {}
    for lead in snapshot["leads"]:
        fields = lead["fields"]
        if fields["source_file_sha256"] != source_hash:
            continue
        lead_id = fields["source_record_id"]
        if lead_id in leads or not lead_id:
            raise ValueError("LEDGER_DUPLICATE_SOURCE_LEAD")
        _check_source_row(lead_id, fields, source, positions, source_hash)
        leads[lead_id] = lead
    links: dict[tuple[str, str], dict] = {}
    for link in snapshot["externalIds"]:
        key = (link["entity_kind"], link["external_id"])
        if key in links:
            raise ValueError("LEDGER_DUPLICATE_EXTERNAL_ID")
        links[key] = link
    verified = []
    for lead_id, lead in leads.items():
        fields = lead["fields"]
        link = links.get(("leads", lead_id))
        if (not link or link["target_module"] != "leads" or
                link["target_record_id"] != lead["id"]):
            raise ValueError("LEDGER_LEAD_EXTERNAL_MAPPING_MISSING")
        expected = planned.get(lead_id)
        if expected:
            for key, value in expected.items():
                actual = fields.get(key)
                if key == "source_channel_raw" and value == "" and actual is None:
                    actual = ""
                if actual != value:
                    raise ValueError("LEDGER_PACKET_READBACK_MISMATCH")
            _, raw = source[lead_id]
            yc_id = raw[positions["ID клиента, Yclients"]].strip()
            client_link = links.get(("clients", "yc-client-id-from-amo:" + yc_id))
            if (not client_link or client_link["target_module"] != "clients" or
                    client_link["target_record_id"] != fields["client_id"]):
                raise ValueError("LEDGER_NEW_CLIENT_MAPPING_MISSING")
        verified.append({
            "sourceLeadId": lead_id,
            "sourceRowSha256": fields["source_row_sha256"],
            "csvRecordOrdinal": fields["source_csv_record_ordinal"],
            "crmLeadId": lead["id"],
            "crmClientId": fields["client_id"],
            "sourceStage": fields["source_stage"],
            "planned": expected is not None,
        })
    for lead_id, data in planned.items():
        link = links.get(("leads", lead_id))
        if link and lead_id not in leads:
            raise ValueError("LEDGER_LINK_TO_MISSING_OR_DIFFERENT_FILE_LEAD")
    verified.sort(key=lambda row: int(row["csvRecordOrdinal"]))
    imported_count = len(verified)
    source_count = len(source)
    status = ("pending" if imported_count == 0 else
              "imported" if imported_count == source_count else "partially-imported")
    report = {
        "format": "epilaniya.amocrm-source-file-ledger.v1",
        "sourceSystem": "amocrm",
        "sourceTenant": APPROVED_SOURCE_TENANT,
        "sourceTenantKind": "project_approved_namespace_not_provider_account_id",
        "sourceFileSha256": source_hash,
        "sourceRows": source_count,
        "plannedLeadCount": len(planned),
        "verifiedImportedLeadCount": imported_count,
        "verifiedPlannedLeadCount": sum(row["planned"] for row in verified),
        "pendingPlannedLeadCount": len(planned) - sum(row["planned"] for row in verified),
        "sourceRowsNotImported": source_count - imported_count,
        "status": status,
        "packetManifestSha256": file_sha256(manifest_path),
        "readbackSnapshotSha256": file_sha256(snapshot_path),
        "readbackCapturedAt": snapshot["capturedAt"],
        "readbackAtomic": False,
        "rowLevelManifest": "verified-rows.jsonl",
    }
    _private_output(output_dir)
    _write_private(output_dir / "verified-rows.jsonl", "".join(
        json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n" for row in verified))
    _write_private(output_dir / "ledger.json",
                   json.dumps(report, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
    if migration_index:
        if imported_count == 0:
            raise ValueError("NO_VERIFIED_ROWS_FOR_INDEX_UPDATE")
        index = json.loads(migration_index.read_text(encoding="utf-8"))
        entries = [entry for entry in index.get("files", [])
                   if entry.get("sha256") == source_hash]
        if (len(entries) != 1 or
                Path(entries[0]["source"]).resolve() != source_path.resolve() or
                entries[0]["bytes"] != source_path.stat().st_size):
            raise ValueError("MIGRATION_INDEX_SOURCE_MISMATCH")
        entries[0]["status"] = status
        entries[0]["verifiedImportedRows"] = imported_count
        entries[0]["totalSourceRows"] = source_count
        entries[0]["rowLevelManifest"] = str((output_dir / "verified-rows.jsonl").resolve())
        entries[0]["note"] = (
            f"Readback verified {imported_count}/{source_count} amo lead IDs; "
            "remaining rows pending/review. See private row-level manifest.")
        index["updatedAt"] = datetime.now(timezone.utc).isoformat()
        _write_private(migration_index, json.dumps(index, ensure_ascii=False,
                                                   sort_keys=True, indent=2) + "\n")
    return {key: report[key] for key in (
        "status", "sourceRows", "plannedLeadCount", "verifiedImportedLeadCount",
        "verifiedPlannedLeadCount", "pendingPlannedLeadCount", "sourceRowsNotImported")}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-csv", required=True, type=Path)
    parser.add_argument("--packet-manifest", required=True, type=Path)
    parser.add_argument("--ledger-snapshot", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--migration-index", type=Path,
                        help="After verified live apply only: update local .runtime/migration-files/index.json")
    args = parser.parse_args()
    print(json.dumps(reconcile(args.source_csv, args.packet_manifest, args.ledger_snapshot,
                               args.output_dir, args.migration_index),
                     ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
