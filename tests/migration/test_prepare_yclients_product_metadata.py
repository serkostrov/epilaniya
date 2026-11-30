"""Inert YCLIENTS retail metadata projection and private review artifacts."""
from __future__ import annotations

from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/migration"))
from scripts.migration.yclients import prepare_yclients_product_metadata as metadata


def source_row(excel_row=2, product_id=101):
    values = [42.0, "Synthetic category", float(product_id), "Synthetic item",
              "Receipt item", "SKU", 1234567890123.0, 12.34, 98765.43,
              "piece", "unit", 2.0, 25.0, 0.0, 0.0, 0.0,
              "PRIVATE_COST_AND_STOCK_CANARY"]
    types = [2, 1, 2, 1, 1, 1, 2, 2, 2, 1, 1, 2, 2, 2, 2, 2, 1]
    return {"excelRow": excel_row, "values": values, "cellTypes": types}


class ProductMetadataTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.sha = metadata.products.source_pin("710247")[0]

    def test_allowlist_retains_provenance_and_never_copies_cost_stock_or_active(self):
        row = metadata.project_row("710247", self.sha, source_row())
        self.assertEqual(row["sourceProductId"], "101")
        self.assertEqual(row["sourceExcelRow"], 2)
        self.assertEqual(row["sourceFileSha256"], self.sha)
        self.assertEqual(row["metadata"], {
            "source_category_tenant": "710247", "source_category_id": "42",
            "source_category_name": "Synthetic category", "receipt_name": "Receipt item",
            "sku": "SKU", "barcode": "1234567890123", "sale_unit": "piece",
            "writeoff_unit": "unit", "writeoff_per_sale_unit": "2",
            "net_mass_g": "25",
        })
        self.assertEqual(row["metadataSha256"], metadata.products.sha256(
            metadata.products.json_bytes(row["metadata"])))
        serialized = json.dumps(row)
        for forbidden in ("98765.43", "PRIVATE_COST_AND_STOCK_CANARY",
                          "price_minor", "active", "critical_stock", "desired_stock"):
            self.assertNotIn(forbidden, serialized)
        changed = source_row()
        changed["values"][8] = 1234.56
        changed["values"][14] = 99.0
        self.assertEqual(metadata.project_row("710247", self.sha, changed), row)

    def test_optional_fields_omit_blanks_and_numeric_source_validation_fails_closed(self):
        blank = source_row()
        for index in (4, 5, 6):
            blank["values"][index] = ""
            blank["cellTypes"][index] = 0
        projected = metadata.project_row("710247", self.sha, blank)
        self.assertTrue(set(projected["metadata"]) <= set(metadata.METADATA_FIELDS))
        for field in ("receipt_name", "sku", "barcode"):
            self.assertNotIn(field, projected["metadata"])
        changes = [(0, 1.5), (6, float(2**53)), (11, 0.0),
                   (11, 1.25), (12, -1.0)]
        for index, value in changes:
            with self.subTest(index=index, value=value):
                bad = source_row()
                bad["values"][index] = value
                with self.assertRaises(ValueError):
                    metadata.project_row("710247", self.sha, bad)
        with self.assertRaisesRegex(ValueError, "SOURCE_SHA256_MISMATCH"):
            metadata.project_row("710247", "0" * 64, source_row())
        with self.assertRaisesRegex(ValueError, "SOURCE_TENANT_INVALID"):
            metadata.project_row("unknown", self.sha, source_row())

    def test_project_tenant_requires_pinned_xls_and_consistent_category(self):
        rows = [source_row(), source_row(3, 102)]
        path = self.root / "source.xls"
        with mock.patch.object(metadata.products, "source_pin", return_value=(self.sha, 2)), \
                mock.patch.object(metadata.products, "load_xls",
                                  return_value=(deepcopy(rows), self.sha)) as load:
            projected, counts = metadata.project_tenant("710247", path)
        load.assert_called_once_with(path, self.sha, 2)
        self.assertEqual(len(projected), 2)
        self.assertEqual(counts, {"rows": 2, "categories": 1,
                                  "receiptNames": 2, "skus": 2, "barcodes": 2,
                                  "nonUnitCoefficients": 2, "positiveNetMasses": 2})
        cases = [(lambda change: change[1]["values"].__setitem__(2, 101.0),
                  "PRODUCT_ID_DUPLICATE"),
                 (lambda change: change[1]["values"].__setitem__(1, "Changed"),
                  "SOURCE_CATEGORY_NAME_CONFLICT"),
                 (lambda change: change[1].__setitem__("excelRow", 4),
                  "SOURCE_ROW_PROVENANCE_INVALID")]
        for mutate, code in cases:
            with self.subTest(code=code):
                changed = deepcopy(rows)
                mutate(changed)
                with mock.patch.object(metadata.products, "source_pin",
                                       return_value=(self.sha, 2)), \
                        mock.patch.object(metadata.products, "load_xls",
                                          return_value=(changed, self.sha)):
                    with self.assertRaisesRegex(ValueError, code):
                        metadata.project_tenant("710247", path)
        path.write_bytes(b"tampered XLS")
        with self.assertRaisesRegex(ValueError, "SOURCE_SHA256_MISMATCH"):
            metadata.project_tenant("710247", path)

    def test_private_manifest_is_not_an_action_packet_and_partial_output_is_absent(self):
        one = metadata.project_row("710247", self.sha, source_row())
        counts = {"rows": 1, "categories": 1, "receiptNames": 1,
                  "skus": 1, "barcodes": 1, "nonUnitCoefficients": 1,
                  "positiveNetMasses": 1}
        output = self.root / "metadata"
        sources = {tenant: self.root / f"{tenant}.xls" for tenant in metadata.TENANTS}
        with mock.patch.object(metadata, "project_tenant", return_value=([one], counts)):
            summary = metadata.prepare(sources, output)
        self.assertEqual(summary["rows"], 4)
        self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o700)
        self.assertTrue(all(stat.S_IMODE(path.stat().st_mode) == 0o600
                            for path in output.iterdir()))
        manifest_body = (output / "manifest.json").read_bytes()
        manifest = json.loads(manifest_body)
        self.assertFalse(manifest["liveApplyAuthorized"])
        self.assertFalse(manifest["actionPayload"])
        self.assertEqual(manifest["totalRows"], 4)
        self.assertEqual(summary["manifestSha256"], hashlib.sha256(
            manifest_body).hexdigest())
        for entry in manifest["tenants"]:
            body = (output / entry["file"]).read_bytes()
            self.assertEqual(entry["sha256"], hashlib.sha256(body).hexdigest())
            self.assertEqual(len(body.splitlines()), 1)
            self.assertNotIn(b"98765.43", body)
            self.assertNotIn(b"PRIVATE_COST_AND_STOCK_CANARY", body)
        with self.assertRaisesRegex(ValueError, "OUTPUT_ALREADY_EXISTS"):
            metadata.prepare(sources, output)
        with self.assertRaisesRegex(ValueError, "ALL_PINNED_PRODUCT_TENANTS_REQUIRED"):
            metadata.prepare({"710247": sources["710247"]}, self.root / "partial")
        self.assertFalse((self.root / "partial").exists())

    @unittest.skipUnless(os.getenv("EPILANIYA_PRIVATE_XLS_TESTS") == "1",
                         "private pinned XLS not required in ordinary CI")
    def test_all_four_private_pinned_xls_project_without_cost_or_stock(self):
        sources = {tenant: ROOT / ".runtime/yclients-products-multibranch-20260926" /
                   tenant / "source.xls" for tenant in metadata.TENANTS if tenant != "710247"}
        sources["710247"] = next((ROOT / ".runtime/incoming/epilaniya-unpacked-6aaad782" /
                                   "files/epilaniya/kransoarmeiski").glob("Товары*.xls.xls"))
        output = self.root / "review"
        summary = metadata.prepare(sources, output)
        self.assertEqual(summary["rows"], 1396)
        self.assertEqual({tenant: entry["rows"] for tenant, entry in
                          summary["counts"].items()},
                         {"641454": 376, "705004": 340,
                          "710247": 340, "1039752": 340})
        for tenant in metadata.TENANTS:
            body = (output / f"{tenant}.jsonl").read_bytes()
            for forbidden in (b'"active":', b'"price_minor":', b'"cost":',
                              b'"critical_stock":', b'"desired_stock":'):
                self.assertNotIn(forbidden, body)


if __name__ == "__main__":
    unittest.main()
