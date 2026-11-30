"""Verify conservative new-client selection and receipt-gated lead packets."""
from __future__ import annotations

import csv
import json
from pathlib import Path
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/migration"))
from audit_amocrm_leads import REQUIRED_COLUMNS, digest, file_sha256, read_csv
from materialize_amocrm_lead_packets import APPROVAL_FORMAT, materialize
from prepare_amocrm_new_clients import APPROVED_SOURCE_TENANT, prepare, wf01_operation_key
from snapshot_amo_reconciliation import FORMAT as SNAPSHOT_FORMAT


def write_json(path: Path, value: object) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, sort_keys=True) + "\n", encoding="utf-8")


class NewAmoClientPlanTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / "source.csv"
        self.review = self.root / "review.jsonl"
        self.summary = self.root / "summary.json"
        self.snapshot = self.root / "crm.json"
        self.plan_dir = self.root / "plan"
        self.header = list(REQUIRED_COLUMNS) + ["Источник заявок"]
        self.records = [
            self.lead("10", "100", "Example Alice", "79000000001"),
            self.lead("20", "200", "Fresh Bea", "79000000002"),
        ]
        self.write_source_and_review()
        self.crm = {
            "format": SNAPSHOT_FORMAT, "networkId": "100", "atomic": False,
            "containsPrivateContacts": True, "capturedAt": "2026-09-26T00:00:00+00:00",
            "clients": [{"id": "800", "active": True, "mergedIntoId": None, "fullName": "Fresh Bea"}],
            "clientContacts": [], "clientExternalIds": [], "leadExternalIds": [],
            "leads": [], "clientCommandReceipts": [],
            "lifecycleStates": [{"id": "13", "entityKind": "lead", "name": "Взят в работу",
                                 "active": True}],
            "channels": [{"id": "14", "code": "amocrm_import", "active": True}],
            "branches": [{"id": "12", "code": "YC-710247", "active": True}],
        }
        self.write_snapshot_and_summary()

    def lead(self, lead_id: str, yc_id: str, name: str, number: str) -> dict[str, str]:
        return {"ID": lead_id, "Воронка": "База клиентов", "Этап сделки": "Взят в работу",
                "Полное имя контакта": name, "Мобильный телефон": number,
                "ID клиента, Yclients": yc_id, "ID компании YC1": "710247",
                "Дата создания сделки": "25.09.2026 10:00:00",
                "Дата редактирования": "25.09.2026 11:00:00",
                "Источник заявок": "ручной"}

    def write_source_and_review(self) -> None:
        with self.source.open("w", encoding="utf-8-sig", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=self.header)
            writer.writeheader()
            writer.writerows(self.records)
        header, rows, source_hash = read_csv(self.source)
        position = {name: header.index(name) for name in header}
        with self.review.open("w", encoding="utf-8") as stream:
            for ordinal, raw in enumerate(rows, 2):
                audited = {
                    "sourceSystem": "amocrm", "sourceTenant": APPROVED_SOURCE_TENANT,
                    "sourceFileSha256": source_hash, "csvRecordOrdinal": ordinal,
                    "rowContentSha256": digest(raw), "sourceLeadId": raw[position["ID"]],
                    "sourcePipeline": raw[position["Воронка"]],
                    "sourceStage": raw[position["Этап сделки"]],
                    "sourceYclientsClientId": raw[position["ID клиента, Yclients"]],
                    "sourceYclientsCompanyId": raw[position["ID компании YC1"]],
                    "uiBranchYclientsId": "710247", "status": "new_client_candidate",
                    "crmReconciliationCode": "NO_LIVE_PHONE_COLLISION_CLIENT_ABSENCE_UNPROVEN",
                }
                stream.write(json.dumps(audited, ensure_ascii=False) + "\n")

    def write_snapshot_and_summary(self) -> None:
        write_json(self.snapshot, self.crm)
        write_json(self.summary, {
            "mode": "offline_audit_only", "sourceTenant": APPROVED_SOURCE_TENANT,
            "sourceFileSha256": file_sha256(self.source), "leadRows": len(self.records),
            "evidenceFileSha256": {"crmReconciliationSnapshot": file_sha256(self.snapshot)},
            "crmReconciliation": {"networkId": "100"},
        })

    def build_plan(self) -> dict:
        return prepare(self.source, self.review, self.summary, self.snapshot,
                       "100", self.plan_dir)

    def test_plan_excludes_live_name_candidate_and_has_no_synthetic_touchpoint(self) -> None:
        result = self.build_plan()
        self.assertEqual(result["clientPlanCount"], 1)
        self.assertEqual(result["leadTemplateCount"], 1)
        self.assertEqual(result["excludedYclientsIdReasons"]["LIVE_NAME_ONLY_CANDIDATE"], 1)
        self.assertEqual(stat.S_IMODE(self.plan_dir.stat().st_mode), 0o700)
        plan_file = self.plan_dir / "plan.json"
        self.assertEqual(stat.S_IMODE(plan_file.stat().st_mode), 0o600)
        plan = json.loads(plan_file.read_text())
        item = plan["clients"][0]
        request = item["wf01Request"]
        self.assertEqual(request["mode"], "amocrm_import_client")
        self.assertEqual(request["sourceTenant"], APPROVED_SOURCE_TENANT)
        self.assertNotIn("sourceId", request)
        self.assertEqual(item["sourceExternalId"], "yc-client-id-from-amo:100")
        self.assertEqual(item["wf01OperationKey"],
                         wf01_operation_key(file_sha256(self.source), "100"))
        self.assertNotEqual(item["wf01OperationKey"],
                            wf01_operation_key("b" * 64, "100"))
        template = item["leadTemplates"][0]
        self.assertNotIn("client_id", template["dataWithoutClientId"])
        self.assertEqual(template["dataWithoutClientId"]["source_stage"], "Взят в работу")
        self.assertEqual(template["dataWithoutClientId"]["source_created_at_local"],
                         "2026-09-25T10:00:00")
        first = plan_file.read_bytes()
        self.build_plan()
        self.assertEqual(plan_file.read_bytes(), first)

    def test_stale_row_or_snapshot_refuses_plan(self) -> None:
        audited = [json.loads(line) for line in self.review.read_text().splitlines()]
        audited[0]["rowContentSha256"] = "f" * 64
        self.review.write_text("".join(json.dumps(row) + "\n" for row in audited))
        with self.assertRaisesRegex(ValueError, "REVIEW_ROW_PROVENANCE_MISMATCH"):
            self.build_plan()
        self.write_source_and_review()
        self.crm["clients"][0]["fullName"] = "Changed Name"
        write_json(self.snapshot, self.crm)
        with self.assertRaisesRegex(ValueError, "AUDIT_CONTEXT_STALE"):
            self.build_plan()

    def test_materializer_requires_approved_plan_wf01_receipt_mapping_and_readback(self) -> None:
        self.build_plan()
        plan_file = self.plan_dir / "plan.json"
        item = json.loads(plan_file.read_text())["clients"][0]
        approval = self.root / "approval.json"
        write_json(approval, {
            "format": APPROVAL_FORMAT, "planSha256": file_sha256(plan_file),
            "networkId": "100", "sourceTenant": APPROVED_SOURCE_TENANT,
            "sourceFileSha256": file_sha256(self.source),
            "approvedBy": "operator-review", "approvedAtUtc": "2026-09-26T01:00:00Z",
            "confirmNewClientIdentityReview": True,
            "approvedSourceYclientsClientIds": ["100"],
        })
        readback = self.root / "readback.json"
        current = json.loads(json.dumps(self.crm))
        current["capturedAt"] = "2026-09-26T02:00:00+00:00"
        current["clients"].append({"id": "900", "active": True, "mergedIntoId": None,
                                   "fullName": "Example Alice"})
        current["clientContacts"].append({"clientId": "900", "kind": "phone",
                                          "normalizedValue": "+79000000001", "active": True})
        current["clientExternalIds"].append({
            "sourceSystem": "amocrm", "sourceTenant": APPROVED_SOURCE_TENANT,
            "entityKind": "clients", "externalId": item["sourceExternalId"],
            "targetModule": "clients", "targetRecordId": "900",
        })
        current["clientCommandReceipts"].append({
            "operationKey": item["wf01OperationKey"], "actorId": "1", "command": "WF-01",
            "requestHash": digest({"code": "WF-01", "request": item["wf01Request"]}),
            "status": 200, "ok": "true", "clientId": "900",
        })
        write_json(readback, current)
        packets_dir = self.root / "packets"
        with self.assertRaisesRegex(ValueError, "NO_CONFIRMED_WF01_CLIENTS"):
            empty = self.root / "empty.json"
            current["clientCommandReceipts"] = []
            write_json(empty, current)
            materialize(plan_file, approval, empty, self.source, packets_dir)
        current["clientCommandReceipts"] = [json.loads(readback.read_text())["clientCommandReceipts"][0]]
        write_json(readback, current)
        result = materialize(plan_file, approval, readback, self.source, packets_dir)
        self.assertEqual(result["clientCount"], 1)
        self.assertEqual(result["leadCount"], 1)
        packet = json.loads((packets_dir / "amocrm-leads-001.json").read_text())
        self.assertEqual(packet[0]["module"], "leads")
        self.assertEqual(packet[0]["externalId"], "10")
        self.assertEqual(packet[0]["data"]["client_id"], "900")
        self.assertNotIn("full_name", packet[0]["data"])
        self.assertEqual(stat.S_IMODE((packets_dir / "manifest.json").stat().st_mode), 0o600)
        current["clientExternalIds"] = []
        write_json(readback, current)
        with self.assertRaisesRegex(ValueError, "WF01_CLIENT_READBACK_MISMATCH"):
            materialize(plan_file, approval, readback, self.source, packets_dir)


if __name__ == "__main__":
    unittest.main()
