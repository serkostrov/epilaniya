#!/usr/bin/env python3
"""Prepare exact, read-only amoCRM deal budget supplement for verified leads.

The source budget is an informational estimate, never a sale, payment or LTV.
This script does not mutate CRM or approve a later command application.
"""
from __future__ import annotations

import argparse
from decimal import Decimal, InvalidOperation
import json
from pathlib import Path
import re

from audit_amocrm_leads import digest, file_sha256, read_csv, _private_output, _write_private
from reconcile_amocrm_import_ledger import _source_rows, _packets
from snapshot_amocrm_import_ledger import FORMAT as SNAPSHOT_FORMAT

FORMAT = "epilaniya.amocrm-lead-budgets-plan.v1"
BUDGET = re.compile(r"^(?:0|[1-9][0-9]*)(?:[.,][0-9]{1,2})?$")


def budget_minor(raw: str) -> str:
    value = raw.strip()
    if not BUDGET.fullmatch(value):
        raise ValueError("SOURCE_BUDGET_INVALID")
    try:
        amount = Decimal(value.replace(",", ".")) * 100
    except InvalidOperation as error:
        raise ValueError("SOURCE_BUDGET_INVALID") from error
    if amount != amount.to_integral_value() or amount > 999999999999999:
        raise ValueError("SOURCE_BUDGET_INVALID")
    return str(int(amount))


def plan(source_csv: Path, verified_rows: Path, snapshot_path: Path,
         packet_manifest: Path,
         output_dir: Path) -> dict:
    header, source, source_sha = read_csv(source_csv)
    source_id = header.index("ID")
    budget_column = header.index("Бюджет ₽")
    by_id = {}
    for ordinal, raw in enumerate(source, 2):
        lead_id = raw[source_id].strip()
        if not lead_id or lead_id in by_id:
            raise ValueError("SOURCE_ID_MISSING_OR_DUPLICATE")
        by_id[lead_id] = (ordinal, raw)
    snapshot = json.loads(snapshot_path.read_text(encoding="utf-8"))
    if snapshot.get("format") != SNAPSHOT_FORMAT or snapshot.get("atomic") is not False:
        raise ValueError("READBACK_FORMAT_INVALID")
    source_by_id, positions, packet_source_sha = _source_rows(source_csv)
    manifest, packet_rows = _packets(packet_manifest, packet_source_sha,
                                     source_by_id, positions)
    if (packet_source_sha != source_sha or
            manifest.get("networkId") != snapshot.get("networkId") or
            manifest.get("sourceTenant") != snapshot.get("sourceTenant") or
            len(packet_rows) != 1019):
        raise ValueError("BUDGET_PACKET_COHORT_INVALID")
    live = {}
    for row in snapshot["leads"]:
        fields = row["fields"]
        if fields.get("source_file_sha256") != source_sha:
            continue
        lead_id = fields.get("source_record_id")
        if not lead_id or lead_id in live:
            raise ValueError("READBACK_SOURCE_ID_DUPLICATE")
        live[lead_id] = row
    verified = []
    seen = set()
    for line in verified_rows.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        entry = json.loads(line)
        lead_id = entry["sourceLeadId"]
        if lead_id in seen:
            raise ValueError("VERIFIED_SOURCE_ID_DUPLICATE")
        seen.add(lead_id)
        found = by_id.get(lead_id)
        record = live.get(lead_id)
        original = packet_rows.get(lead_id)
        if not found or not record or not original:
            raise ValueError("VERIFIED_SOURCE_OR_READBACK_MISSING")
        ordinal, raw = found
        fields = record["fields"]
        if (entry["csvRecordOrdinal"] != str(ordinal) or
                entry["sourceRowSha256"] != digest(raw) or
                entry["crmLeadId"] != record["id"] or
                entry["crmClientId"] != fields["client_id"] or
                fields["source_row_sha256"] != entry["sourceRowSha256"] or
                fields["source_csv_record_ordinal"] != str(ordinal) or
                original["source_row_sha256"] != entry["sourceRowSha256"] or
                original["source_csv_record_ordinal"] != str(ordinal) or
                original["client_id"] != entry["crmClientId"] or
                fields["branch_id"] != original["branch_id"]):
            raise ValueError("VERIFIED_BUDGET_ROW_MISMATCH")
        verified.append({
            "sourceLeadId": lead_id,
            "crmLeadId": record["id"],
            "crmClientId": fields["client_id"],
            "crmBranchId": original["branch_id"],
            "sourceCsvRecordOrdinal": str(ordinal),
            "sourceRowSha256": entry["sourceRowSha256"],
            "budgetMinor": budget_minor(raw[budget_column]),
        })
    if len(verified) != len(live):
        raise ValueError("VERIFIED_BUDGET_COHORT_INCOMPLETE")
    verified.sort(key=lambda row: int(row["sourceCsvRecordOrdinal"]))
    summary = {
        "format": FORMAT,
        "networkId": snapshot["networkId"],
        "sourceTenant": snapshot["sourceTenant"],
        "sourceFileSha256": source_sha,
        "verifiedRowsSha256": file_sha256(verified_rows),
        "readbackSha256": file_sha256(snapshot_path),
        "packetManifestSha256": file_sha256(packet_manifest),
        "plannedLeads": len(verified),
        "nonzeroBudgets": sum(item["budgetMinor"] != "0" for item in verified),
        "rowManifest": "rows.jsonl",
        "applied": False,
    }
    _private_output(output_dir)
    _write_private(output_dir / "rows.jsonl", "".join(
        json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n" for row in verified))
    _write_private(output_dir / "summary.json",
                   json.dumps(summary, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
    return {key: summary[key] for key in ("plannedLeads", "nonzeroBudgets", "applied")}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-csv", required=True, type=Path)
    parser.add_argument("--verified-rows", required=True, type=Path)
    parser.add_argument("--readback", required=True, type=Path)
    parser.add_argument("--packet-manifest", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    args = parser.parse_args()
    print(json.dumps(plan(args.source_csv, args.verified_rows, args.readback,
                          args.packet_manifest,
                          args.output_dir), sort_keys=True))


if __name__ == "__main__":
    main()
