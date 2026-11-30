"""WF-36 source proof keeps cost and stock-bearing cells out of command output."""
from __future__ import annotations

from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/migration"))
from scripts.migration.yclients import prepare_yclients_product_metadata as projection
from scripts.migration.yclients import verify_yclients_product_metadata_source as verifier


class RetailMetadataSourceVerifierTest(unittest.TestCase):
    def setUp(self):
        self.tenant = "710247"
        self.sha, self.row_count = projection.products.source_pin(self.tenant)
        self.row = {"excelRow": 2,
                    "values": [42.0, "Категория", 123.0, "Товар",
                               "Название для чека", "Артикул", 123456.0,
                               125.0, 789.99, "шт", "уп", 2.0, 25.0,
                               0.0, 0.0, 0.0, "PRIVATE_STOCK_CANARY"],
                    "cellTypes": [2, 1, 2, 1, 1, 1, 2, 2, 2, 1, 1, 2, 2,
                                  2, 2, 2, 1]}
        projected = projection.project_row(self.tenant, self.sha, self.row)
        self.request = {"sourceTenant": self.tenant,
                        "sourceFileSha256": self.sha,
                        "metadataUpdates": [{"sourceProductId": "123",
                                             "sourceExcelRow": 2,
                                             "metadataSha256":
                                             projected["metadataSha256"]}]}

    def test_reparse_proves_exact_row_without_returning_cost_or_stock(self):
        with mock.patch.object(verifier, "load_xls",
                               return_value=([self.row], self.sha)) as load:
            result = verifier.verify(Path("/private/source.xls"), self.request)
        load.assert_called_once_with(Path("/private/source.xls"), self.sha,
                                     self.row_count)
        self.assertEqual(result["verified"][0]["priceMinor"], "12500")
        self.assertEqual(result["verified"][0]["metadata"]["net_mass_g"], "25")
        serialized = json.dumps(result, ensure_ascii=False)
        for forbidden in ("789.99", "PRIVATE_STOCK_CANARY", "cost",
                          "critical_stock", "desired_stock"):
            self.assertNotIn(forbidden, serialized)

    def test_tampered_identity_hash_source_or_price_fail_closed(self):
        for change in ({"sourceProductId": "124"},
                       {"sourceExcelRow": self.row_count + 2},
                       {"metadataSha256": "0" * 64}):
            with self.subTest(change=change):
                request = deepcopy(self.request)
                request["metadataUpdates"][0].update(change)
                with mock.patch.object(verifier, "load_xls",
                                       return_value=([self.row], self.sha)):
                    with self.assertRaises(ValueError):
                        verifier.verify(Path("/private/source.xls"), request)
        wrong_file = deepcopy(self.request)
        wrong_file["sourceFileSha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "RETAIL_METADATA_SOURCE_REQUEST_INVALID"):
            verifier.verify(Path("/private/source.xls"), wrong_file)
        bad_price = deepcopy(self.row)
        bad_price["values"][7] = -1.0
        with mock.patch.object(verifier, "load_xls",
                               return_value=([bad_price], self.sha)):
            with self.assertRaises(ValueError):
                verifier.verify(Path("/private/source.xls"), self.request)


if __name__ == "__main__":
    unittest.main()
