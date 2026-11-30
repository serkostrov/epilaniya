from __future__ import annotations

from copy import deepcopy
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/migration"))
from scripts.migration.yclients import verify_finance_source as verifier
from scripts.migration.yclients.stage_legacy_xls import parse_finance


class FinanceSourceTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "source.xls"
        self.path.write_bytes(b"synthetic XLS bytes")
        self.sha = hashlib.sha256(self.path.read_bytes()).hexdigest()
        self.sheet = [
            ["2020-01-02 10:00:00", "", "PRIVATE_COUNTERPARTY", "Оплата", "Касса", "PRIVATE_NOTE", "PRIVATE_AUTHOR", 100, 98, ""],
            ["2020-01-02 10:00:00", "", "PRIVATE_VENDOR", "Расход", "Касса", "", "PRIVATE_AUTHOR", -50, -52, ""],
            ["", "", "", "", "", "", "", 50, "", ""],
        ]
        self.rows, _ = parse_finance(self.sheet, self.sha)
        self.request = {"sourceTenant": "710247", "sourceFileSha256": self.sha,
                        "rows": [{"sourceKey": self.rows[1]["sourceKey"]}]}

    def run_verify(self, request=None, sheet=None):
        with mock.patch.dict(verifier.SOURCE_ALLOWED, {"710247": self.sha}), \
                mock.patch.object(verifier, "_load_sheet", return_value=sheet or self.sheet) as load:
            result = verifier.verify(self.path, request or self.request)
            load.assert_called_once_with(self.path, "finance")
            return result

    def test_reparse_exact_stage_rows_and_full_ledger_without_unselected_pii(self):
        result = self.run_verify()
        self.assertEqual(result["verified"], [self.rows[1]])
        self.assertEqual(result["rowCount"], 2)
        self.assertEqual(result["signedTotalMinor"], "5000")
        self.assertEqual([r["sourceKey"] for r in result["ledgerRows"]], [r["sourceKey"] for r in self.rows])
        text = json.dumps(result["ledgerRows"])
        for private in ["PRIVATE_COUNTERPARTY", "PRIVATE_VENDOR", "PRIVATE_NOTE", "PRIVATE_AUTHOR"]:
            self.assertNotIn(private, text)
        self.assertEqual(result["verified"][0]["fields"]["counterparty"], "PRIVATE_VENDOR")

    def test_changed_file_fails_before_parser(self):
        self.path.write_bytes(b"changed")
        with mock.patch.dict(verifier.SOURCE_ALLOWED, {"710247": self.sha}), mock.patch.object(verifier, "_load_sheet") as load:
            with self.assertRaisesRegex(ValueError, "HASH_MISMATCH"):
                verifier.verify(self.path, self.request)
            load.assert_not_called()

    def test_wrong_tenant_duplicate_keys_unknown_keys_and_limits(self):
        for update in ({"sourceTenant": "641454"}, {"rows": self.request["rows"] * 2},
                       {"rows": [{"sourceKey": "0" * 64}]}, {"rows": []},
                       {"rows": [{"sourceKey": "0" * 64}] * 101},
                       {"rows": [{**self.request["rows"][0], "amountMinor": 1}]}):
            with self.subTest(update=update), self.assertRaises(ValueError):
                self.run_verify({**self.request, **update})

    def test_entire_file_not_only_selected_row_must_have_safe_known_amounts(self):
        for col, value in [(7, 0), (7, "bad"), (7, "0.001"), (8, "bad"), (8, "90071992547409.92"), (4, ""), (3, "")]:
            sheet = deepcopy(self.sheet)
            sheet[0][col] = value
            if col == 7 and value == 0:
                sheet[-1][7] = -50
            with self.subTest(col=col, value=value), self.assertRaises(ValueError):
                self.run_verify(sheet=sheet)

    def test_source_total_mismatch_and_invalid_local_date_fail(self):
        for col, value in [(0, "2020-02-30 10:00:00"), (7, 101)]:
            sheet = deepcopy(self.sheet)
            sheet[0][col] = value
            with self.subTest(col=col), self.assertRaises(ValueError):
                self.run_verify(sheet=sheet)


if __name__ == "__main__":
    unittest.main()
