"""A partial amo import may only be labelled with verified source-row readback."""
from __future__ import annotations

import csv
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/migration"))
from audit_amocrm_leads import REQUIRED_COLUMNS, digest, file_sha256, read_csv
from materialize_amocrm_lead_packets import PACKET_FORMAT
from prepare_amocrm_new_clients import APPROVED_SOURCE_TENANT
from reconcile_amocrm_import_ledger import reconcile, verify_packet_sources
from snapshot_amocrm_import_ledger import FORMAT as SNAPSHOT_FORMAT


def write_json(path: Path, value: object) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, sort_keys=True) + "\n", encoding="utf-8")


class AmoLedgerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / "source.csv"
        header = list(REQUIRED_COLUMNS) + ["Источник заявок"]
        with self.source.open("w", encoding="utf-8-sig", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=header)
            writer.writeheader()
            for lead_id in ("10", "20"):
                writer.writerow({
                    "ID": lead_id, "Воронка": "База клиентов",
                    "Этап сделки": "Взят в работу",
                    "Полное имя контакта": "Example Alice",
                    "ID клиента, Yclients": "100", "ID компании YC1": "710247",
                    "Дата создания сделки": "25.09.2026 10:00:00",
                    "Дата редактирования": "25.09.2026 11:00:00",
                    "Источник заявок": "",
                })
        header, rows, source_hash = read_csv(self.source)
        self.row_hash = digest(rows[0])
        self.data = {
            "client_id": "900", "branch_id": "12", "stage_id": "13", "source_id": "14",
            "origin": "import", "source_system": "amocrm",
            "source_tenant": APPROVED_SOURCE_TENANT, "source_record_id": "10",
            "source_pipeline": "База клиентов", "source_stage": "Взят в работу",
            "source_channel_raw": "", "source_company_yclients_id": "710247",
            "source_created_at_local": "2026-09-25T10:00:00",
            "source_updated_at_local": "2026-09-25T11:00:00",
            "source_file_sha256": source_hash, "source_csv_record_ordinal": "2",
            "source_row_sha256": self.row_hash,
        }
        self.packet_dir = self.root / "packets"
        self.packet_dir.mkdir()
        body = json.dumps([{"module": "leads", "externalId": "10",
                            "data": self.data}], ensure_ascii=False).encode() + b"\n"
        (self.packet_dir / "amocrm-leads-001.json").write_bytes(body)
        self.manifest = self.packet_dir / "manifest.json"
        write_json(self.manifest, {
            "format": PACKET_FORMAT, "networkId": "100", "sourceSystem": "amocrm",
            "sourceTenant": APPROVED_SOURCE_TENANT, "sourceFileSha256": source_hash,
            "leadCount": 1, "packets": [{"name": "amocrm-leads-001.json",
                                        "count": 1, "bytes": len(body),
                                        "sha256": hashlib.sha256(body).hexdigest()}],
        })
        self.snapshot = self.root / "readback.json"
        self.readback = {
            "format": SNAPSHOT_FORMAT, "atomic": False, "networkId": "100",
            "sourceTenant": APPROVED_SOURCE_TENANT,
            "capturedAt": "2026-09-26T02:00:00+00:00",
            "leads": [{"id": "901", "fields": {**self.data, "network_id": "100",
                                             "source_channel_raw": None}}],
            "externalIds": [
                {"entity_kind": "leads", "external_id": "10",
                 "target_module": "leads", "target_record_id": "901"},
                {"entity_kind": "clients", "external_id": "yc-client-id-from-amo:100",
                 "target_module": "clients", "target_record_id": "900"},
            ],
        }
        write_json(self.snapshot, self.readback)
        self.index = self.root / "index.json"
        write_json(self.index, {"version": 1, "files": [{
            "source": str(self.source.resolve()), "sha256": source_hash,
            "bytes": self.source.stat().st_size, "status": "pending"}]})
        self.output = self.root / "ledger"

    def test_partial_status_requires_row_mapping_and_preserves_other_rows_pending(self) -> None:
        self.assertEqual(verify_packet_sources(self.source, self.manifest),
                         {"sourceRows": 2, "packetLeadRows": 1})
        result = reconcile(self.source, self.manifest, self.snapshot, self.output, self.index)
        self.assertEqual(result["status"], "partially-imported")
        self.assertEqual(result["verifiedImportedLeadCount"], 1)
        self.assertEqual(result["sourceRowsNotImported"], 1)
        self.assertEqual(json.loads(self.index.read_text())["files"][0]["status"],
                         "partially-imported")
        verified = [json.loads(line) for line in
                    (self.output / "verified-rows.jsonl").read_text().splitlines()]
        self.assertEqual(len(verified), 1)
        self.assertEqual(verified[0]["sourceRowSha256"], self.row_hash)

    def test_mismatch_or_zero_readback_cannot_label_source_imported(self) -> None:
        self.readback["leads"][0]["fields"]["source_stage"] = "Неверный этап"
        write_json(self.snapshot, self.readback)
        with self.assertRaisesRegex(ValueError, "IMPORTED_LEAD_SOURCE_ROW_MISMATCH"):
            reconcile(self.source, self.manifest, self.snapshot, self.output, self.index)
        self.assertEqual(json.loads(self.index.read_text())["files"][0]["status"], "pending")
        self.readback["leads"] = []
        self.readback["externalIds"] = []
        write_json(self.snapshot, self.readback)
        with self.assertRaisesRegex(ValueError, "NO_VERIFIED_ROWS_FOR_INDEX_UPDATE"):
            reconcile(self.source, self.manifest, self.snapshot, self.output, self.index)
        self.assertEqual(json.loads(self.index.read_text())["files"][0]["status"], "pending")


if __name__ == "__main__":
    unittest.main()
