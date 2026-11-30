import csv
import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "runtime"))
from migration_preflight import analyze_sources, preflight, rows_from_file  # noqa: E402


class MigrationPreflightTest(unittest.TestCase):
    def test_truncated_csv_row_is_rejected_before_import_packet(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "clients.csv"
            source.write_text("ID,Name,Amount\n1,Synthetic,100.00\n2,Synthetic\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Column count mismatch.*:3"):
                rows_from_file(source, {})

    def test_payment_allocation_requires_both_source_links(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "allocations.csv"
            with source.open("w", encoding="utf-8", newline="") as stream:
                writer = csv.writer(stream)
                writer.writerow(["ID", "Branch", "Date", "Amount", "Payment ID", "Debt ID"])
                writer.writerow(["a1", "A", "2026-09-01", "25.00", "p1", "r1"])
                writer.writerow(["a2", "A", "2026-09-02", "10.00", "p2", ""])
            manifest = {
                "networkId": "42", "sourceSystem": "test", "sourceTenant": "synthetic", "mappingVersion": "test-v1",
                "knownReferences": {"branches": ["10"]}, "expectedBranchIds": ["10"],
                "requiredFinancialKinds": ["payment_allocation"],
                "sources": [{"file": str(source), "module": "payment_allocations", "externalIdColumn": "ID",
                             "branchColumn": "Branch", "branchMap": {"A": "10"},
                             "financial": {"kind": "payment_allocation", "dateColumn": "Date", "amountColumn": "Amount",
                                           "amountUnit": "rub", "currency": "RUB", "paymentExternalIdColumn": "Payment ID",
                                           "receivableExternalIdColumn": "Debt ID"}}],
            }
            directory, summary = preflight(manifest)
            try:
                self.assertEqual(summary["financialSourceFacts"], 2)
                self.assertEqual(summary["candidateRecords"], 0)
                self.assertEqual(summary["issueCounts"]["PAYMENT_ALLOCATION_RECEIVABLE_MISSING"], 1)
                facts = json.loads((directory / "financial-facts.json").read_text())
                self.assertEqual((facts[0]["paymentExternalId"], facts[0]["receivableExternalId"]), ("p1", "r1"))
            finally:
                shutil.rmtree(directory)

    def test_financial_sources_are_scoped_and_separate_without_creating_import_rows(self):
        with tempfile.TemporaryDirectory() as temporary:
            sales = Path(temporary) / "sales.csv"
            with sales.open("w", encoding="utf-8", newline="") as stream:
                writer = csv.writer(stream)
                writer.writerow(["ID", "Branch", "Channel", "Client", "Date", "Amount", "Currency"])
                writer.writerow(["s1", "A", "Web", "c1", "2026-09-01", "100.00", "RUB"])
                writer.writerow(["s2", "B", "", "c2", "2026-09-02", "200.00", "RUB"])
            manifest = {
                "networkId": "42", "sourceSystem": "test", "sourceTenant": "synthetic", "mappingVersion": "test-v1",
                "knownReferences": {"branches": ["10", "20"], "channels": ["30"]},
                "existingExternalIds": [{"module": "clients", "externalId": "c1"}, {"module": "clients", "externalId": "c2"}],
                "expectedBranchIds": ["10", "20"], "requiredFinancialKinds": ["sale", "payment"],
                "sources": [{
                    "file": str(sales), "module": "sales", "externalIdColumn": "ID",
                    "branchColumn": "Branch", "branchMap": {"A": "10", "B": "20"},
                    "sourceColumn": "Channel", "sourceMap": {"Web": "30"},
                    "financial": {"kind": "sale", "dateColumn": "Date", "amountColumn": "Amount", "amountUnit": "rub", "currencyColumn": "Currency", "clientExternalIdColumn": "Client"},
                }],
            }
            directory, summary = preflight(manifest)
            try:
                self.assertEqual(summary["financialSourceFacts"], 2)
                self.assertEqual(summary["candidateRecords"], 0)
                self.assertEqual(summary["packetCount"], 0)
                self.assertFalse(summary["applyPrepared"])
                self.assertEqual(summary["issueCounts"]["FINANCIAL_SOURCE_KIND_MISSING"], 1)
                self.assertEqual(summary["issueCounts"]["ANALYTICS_CHANNEL_UNMAPPED"], 1)
                self.assertNotIn("CORTEZA_ATTACHMENT_IDS_REQUIRED", summary["issueCounts"])
                facts = json.loads((directory / "financial-facts.json").read_text())
                self.assertEqual([fact["amountMinor"] for fact in facts], ["10000", "20000"])
                groups = json.loads((directory / "reconciliation.json").read_text())["financialSourceCoverage"]["groups"]
                self.assertEqual({(group["branchId"], group["channelId"]): group["amountMinor"] for group in groups}, {("10", "30"): "10000", ("20", None): None})
                self.assertEqual({(group["branchId"], group["channelId"]): group["rowsWithIssues"] for group in groups}, {("10", "30"): 0, ("20", None): 1})
            finally:
                shutil.rmtree(directory)

    def test_deterministic_packets_stop_at_one_thousand(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "clients.csv"
            with source.open("w", encoding="utf-8", newline="") as stream:
                writer = csv.writer(stream)
                writer.writerow(["External ID", "Name", "Amount"])
                writer.writerows((str(i), f"Synthetic {i}", "1,00") for i in range(1, 1002))
            manifest = {
                "networkId": "42", "sourceSystem": "test", "sourceTenant": "synthetic",
                "mappingVersion": "test-v1", "sources": [{"file": str(source), "module": "clients", "attachmentId": "123", "externalIdColumn": "External ID", "columns": {"full_name": "Name", "active": {"value": True}}, "moneyColumns": [{"column": "Amount", "unit": "rub"}]}]
            }
            directory, summary = preflight(manifest)
            try:
                self.assertEqual(summary["packetCount"], 2)
                self.assertEqual(summary["candidateRecords"], 1001)
                first = json.loads((directory / "packet-0001.json").read_text())
                second = json.loads((directory / "packet-0002.json").read_text())
                self.assertEqual(len(first["request"]["records"]), 1000)
                self.assertEqual(len(second["request"]["records"]), 1)
                self.assertEqual(first["request"]["mode"], "preview")
                self.assertEqual(first["request"]["sourceFileIds"], ["123"])
                self.assertEqual(second["provenance"][0]["row"], 1002)
                reconciliation = json.loads((directory / "reconciliation.json").read_text())
                self.assertEqual(reconciliation["sourceMoneyTotalsMinor"][f"{source.resolve()}:Amount"], "100100")
                self.assertFalse(summary["applyPrepared"])
            finally:
                shutil.rmtree(directory)

    def test_collisions_contacts_and_unverified_refs_are_reported_without_merge(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "clients.csv"
            with source.open("w", encoding="utf-8", newline="") as stream:
                writer = csv.writer(stream)
                writer.writerow(["ID", "Name", "Phone", "Source", "Branch"])
                writer.writerow(["1", "Synthetic A", "8 (900) 111-22-33", "site", "A"])
                writer.writerow(["1", "Synthetic B", "+7 900 111-22-33", "site", "A"])
            manifest = {"sources": [{"file": str(source), "module": "clients", "externalIdColumn": "ID", "phoneColumn": "Phone", "sourceColumn": "Source", "sourceMap": {"site": "17"}, "branchColumn": "Branch", "branchMap": {"A": "4"}, "columns": {"full_name": "Name", "active": {"value": True}, "first_source_id": {"column": "Source", "map": {"site": "17"}}}}]}
            inventory, issues = [], []
            records, provenance, duplicates, totals = analyze_sources(manifest, inventory, issues)
            self.assertEqual(len(records), 2)
            self.assertEqual(len(duplicates), 1)
            self.assertEqual(duplicates[0]["normalizedPhone"], "+79001112233")
            self.assertEqual(len(provenance), 2)
            self.assertEqual(totals, {})
            codes = {item["code"] for item in issues}
            self.assertTrue({"EXTERNAL_ID_COLLISION", "CLIENT_CONTACTS_NOT_IN_WF27", "REFERENCE_NOT_VERIFIED", "BRANCH_NOT_VERIFIED", "DUPLICATE_PHONE_CANDIDATES"} <= codes)


if __name__ == "__main__":
    unittest.main()
