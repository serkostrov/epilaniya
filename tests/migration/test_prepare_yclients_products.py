"""Offline YCLIENTS retail-item XLS provenance and WF-27 packet checks."""
from __future__ import annotations

import base64
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest import mock
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/migration"))
from scripts.migration.yclients import prepare_yclients_products as products


# Tiny synthetic BIFF/XLS workbook (two products, all 17 headers), generated with
# xlwt once and embedded compressed so tests need only the already-pinned xlrd.
SYNTHETIC_XLS_B85 = (
    "c-rk)O>A355T4zvf8*HC`I8z*^r%W`ON5f9hTtT2?Ea)xXcOoG1W1sk7L6JlWPAw+D3lzLkdTn5xK!!|4h1g!2vWg~15yzj"
    "DpjhKz>yOYNF3UjZ{|I3?Kp>6f(j~+we$9yzc(|xesAp`uO-(neb%=@TPQ<qv{{KzutugZB30lJ^py%vtJg3_rA7ZMiiEL{"
    "!2o^T@k5B$kk@;IG<|Bm11I_g<9T|8PA(S<?p>t3<S?%|he>cnA3_qRU6NI&@CD&r!aotqZ-h^Y<Q?IYuw7Tr(zWc#{bT+v"
    "en#&WU7R@X7vgh6BqP*A-}5eh<6Y(11}IlroL~BHDh5o9E)&*mx=<{X=9ku~8w+@u{;aq}e^kGz-?}aN-IXhX{I7a>XdC%^"
    "+7O+m%8RnWS1Cbr^1Kbvsk4Pb*&Vq>AM1VydNE?8j?-a8NSk4kHz_k}GG@w*;S(X%w?#N>u%C|~4wLGK<}q^sd=m1MNi>RF"
    "I)E{aSsEim%0Y}gRB3a_j2i^m3&>%QK$I~DImjSPClSJ>EL1EUHjlz&2q~_)4ygxVFoKbTZw879aGpQmoAi_Ff!CNMan#Hp"
    "(iqa3fXkG`<|<q|hzw>M?lRDvbIxQT$@vw}nthxemokoY`07%sCS0R~*P>dRR6|av`F>1u;^tC6O!87Y*E<T+M<`iul7#S3"
    "gHabRCwH5dU|Kqu#_Vx8cpV%Thcw@?7wT~cQYd|98<Td9m4R|Xy26SniPcGTYNc2{TPQCsxC`^;!b{7g6{l9XST4Nm=CCu5"
    "!7Wbos?{tPm$os@NBMjp?-Qr)ebOP%*%<g4Y;m3^<!S5S#Bl4Q-+wxBdM^8dNY2X{!aHd^$X^bs(3|W5=eTIvgeNifi^s#l"
    "-;${J$-GZ^H=dEW4$k%XlcN{J=55gq;y$B7KW87RneWAX^|vR#99aD|yASg#(;KgKU%8&WM7weFIRk(GT%aK}q%MBI^i{Tc"
    "RsLJ)rtn=2Z>X?#{M;-4aVkN#DQfE>A8~h-McVI`huVPJEHXgGq5x39q99Pvq7YEXqA*a{q6kpLq9{<*qIRHmi()`Ai#mWh"
    "EQ$lgElL0-EOLMxzXNJZ2VU1vUslalNe8$io{l^4zN+fD1D)2=_~@#jfcOPz4KgJ)&vbF*=QP*sd2qE|)<5c_HQEEz?q}h3"
    "ypbn-FRrKCuSaiFkFKjn*VUt?o{Org<9d3mrSZ{KLACX0smF_arygBbkFKjn@30<i>&fU&`kWOwLEWJ!wWvicYEg^sJyLSU"
    "@Xl36P7&UjE#&{Na~or`^*6~qOHa`<K4tv&I6_5SOSIC|{^_NFs>V_~^r`+|$n-SsUZQh!TJkv8^!~-kNY&P}V@Kzo`wBIC"
    "|IKFd{Fm?lHz8g?x&"
)


class PrepareProductsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / "synthetic.xls"
        self.source.write_bytes(zlib.decompress(base64.b85decode(SYNTHETIC_XLS_B85)))
        self.source_sha = hashlib.sha256(self.source.read_bytes()).hexdigest()
        self.snapshot = self.root / "snapshot.json"
        self.snapshot_data = {
            "format": products.SNAPSHOT_FORMAT, "networkId": products.NETWORK_ID,
            "branches": [{"id": "1234", "code": "YC-710247", "active": True},
                         {"id": "5678", "code": "YC-705004", "active": True},
                         {"id": "9012", "code": "YC-641454", "active": True},
                         {"id": "3456", "code": "YC-1039752", "active": True}],
        }
        self.write_snapshot()
        self.output = self.root / "products"

    def write_snapshot(self) -> None:
        self.snapshot.write_text(json.dumps(self.snapshot_data), encoding="utf-8")

    def prepare(self) -> dict:
        return products.prepare(self.source, self.snapshot, self.output,
                                expected_source_sha256=self.source_sha,
                                expected_source_rows=2)

    def source_rows(self) -> list[dict]:
        return products.load_xls(self.source, self.source_sha, 2)[0]

    def test_synthetic_xls_produces_exact_private_catalog_and_provenance(self) -> None:
        summary = self.prepare()
        self.assertEqual(summary["sourceRows"], 2)
        self.assertEqual(summary["priceTotalMinor"], "1234")
        self.assertEqual(summary["mode"], "offline_review_only")
        self.assertEqual(stat.S_IMODE(self.output.stat().st_mode), 0o700)
        for path in self.output.iterdir():
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        manifest = json.loads((self.output / "manifest.json").read_text())
        self.assertEqual(manifest["sourceFileSha256"], self.source_sha)
        self.assertEqual(manifest["snapshotSha256"], hashlib.sha256(
            self.snapshot.read_bytes()).hexdigest())
        self.assertEqual(manifest["targetBranchId"], "1234")
        self.assertEqual(manifest["sourceTenant"], products.SOURCE_TENANT)
        self.assertEqual(manifest["mappingVersion"], products.MAPPING_VERSION)
        self.assertEqual(len(manifest["packets"]), 1)
        packet = (self.output / manifest["packets"][0]["name"]).read_bytes()
        self.assertEqual(hashlib.sha256(packet).hexdigest(), manifest["packets"][0]["sha256"])
        records = json.loads(packet)
        self.assertEqual(records, [
            {"module": "retail_items", "externalId": "101",
             "data": {"code": "YC-710247-PRODUCT-101", "name": "Synthetic item A",
                      "price_minor": "1234", "branch_ids": ["1234"], "active": False}},
            {"module": "retail_items", "externalId": "102",
             "data": {"code": "YC-710247-PRODUCT-102", "name": "Synthetic item B",
                      "price_minor": "0", "branch_ids": ["1234"], "active": False}},
        ])
        provenance = [json.loads(line) for line in
                      (self.output / "row-manifest.jsonl").read_text().splitlines()]
        self.assertEqual([row["excelRow"] for row in provenance], [2, 3])
        self.assertTrue(all(len(row["fields"]) == 17 and len(row["cellTypes"]) == 17
                            for row in provenance))
        self.assertEqual(provenance[0]["fields"]["Цена продажи, ₽"], 12.34)
        self.assertEqual(provenance[0]["fields"]["Комментарий"], "synthetic only")
        self.assertTrue(all("stock" not in json.dumps(row).lower() for row in records))

    def test_new_branch_pins_and_wrong_source_fail_before_output(self) -> None:
        expected = {
            "641454": ("79e33a4b00a12cb8d60715d850c5a43a913a47b84f54fa4c0e0da5ff8c1654a6", 376),
            "705004": ("5f1d748778bef760a763903e63840b40ae94de6d019cbcd814054d0cc222747e", 340),
            "710247": (products.SOURCE_SHA256, products.SOURCE_ROWS),
            "1039752": ("191b510b170385f3185f124163670912980d6f5bbe0fdceb92dcbe7e9e591a07", 340),
        }
        self.assertEqual({tenant: products.source_pin(tenant) for tenant in expected}, expected)
        for invalid in ("", "999999", 710247, None):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(
                    ValueError, "SOURCE_TENANT_INVALID"):
                products.prepare(self.source, self.snapshot, self.output,
                                 source_tenant=invalid)
        with self.assertRaisesRegex(ValueError, "SOURCE_SHA256_MISMATCH"):
            products.prepare(self.source, self.snapshot, self.output,
                             source_tenant="705004")
        with self.assertRaisesRegex(ValueError, "SOURCE_PIN_OVERRIDE_FORBIDDEN"):
            products.prepare(self.source, self.snapshot, self.output,
                             source_tenant="705004",
                             expected_source_sha256=self.source_sha)
        self.assertFalse(self.output.exists())

    def test_new_branch_packets_bind_tenant_branch_money_and_all_source_fields(self) -> None:
        source_rows = self.source_rows()
        branches = {"641454": "9012", "705004": "5678", "1039752": "3456"}
        for tenant, branch_id in branches.items():
            with self.subTest(tenant=tenant):
                target = self.root / f"products-{tenant}"
                source_sha, source_count = products.source_pin(tenant)
                with mock.patch.object(products, "load_xls",
                                       return_value=(deepcopy(source_rows), source_sha)) as load:
                    summary = products.prepare(self.source, self.snapshot, target,
                                               source_tenant=tenant)
                load.assert_called_once_with(self.source, source_sha, source_count)
                manifest = json.loads((target / "manifest.json").read_text())
                self.assertEqual(manifest["sourceTenant"], tenant)
                self.assertEqual(manifest["sourceFileSha256"], source_sha)
                self.assertEqual(manifest["targetBranchId"], branch_id)
                self.assertEqual(manifest["mappingVersion"],
                                 f"yclients-products-{tenant}-20260926-v1")
                self.assertEqual(summary["priceTotalMinor"], "1234")
                packet = json.loads((target / "products-001.json").read_text())
                self.assertEqual([row["data"]["price_minor"] for row in packet],
                                 ["1234", "0"])
                self.assertEqual([row["data"]["branch_ids"] for row in packet],
                                 [[branch_id], [branch_id]])
                self.assertEqual([row["data"]["code"] for row in packet],
                                 [f"YC-{tenant}-PRODUCT-101", f"YC-{tenant}-PRODUCT-102"])
                self.assertTrue(all(set(row["data"]) ==
                                    {"code", "name", "price_minor", "branch_ids", "active"}
                                    and row["data"]["active"] is False for row in packet))
                provenance = [json.loads(line) for line in
                              (target / "row-manifest.jsonl").read_text().splitlines()]
                for original, saved in zip(source_rows, provenance):
                    self.assertEqual(saved["fields"], dict(zip(products.HEADERS,
                                                                  original["values"])))
                    self.assertEqual(len(saved["fields"]), 17)
                    self.assertEqual(saved["cellTypes"], original["cellTypes"])
                    self.assertEqual(saved["sourceFileSha256"], source_sha)
                    self.assertEqual(saved["sourceRowSha256"], products.sha256(
                        products.json_bytes({"values": original["values"],
                                             "cellTypes": original["cellTypes"]})))

    def test_new_branch_rejects_wrong_branch_duplicate_id_and_invalid_money(self) -> None:
        rows = self.source_rows()
        with self.assertRaisesRegex(ValueError, "CRM_BRANCH_MAPPING_INVALID"):
            self.snapshot_data["branches"] = [
                {"id": "1234", "code": "YC-710247", "active": True}]
            self.write_snapshot()
            with mock.patch.object(products, "load_xls",
                                   return_value=(rows, products.source_pin("705004")[0])):
                products.prepare(self.source, self.snapshot, self.output,
                                 source_tenant="705004")
        self.assertFalse(self.output.exists())
        duplicate = deepcopy(rows)
        duplicate[1]["values"][2] = duplicate[0]["values"][2]
        with self.assertRaisesRegex(ValueError, "PRODUCT_ID_DUPLICATE"):
            products.transform_rows(duplicate, self.source_sha, "5678", "705004")
        for invalid_price in (-1.0, 12.345):
            changed = deepcopy(rows)
            changed[0]["values"][7] = invalid_price
            with self.subTest(price=invalid_price), self.assertRaisesRegex(
                    ValueError, "PRODUCT_PRICE_PRECISION_INVALID"):
                products.transform_rows(changed, self.source_sha, "5678", "705004")

    def test_cli_passes_selected_tenant_and_preserves_default(self) -> None:
        base_args = ["prepare_yclients_products.py", "--source-xls", str(self.source),
                     "--snapshot", str(self.snapshot), "--output-dir", str(self.output)]
        for args, tenant in ((base_args, products.SOURCE_TENANT),
                             (base_args + ["--source-tenant", "641454"], "641454")):
            with self.subTest(tenant=tenant), \
                    mock.patch.object(sys, "argv", args), \
                    mock.patch.object(products, "prepare", return_value={}) as prepare, \
                    mock.patch("builtins.print"):
                products.main()
                prepare.assert_called_once_with(self.source, self.snapshot, self.output,
                                                source_tenant=tenant)

    def test_source_checksum_headers_and_row_count_are_pinned(self) -> None:
        with self.assertRaisesRegex(ValueError, "SOURCE_SHA256_MISMATCH"):
            products.load_xls(self.source, "0" * 64, 2)
        with self.assertRaisesRegex(ValueError, "XLS_ROW_COUNT_CHANGED"):
            products.load_xls(self.source, self.source_sha, 3)
        import xlrd
        book = xlrd.open_workbook(str(self.source))
        book.sheet_by_index(0)._cell_values[0][0] = "wrong header"
        with mock.patch.object(xlrd, "open_workbook", return_value=book):
            with self.assertRaisesRegex(ValueError, "XLS_HEADERS_CHANGED"):
                products.load_xls(self.source, self.source_sha, 2)

    def test_id_price_name_and_packet_code_fail_closed(self) -> None:
        def altered(index: int, value: object, cell_type: int | None = None) -> list[dict]:
            rows = deepcopy(self.source_rows())
            rows[0]["values"][index] = value
            if cell_type is not None:
                rows[0]["cellTypes"][index] = cell_type
            return rows

        for rows, error in [
            (altered(2, "101", 1), "PRODUCT_ID_TYPE_INVALID"),
            (altered(2, 101.5), "PRODUCT_ID_INVALID"),
            (altered(2, 0.0), "PRODUCT_ID_INVALID"),
            (altered(7, "12.34", 1), "PRODUCT_PRICE_TYPE_INVALID"),
            (altered(7, 12.345), "PRODUCT_PRICE_PRECISION_INVALID"),
            (altered(7, -1.0), "PRODUCT_PRICE_PRECISION_INVALID"),
            (altered(3, " "), "PRODUCT_NAME_INVALID"),
        ]:
            with self.subTest(error=error, rows=rows[0]["values"][2]):
                with self.assertRaisesRegex(ValueError, error):
                    products.transform_rows(rows, self.source_sha, "1234")
        duplicate = self.source_rows()
        duplicate[1]["values"][2] = duplicate[0]["values"][2]
        with self.assertRaisesRegex(ValueError, "PRODUCT_ID_DUPLICATE"):
            products.transform_rows(duplicate, self.source_sha, "1234")
        records, _, _ = products.transform_rows(self.source_rows(), self.source_sha, "1234")
        records[1]["data"]["code"] = records[0]["data"]["code"]
        with self.assertRaisesRegex(ValueError, "PRODUCT_PACKET_CODE_COLLISION"):
            products.packet_batches(records)

    def test_snapshot_must_identify_one_active_branch_in_exact_network(self) -> None:
        invalid_snapshots = [
            {**self.snapshot_data, "networkId": "other"},
            {**self.snapshot_data, "branches": [{"id": "1234", "code": "YC-710247",
                                                    "active": False}]},
            {**self.snapshot_data, "branches": [{"id": "1234", "code": "YC-710247",
                                                    "active": True},
                                                   {"id": "9876", "code": "YC-710247",
                                                    "active": True}]},
            {**self.snapshot_data, "branches": [{"id": "710247", "code": "YC-710247",
                                                    "active": True},
                                                   {"id": "710247", "code": "YC-705004",
                                                    "active": True}]},
            {**self.snapshot_data, "branches": [{"id": 1234, "code": "YC-710247",
                                                    "active": True}]},
        ]
        for index, snapshot in enumerate(invalid_snapshots):
            with self.subTest(index=index):
                self.snapshot_data = snapshot
                self.write_snapshot()
                with self.assertRaises(ValueError):
                    self.prepare()
                self.assertFalse(self.output.exists())

    def test_output_is_one_shot_and_does_not_overwrite_reviewed_context(self) -> None:
        self.prepare()
        packet = (self.output / "products-001.json").read_bytes()
        with self.assertRaises(FileExistsError):
            self.prepare()
        self.assertEqual((self.output / "products-001.json").read_bytes(), packet)

    def test_supplied_export_aggregates_without_disclosing_rows(self) -> None:
        source = Path("/home/ubuntu/.openclaw/media/inbound/"
                      "Товары_Epilaniya_Красноармейский.xls---"
                      "a1869a0b-2f2f-4cb5-9657-e6aff8040d43.xls")
        if not source.exists():
            self.skipTest("inbound source XLS is not present")
        rows, digest = products.load_xls(source)
        records, provenance, total = products.transform_rows(rows, digest, "1234")
        self.assertEqual(digest, products.SOURCE_SHA256)
        self.assertEqual((len(rows), len(records), len(provenance)), (340, 340, 340))
        self.assertEqual(total, 297_854_400)
        self.assertEqual(sum(row["data"]["price_minor"] == "0" for row in records), 18)
        self.assertEqual(len(products.packet_batches(records)), 2)


if __name__ == "__main__":
    unittest.main()
