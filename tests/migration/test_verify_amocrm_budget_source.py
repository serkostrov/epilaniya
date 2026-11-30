import csv
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "migration"))
from audit_amocrm_leads import REQUIRED_COLUMNS, digest
from verify_amocrm_budget_source import verify


class BudgetSourceVerification(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.path = Path(self.temporary.name) / "source.csv"
        self.header = list(REQUIRED_COLUMNS)
        self.rows = []
        for lead_id, budget in (("12345", "2250"), ("12346", "0")):
            row = [""] * len(self.header)
            row[self.header.index("ID")] = lead_id
            row[self.header.index("Бюджет ₽")] = budget
            self.rows.append(row)
        with self.path.open("w", encoding="utf-8", newline="") as stream:
            writer = csv.writer(stream)
            writer.writerow(self.header)
            writer.writerows(self.rows)
        self.sha = hashlib.sha256(self.path.read_bytes()).hexdigest()
        self.request = {"sourceFileSha256": self.sha, "budgetUpdates": [
            {"leadId": "100", "branchId": "10", "sourceRecordId": "12345", "sourceCsvRecordOrdinal": "2",
             "sourceRowSha256": digest(self.rows[0]), "budgetMinor": "225000", "expectedRevision": 1},
            {"leadId": "101", "branchId": "10", "sourceRecordId": "12346", "sourceCsvRecordOrdinal": "3",
             "sourceRowSha256": digest(self.rows[1]), "budgetMinor": "0", "expectedRevision": 1},
        ]}

    def test_exact_csv_rows_and_explicit_zero(self):
        self.assertEqual(verify(self.path, self.request),
                         {"verified": 2, "sourceFileSha256": self.sha})

    def test_amount_hash_ordinal_and_file_must_match(self):
        for field, value in (("budgetMinor", "225001"),
                             ("sourceRowSha256", "f" * 64),
                             ("sourceCsvRecordOrdinal", "3"),
                             ("sourceRecordId", "12346")):
            with self.subTest(field=field):
                changed = json.loads(json.dumps(self.request))
                changed["budgetUpdates"][0][field] = value
                with self.assertRaises(ValueError):
                    verify(self.path, changed)
        changed = json.loads(json.dumps(self.request))
        changed["sourceFileSha256"] = "f" * 64
        with self.assertRaisesRegex(ValueError, "BUDGET_SOURCE_FILE_MISMATCH"):
            verify(self.path, changed)
        changed = json.loads(json.dumps(self.request))
        changed["budgetUpdates"][1]["leadId"] = "100"
        with self.assertRaisesRegex(ValueError, "BUDGET_SOURCE_REQUEST_INVALID"):
            verify(self.path, changed)


if __name__ == "__main__":
    unittest.main()
