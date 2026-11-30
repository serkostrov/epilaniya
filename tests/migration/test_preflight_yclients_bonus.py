from contextlib import redirect_stderr, redirect_stdout
import gzip
from io import StringIO
import json
from pathlib import Path
import stat
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "migration"))
from scripts.migration.yclients.preflight_yclients_bonus import main, preflight, sha256, source_packet_rows


class BonusPreflight(unittest.TestCase):
    def setUp(self):
        self.addCleanup((directory := TemporaryDirectory()).cleanup)
        self.root = Path(directory.name)
        self.source_phone = "79000000001"
        self.card_number = "00000000000000001"
        self.branch = "641454"
        self.card_path = self.root / "loyalty-cards-register.json"
        self.anchor_path = self.root / "anchors.json"
        self.capture_path = self.root / "captures.json"
        self.history_path = "tables/network/loyalty-transactions.jsonl.gz"
        self.save("s3-export-manifest.json", {"source_network_id": 624783})
        self.save("coverage.json", {"network": {"loyalty-transactions": {
            "rows": 4, "conflicting_duplicate_rows": 0,
            "recheck_errors": [], "recovered_on_recheck": 0,
        }}})
        self.save("data/network/loyalty-transactions/manifest.json", {
            "state": "done", "route": "chain/624783/loyalty/transactions",
            "query": {"created_after": "2000-01-01", "created_before": "2026-11-12"},
        })
        self.save("data/network/loyalty-card-types/manifest.json", {
            "state": "done", "route": "chain/624783/loyalty/card_types",
            "rows": 1, "pages": 1,
        })
        self.save("data/network/loyalty-card-types/000001.json.gz", {
            "success": True,
            "data": [{"salon_group_id": 624783, "title": "БОНУСНЫЙ СЧЕТ", "id": 35906}],
        })
        self.register = [{
            "links": ["/group_loyalty_cards/show/624783/101", "#"],
            "values": ["101", self.card_number, "БОНУСНЫЙ СЧЕТ", self.source_phone,
                       "-7.09", "5 ноября 2026 в 01:02"],
        }]
        self.save("loyalty-cards-register.json", {
            "source": "https://yclients.ru/group_loyalty_cards/624783",
            "headers": ["#", "Номер", "Тип", "Телефон", "Баланс", "Дата создания"],
            "total": 1, "rows": self.register,
        })
        self.save("tables/network/loyalty-cards.jsonl.gz", self.register, lines=True)
        self.save("tables/641454/client-register.jsonl.gz",
                  [{"id": 601, "phone": self.source_phone}], lines=True)
        self.save("tables/641454/records.jsonl.gz", [{
            "visit_id": 901, "company_id": 641454,
            "client": {"id": 601, "phone": self.source_phone},
        }], lines=True)
        self.history = [
            self.entry(11, 2, 1.01, "2026-11-05T02:00:00+04:00", visit=901),
            self.entry(12, 3, 2.1, "2026-11-05T03:00:00+04:00", visit=901),
            self.entry(13, 7, 0, "2026-11-05T04:00:00+04:00", original=11),
            self.entry(14, 9, 400, "2026-11-05T01:00:00+04:00"),
        ]
        self.save(self.history_path, self.history, lines=True)
        self.close_proof = {
            "success": True,
            "data": [{
                "id": 101, "balance": -7.09, "type_id": 35906,
                "number": self.card_number,
                "salon_group_id": 624783, "programs": [{"rules": [{"value": 5}]}],
            }],
        }
        self.save("closed.json", self.close_proof)
        self.save("opened.json", {"card": "101", "balance": -6})
        self.anchor = {
            "sourceCardId": "101", "openingBalanceMinor": -600, "closingBalanceMinor": -709,
            "openingAt": "2026-11-05T01:03:00+04:00", "closingAt": "2026-11-12T10:00:00+04:00",
            "openingEvidenceFile": "opened.json", "closingEvidenceFile": "closed.json",
            "openingEvidenceSha256": sha256(self.root / "opened.json"),
            "closingEvidenceSha256": sha256(self.root / "closed.json"),
        }
        self.save_anchors()
        self.capture = {
            "branchSourceId": "641454", "clientSourceId": "601",
            "route": "/api/v1/loyalty/client_cards/601", "responseFile": "closed.json",
            "responseSha256": self.anchor["closingEvidenceSha256"],
            "capturedAt": self.anchor["closingAt"],
        }
        self.save_captures()
        self.coverage_path = self.root / "cutover-coverage.json"
        self.coverage = {
            "format": "yclients-bonus-history-coverage-v1", "sourceTenant": "624783",
            "historySha256": sha256(self.root / self.history_path),
            "completeThrough": "2026-11-12T12:00:00+04:00", "complete": True,
        }
        self.save(self.coverage_path.name, self.coverage)

    def save(self, name, payload, *, lines=False):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        value = "".join(json.dumps(row) + "\n" for row in payload) if lines else json.dumps(payload)
        opener = gzip.open if path.suffix == ".gz" else open
        with opener(path, "wt", encoding="utf-8") as output:
            output.write(value)

    def save_anchors(self):
        self.save("anchors.json", {
            "format": "yclients-bonus-balance-anchors-v1", "sourceTenant": "624783",
            "cards": [self.anchor],
        })

    def save_captures(self):
        self.save("captures.json", {
            "format": "yclients-client-card-captures-v1", "sourceTenant": "624783",
            "captures": [self.capture],
        })

    def entry(self, ident, kind, amount, when, *, visit=0, original=0):
        return {
            "id": ident, "created_date": when, "visit_id": visit,
            "status_id": 1, "amount": amount, "type_id": kind,
            "program_id": 68684 if kind == 2 else 0, "card_id": 101 if kind != 9 else 0,
            "certificate_id": 0, "abonement_id": 0, "salon_group_id": 624783,
            "item_id": 0, "item_type_id": 0, "item_record_id": 0,
            "goods_transaction_id": 0, "services_transaction_id": 0,
            "is_discount": False, "is_loyalty_withdraw": kind == 3,
            "original_transaction_id": original, "type": {"id": kind},
        }

    def inspect(self, **kwargs):
        return preflight(self.root, branches=(self.branch,), **kwargs)

    def test_source_rows_preserve_sign_precision_zero_expiry_and_provenance(self):
        result = self.inspect(anchors_path=self.anchor_path, captures_path=self.capture_path)
        self.assertEqual(result.summary["counts"]["bonus_operations"], 3)
        self.assertEqual(result.summary["client_card_captures"]["program_rows_with_rules"], 1)
        row, = source_packet_rows(result)
        self.assertEqual(row["externalId"], "101")
        data = row["data"]
        self.assertEqual((data["openingBalanceMinor"], data["reportedBalanceMinor"]), ("-600", "-709"))
        self.assertEqual(data["ownerKeys"], [{"branchSourceId": "641454", "clientSourceId": "601"}])
        self.assertEqual(data["sourcePayload"]["openingCapturedAt"], self.anchor["openingAt"])
        self.assertEqual(data["sourcePayload"]["createdLocal"], "2026-11-05T01:02")
        entries = data["entries"]
        self.assertEqual([(e["sourceType"], e["amountMinor"]) for e in entries],
                         [("accrual", "101"), ("redemption", "-210"), ("expiry", "0")])
        self.assertEqual(entries[0]["sourcePayload"]["branchSourceId"], "641454")
        self.assertEqual(entries[2]["sourcePayload"]["originalOperationId"], "11")
        self.assertNotIn(self.source_phone, json.dumps(row))

    def test_balance_math_never_supplies_a_missing_opening_anchor(self):
        result = self.inspect()
        self.assertEqual(list(source_packet_rows(result)), [])
        self.assertEqual(result.summary["blocked_by_cause"]["missing_verified_opening_and_closing_anchors"], 1)
        self.anchor["openingBalanceMinor"] = 0
        self.save_anchors()
        result = self.inspect(anchors_path=self.anchor_path)
        self.assertEqual(result.summary["blocked_by_cause"]["balance_mismatch"], 1)

    def test_rejects_duplicate_operation_and_subminor_source_amount(self):
        self.save(self.history_path, self.history + [self.history[0]], lines=True)
        with self.assertRaises(ValueError):
            self.inspect()
        self.history[0]["amount"] = 1.001
        self.save(self.history_path, self.history, lines=True)
        with self.assertRaises(ValueError):
            self.inspect()

    def test_mismatched_direct_card_capture_prevents_packet(self):
        self.capture["responseSha256"] = "a" * 64
        self.save_captures()
        with self.assertRaises(ValueError):
            self.inspect(captures_path=self.capture_path)

    def test_direct_card_endpoint_object_also_supplies_stable_owner(self):
        self.save("tables/641454/records.jsonl.gz", [], lines=True)
        self.save("closed.json", self.close_proof["data"][0])
        digest = sha256(self.root / "closed.json")
        self.capture["responseSha256"] = digest
        self.anchor["closingEvidenceSha256"] = digest
        self.save_captures()
        self.save_anchors()
        result = self.inspect(captures_path=self.capture_path, anchors_path=self.anchor_path)
        row, = source_packet_rows(result)
        self.assertEqual(row["data"]["ownerKeys"], [{"branchSourceId": "641454", "clientSourceId": "601"}])

    def test_mismatched_balance_evidence_file_prevents_packet(self):
        self.save("opened.json", {"card": "101", "balance": 0})
        with self.assertRaises(ValueError):
            self.inspect(anchors_path=self.anchor_path)

    def test_cutover_uses_latest_capture_without_fabricated_opening(self):
        self.close_proof["data"][0]["balance"] = -20.15
        self.save("closed.json", self.close_proof)
        self.capture["responseSha256"] = sha256(self.root / "closed.json")
        self.save_captures()
        result = self.inspect(cutover_coverage_path=self.coverage_path, captures_path=self.capture_path)
        row, = source_packet_rows(result)
        data = row["data"]
        self.assertNotIn("openingBalanceMinor", data)
        self.assertNotIn("openingCapturedAt", data["sourcePayload"])
        self.assertEqual(data["sourcePayload"]["balanceMethod"], "cutover_reconciliation")
        self.assertEqual(data["reportedBalanceMinor"], "-2015")
        self.assertEqual(data["sourcePayload"]["historyEvidence"], self.coverage["historySha256"])
        self.assertEqual(len(data["entries"]), 3)
        self.assertEqual(result.summary["balance"]["cutover_difference_required"], 1)

    def test_cutover_requires_aligned_history_and_corroborated_owner(self):
        self.coverage["completeThrough"] = "2026-11-12T09:59:00+04:00"
        self.save(self.coverage_path.name, self.coverage)
        result = self.inspect(cutover_coverage_path=self.coverage_path, captures_path=self.capture_path)
        self.assertEqual(result.summary["blocked_by_cause"]["cutover_after_history_coverage"], 1)
        self.coverage["completeThrough"] = "2026-11-12T10:01:00+04:00"
        self.save(self.coverage_path.name, self.coverage)
        self.capture["clientSourceId"] = "777"
        self.capture["route"] = "/api/v1/loyalty/client_cards/777"
        self.save_captures()
        result = self.inspect(cutover_coverage_path=self.coverage_path, captures_path=self.capture_path)
        self.assertEqual(result.summary["blocked_by_cause"]["uncorroborated_cutover_owner"], 1)

    def test_cli_aggregate_only_and_exclusive_private_output(self):
        rows = self.root / "candidate.json"
        args = ["preflight", str(self.root), "--anchors", str(self.anchor_path),
                "--client-card-captures", str(self.capture_path), "--write-candidates", str(rows)]
        with patch("scripts.migration.yclients.preflight_yclients_bonus.preflight", side_effect=lambda *a, **kw:
                   preflight(*a, **kw, branches=(self.branch,))), patch("sys.argv", args):
            with redirect_stdout(output := StringIO()):
                self.assertEqual(main(), 0)
            self.assertEqual(stat.S_IMODE(rows.stat().st_mode), 0o600)
            self.assertNotIn(self.card_number, output.getvalue())
            self.assertNotIn(self.source_phone, output.getvalue())
            before = rows.read_bytes()
            with redirect_stderr(StringIO()):
                self.assertEqual(main(), 1)
            self.assertEqual(rows.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
