"""Guard the offline amo audit against accidental identity promotion or PII output."""
from __future__ import annotations

import csv
import hashlib
import json
from pathlib import Path
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/migration"))
from audit_amocrm_leads import REQUIRED_COLUMNS, audit, read_csv
from snapshot_amo_reconciliation import FORMAT as CRM_SNAPSHOT_FORMAT


def write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")


class AmoLeadAuditTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.leads = self.root / "leads.csv"
        self.ui = self.root / "ui"
        self.stage = self.root / "stage.jsonl"
        self.packets = self.root / "packets"
        self.contacts = self.root / "contacts.jsonl"
        self.output = self.root / "private-output"
        self.crm = self.root / "crm-snapshot.json"
        self.header = list(REQUIRED_COLUMNS)
        self.records = [self.lead("10", "100", "710247", "Example Alice", "+7 900 000-00-01"),
                        self.lead("20", "200", "641454", "Fresh Bea", "+7 900 000-00-02")]
        self.write_leads()
        self.write_ui(False)
        self.write_stage_and_manifest()

    def lead(self, lead_id: str, yc_id: str, company: str, name: str, number: str) -> dict[str, str]:
        return {"ID": lead_id, "Воронка": "База клиентов", "Этап сделки": "Взят в работу",
                "Полное имя контакта": name, "Рабочий телефон": number,
                "ID клиента, Yclients": yc_id, "ID компании YC1": company,
                "Дата создания сделки": "25.09.2026 10:00:00",
                "Дата редактирования": "25.09.2026 11:00:00",
                "Дата закрытия": "не закрыта", "Бюджет ₽": "1000"}

    def write_leads(self) -> None:
        with self.leads.open("w", encoding="utf-8-sig", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=self.header)
            writer.writeheader()
            writer.writerows(self.records)

    def write_ui(self, shared_phone: bool) -> None:
        write_json(self.ui / "clients-710247-ui-test.json", {
            "branch_yclients_id": "710247", "count": 1,
            "records": [{"source_id": "100", "name": "Example Alice",
                         "row_text": "Example Alice\t+7 900 000-00-01\t100 ₽"}]})
        records = [{"source_id": "200", "name": "Fresh Bea",
                    "row_text": "Fresh Bea\t+7 900 000-00-02\t100 ₽"}]
        if shared_phone:
            records.append({"source_id": "300", "name": "Other Person",
                            "row_text": "Other Person\t+7 900 000-00-02\t100 ₽"})
        write_json(self.ui / "clients-641454-ui-test.json", {
            "branch_yclients_id": "641454", "count": len(records), "records": records})

    def write_stage_and_manifest(self) -> None:
        file_hash = "a" * 64
        self.stage.write_text(json.dumps({
            "sourceKind": "yclients_client_report", "sourceBranchYclientsId": "710247",
            "sourceFileSha256": file_hash, "sourceKey": "xls-row-1",
            "fields": {"last_name": "Example", "first_name": "Alice", "phone": "+7 900 000-00-01"},
        }) + "\n", encoding="utf-8")
        self.packets.mkdir()
        payload = json.dumps([{"module": "clients", "externalId": "xls-row-1",
                               "data": {"full_name": "Example Alice", "active": True}}]).encode() + b"\n"
        (self.packets / "clients-001.json").write_bytes(payload)
        write_json(self.packets / "manifest.json", {
            "format": "epilaniya.legacy-wf27-packets.v1", "kind": "clients",
            "sourceSystem": "yclients", "sourceTenant": "710247",
            "targetBranchId": "123", "sourceFileSha256": file_hash,
            "rowCount": 1, "packets": [{"name": "clients-001.json", "count": 1,
                                     "bytes": len(payload), "sha256": hashlib.sha256(payload).hexdigest()}]})
        self.contacts.write_text(json.dumps({
            "clientSourceKey": "xls-row-1",
            "contacts": [{"kind": "phone", "value": "+79000000001"}]}) + "\n", encoding="utf-8")

    def run_audit(self, output: bool = False) -> dict:
        return audit(self.leads, self.ui, self.stage, self.packets, self.contacts,
                     "test-tenant", self.output if output else None)

    def test_candidates_are_only_offline_and_review_has_no_contact_pii(self) -> None:
        summary = self.run_audit(output=True)
        self.assertEqual(summary["statusRows"], {
            "existing_strong_candidate": 1, "new_client_candidate": 1})
        self.assertEqual(summary["allRowsByYclientsIdCohort"], {
            "all_rows_existing_client_candidate": 1,
            "all_rows_existing_strong_candidate": 1,
            "all_rows_new_client_candidate": 1})
        self.assertEqual(summary["mode"], "offline_audit_only")
        self.assertEqual(stat.S_IMODE(self.output.stat().st_mode), 0o700)
        review_path = self.output / "lead-review.jsonl"
        self.assertEqual(stat.S_IMODE(review_path.stat().st_mode), 0o600)
        review = review_path.read_text(encoding="utf-8")
        self.assertNotIn("Example Alice", review)
        self.assertNotIn("+7 900", review)
        self.run_audit(output=True)
        self.assertEqual(review, review_path.read_text(encoding="utf-8"))

    def test_shared_ui_phone_forces_review(self) -> None:
        self.write_ui(True)
        summary = self.run_audit()
        self.assertEqual(summary["statusRows"], {
            "existing_strong_candidate": 1, "review": 1})
        self.assertEqual(summary["reviewReasons"]["YCLIENTS_UI_PHONE_MISSING_OR_SHARED"], 1)

    def test_historical_placeholder_phone_does_not_block_audit_or_match(self) -> None:
        with self.contacts.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps({
                "clientSourceKey": "xls-row-1",
                "contacts": [{"kind": "phone", "value": "+70000000000"}],
            }) + "\n")
        summary = self.run_audit()
        self.assertEqual(summary["statusRows"], {
            "existing_strong_candidate": 1, "new_client_candidate": 1})

    def test_other_malformed_historical_phone_still_blocks_audit(self) -> None:
        with self.contacts.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps({
                "clientSourceKey": "xls-row-1",
                "contacts": [{"kind": "phone", "value": "unknown"}],
            }) + "\n")
        with self.assertRaisesRegex(ValueError, "IMPORTED_CONTACT_PHONE_INVALID"):
            self.run_audit()

    def test_conflicting_rows_for_one_yclients_id_are_not_promoted(self) -> None:
        self.records.append(self.lead("30", "200", "641454", "Different Person", "+7 900 000-00-02"))
        self.write_leads()
        summary = self.run_audit()
        self.assertEqual(summary["reviewReasons"]["YCLIENTS_ID_CONFLICTING_AMO_ROWS"], 2)
        self.assertEqual(summary["statusRows"].get("new_client_candidate", 0), 0)

    def test_misaligned_csv_is_rejected_before_any_review(self) -> None:
        with self.leads.open("a", encoding="utf-8", newline="") as stream:
            csv.writer(stream).writerow(["1", "only two cells"])
        with self.assertRaisesRegex(ValueError, "COLUMN_COUNT"):
            read_csv(self.leads)

    def test_read_only_crm_snapshot_reconciles_mapping_but_not_client_absence(self) -> None:
        write_json(self.crm, {
            "format": CRM_SNAPSHOT_FORMAT, "networkId": "123", "atomic": False,
            "capturedAt": "2026-09-26T00:00:00+00:00",
            "clients": [{"id": "900", "active": True, "mergedIntoId": None}],
            "clientContacts": [{"id": "901", "clientId": "900", "kind": "phone",
                                "normalizedValue": "+79000000001", "active": True}],
            "clientExternalIds": [{"sourceSystem": "yclients", "sourceTenant": "710247",
                                   "entityKind": "clients", "externalId": "xls-row-1",
                                   "targetModule": "clients", "targetRecordId": "900"}],
            "branches": [{"code": "YC-710247", "active": True},
                         {"code": "YC-641454", "active": True}],
            "leads": [], "amoTouchpoints": [], "lifecycleStates": [],
            "leadTransitions": [], "channels": [],
        })
        summary = audit(self.leads, self.ui, self.stage, self.packets, self.contacts,
                        "test-tenant", crm_snapshot_path=self.crm, network_id="123")
        self.assertEqual(summary["crmReconciliation"]["rowEvidenceCodes"], {
            "CANDIDATE_HAS_LIVE_SOURCE_MAPPING_AND_CONTACT": 1,
            "NO_LIVE_PHONE_COLLISION_CLIENT_ABSENCE_UNPROVEN": 1})
        self.assertFalse(summary["crmReconciliation"]["wf02PreconditionsConfigured"])
        with self.assertRaisesRegex(ValueError, "CRM_SNAPSHOT_CONTEXT_INVALID"):
            audit(self.leads, self.ui, self.stage, self.packets, self.contacts,
                  "test-tenant", crm_snapshot_path=self.crm, network_id="999")


if __name__ == "__main__":
    unittest.main()
