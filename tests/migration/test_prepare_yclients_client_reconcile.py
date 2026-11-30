"""Offline source-proof and packet-boundary tests; no CRM or provider calls."""
from __future__ import annotations

from dataclasses import replace
import hashlib
import json
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "migration"))
from scripts.migration.yclients import prepare_yclients_client_reconcile as prep  # noqa: E402
from scripts.migration.yclients.stage_legacy_xls import CLIENT_FIELDS, parse_clients  # noqa: E402


def dump(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":")).encode() + b"\n"


class Fixture:
    tenant = "641454"
    branch = "123"
    network = "456"

    def __init__(self, base: Path):
        self.base = base
        self.plan_path = base / "offline-plan.jsonl"
        self.snapshot_path = base / "crm-snapshot.json"
        self.revisions_path = base / "crm-client-revisions.json"
        self.source_root = base / "sources"
        self.output = base / "output"
        self.xls_path = self.source_root / self.tenant / "clients.xls"
        self.xls_path.parent.mkdir(parents=True)
        self.xls_path.write_bytes(b"synthetic-biff-fixture")
        self.xls_sha = hashlib.sha256(self.xls_path.read_bytes()).hexdigest()
        self.rows = [
            self.cells("Иванов", "Иван", 79990000001),
            self.cells("Петров", "Петр", 79990000002),
            self.cells("Сидоров", "Сергей", 79990000003),
            self.cells("Сидоров", "Иван", 79990000003),
            self.cells("Тест1", "Мария", 79990000004),
            self.cells("Без", "Контакта", None),
        ]
        self.staged = parse_clients(self.rows, self.xls_sha, self.tenant)
        stage_dir = self.xls_path.parent / "stage"
        stage_dir.mkdir()
        self.stage_path = stage_dir / f"clients-{self.xls_sha}.jsonl"
        self.stage_path.write_bytes(b"".join(dump(row) for row in self.staged))
        statuses = ("match_existing_exact", "create_singleton",
                    "repeated_source_contact", "repeated_source_contact",
                    "create_singleton", "needs_contact")
        self.plan = []
        for row, status in zip(self.staged, statuses):
            full_name, tokens, contact = prep._source_identity(row["fields"])
            self.plan.append({
                "branchId": self.branch, "candidateClientId": "10" if status ==
                "match_existing_exact" else None, "contact": contact,
                "excelRow": row["excelRow"], "fullName": full_name,
                "nameTokens": tokens, "sourceContentHash": row["contentHash"],
                "sourceFileSha256": self.xls_sha, "sourceKey": row["sourceKey"],
                "sourceTenant": self.tenant, "status": status,
            })
        self.plan_path.write_bytes(b"".join(dump(row) for row in self.plan))
        self.snapshot = {
            "format": "epilaniya.amocrm-reconciliation-snapshot.v1",
            "networkId": self.network, "atomic": False,
            "branches": [{"id": self.branch, "code": f"YC-{self.tenant}",
                          "active": True}],
            "clients": [{"id": "10", "fullName": "Иванов Иван", "active": True,
                         "mergedIntoId": None}],
            "clientContacts": [{"id": "11", "clientId": "10", "kind": "phone",
                                "normalizedValue": "+79990000001", "active": True}],
        }
        self.revisions = {"networkId": self.network, "revisions": {"10": 7}}
        self.snapshot_path.write_bytes(dump(self.snapshot))
        self.revisions_path.write_bytes(dump(self.revisions))
        self.spec = self.new_spec()

    @staticmethod
    def cells(last: str, first: str, number: int | None) -> list[object]:
        fields: dict[str, object] = dict.fromkeys(CLIENT_FIELDS)
        fields.update({"last_name": last, "first_name": first, "phone": number})
        return [fields[key] for key in CLIENT_FIELDS]

    def new_spec(self) -> prep.Spec:
        return prep.Spec(
            network_id=self.network,
            plan_sha256=hashlib.sha256(self.plan_path.read_bytes()).hexdigest(),
            snapshot_sha256=hashlib.sha256(self.snapshot_path.read_bytes()).hexdigest(),
            revisions_sha256=hashlib.sha256(self.revisions_path.read_bytes()).hexdigest(),
            source_pins={self.tenant: (self.xls_sha, len(self.rows))},
            expected_statuses={"match_existing_exact": 1, "create_singleton": 2,
                               "repeated_source_contact": 2, "needs_contact": 1},
        )

    def run(self, *, spec: prep.Spec | None = None, output: Path | None = None) -> dict:
        with patch.object(prep, "load_pinned_xls_rows", return_value=self.rows):
            return prep.prepare(self.plan_path, self.snapshot_path,
                                self.revisions_path, self.source_root,
                                output or self.output, spec=spec or self.spec)


class PrepareClientReconcileTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.fixture = Fixture(Path(self.temp.name))

    def test_generates_only_helper_compatible_packets_with_exact_link_revision(self) -> None:
        result = self.fixture.run()
        self.assertEqual((result["sourceRows"], result["candidateRows"],
                          result["blockedRows"], result["readyRows"],
                          result["nameReviewRows"]), (6, 3, 3, 2, 1))
        root = self.fixture.output
        manifest_raw = (root / "manifest.json").read_bytes()
        manifest = json.loads(manifest_raw)
        self.assertEqual(result["manifestSha256"], hashlib.sha256(manifest_raw).hexdigest())
        self.assertFalse(manifest["liveApplyAuthorized"])
        self.assertFalse(manifest["snapshotAtomic"])
        self.assertEqual(len(manifest["provenance"]["sourceFieldNames"]), 20)
        packets = manifest["tenants"][self.fixture.tenant]["packets"]
        self.assertEqual(len(packets), 1)
        packet_raw = (root / packets[0]["name"]).read_bytes()
        self.assertEqual(packets[0]["sha256"], hashlib.sha256(packet_raw).hexdigest())
        self.assertLess(len(packet_raw), 1024 * 1024)
        rows = json.loads(packet_raw)
        self.assertEqual(len(rows), 2)
        self.assertEqual({row["data"]["decision"] for row in rows}, {"link", "create"})
        link = next(row for row in rows if row["data"]["decision"] == "link")
        create = next(row for row in rows if row["data"]["decision"] == "create")
        self.assertEqual((link["data"]["target_client_id"],
                          link["data"]["expected_revision"]), ("10", 7))
        self.assertNotIn("target_client_id", create["data"])
        self.assertEqual(link["data"]["content_hash"], self.fixture.staged[0]["contentHash"])
        self.assertEqual(link["externalId"], self.fixture.staged[0]["sourceKey"])
        review = [json.loads(line) for line in
                  (root / "review-manifest.jsonl").read_bytes().splitlines()]
        self.assertEqual(len(review), 1)
        self.assertEqual(review[0]["reviewReason"], "digit_name")
        self.assertIsNone(review[0]["packet"])
        all_provenance = [json.loads(line) for line in
                          (root / "row-provenance.jsonl").read_bytes().splitlines()]
        self.assertEqual(sum(row["packet"] is None for row in all_provenance), 4)
        self.assertEqual(stat.S_IMODE(root.stat().st_mode), 0o700)
        self.assertTrue(all(stat.S_IMODE(path.stat().st_mode) == 0o700 for path in
                            root.rglob("*") if path.is_dir()))
        self.assertTrue(all(stat.S_IMODE(path.stat().st_mode) == 0o600 for path in
                            root.rglob("*") if path.is_file()))

    def test_tampered_xls_fails_before_any_output(self) -> None:
        self.fixture.xls_path.write_bytes(b"tampered-biff-fixture")
        with self.assertRaisesRegex(ValueError, "SOURCE_XLS_SHA256_MISMATCH"):
            self.fixture.run()
        self.assertFalse(self.fixture.output.exists())

    def test_staging_tamper_fails_against_reparsed_xls(self) -> None:
        changed = [dict(row) for row in self.fixture.staged]
        changed[0] = {**changed[0], "fields": {**changed[0]["fields"], "categories": "tampered"}}
        self.fixture.stage_path.write_bytes(b"".join(dump(row) for row in changed))
        with self.assertRaisesRegex(ValueError, "SOURCE_STAGE_XLS_MISMATCH"):
            self.fixture.run()

    def test_plan_sha_and_reclassified_decision_are_both_checked(self) -> None:
        plan = [dict(row) for row in self.fixture.plan]
        plan[0]["status"] = "create_singleton"
        plan[0]["candidateClientId"] = None
        self.fixture.plan_path.write_bytes(b"".join(dump(row) for row in plan))
        with self.assertRaisesRegex(ValueError, "PLAN_SHA256_MISMATCH"):
            self.fixture.run()
        with self.assertRaisesRegex(ValueError, "PLAN_CLASSIFICATION_MISMATCH"):
            self.fixture.run(spec=self.fixture.new_spec())

    def test_source_row_and_key_cannot_be_repointed(self) -> None:
        for field, value in (("excelRow", 77), ("sourceKey", "0" * 64)):
            with self.subTest(field=field):
                plan = [dict(row) for row in self.fixture.plan]
                plan[0][field] = value
                self.fixture.plan_path.write_bytes(b"".join(dump(row) for row in plan))
                with self.assertRaisesRegex(ValueError, "PLAN_SOURCE_(ROW_MISMATCH|KEY_INVALID)"):
                    self.fixture.run(spec=self.fixture.new_spec(),
                                     output=self.fixture.base / f"out-{field}")
                self.fixture.plan_path.write_bytes(b"".join(dump(row) for row in self.fixture.plan))

    def test_revision_file_hash_and_complete_positive_revisions_are_checked(self) -> None:
        self.fixture.revisions_path.write_bytes(dump({"networkId": self.fixture.network,
                                                      "revisions": {"10": 8}}))
        with self.assertRaisesRegex(ValueError, "REVISIONS_SHA256_MISMATCH"):
            self.fixture.run()
        self.fixture.revisions_path.write_bytes(dump({"networkId": self.fixture.network,
                                                      "revisions": {}}))
        with self.assertRaisesRegex(ValueError, "CRM_REVISIONS_INVALID"):
            self.fixture.run(spec=self.fixture.new_spec())

    def test_snapshot_name_tamper_is_caught_even_with_updated_hash(self) -> None:
        snapshot = dict(self.fixture.snapshot)
        snapshot["clients"] = [{**snapshot["clients"][0], "fullName": "Другой Клиент"}]
        self.fixture.snapshot_path.write_bytes(dump(snapshot))
        with self.assertRaisesRegex(ValueError, "SNAPSHOT_SHA256_MISMATCH"):
            self.fixture.run()
        with self.assertRaisesRegex(ValueError, "PLAN_CLASSIFICATION_MISMATCH"):
            self.fixture.run(spec=self.fixture.new_spec())

    def test_packet_row_and_native_byte_limits(self) -> None:
        records = [{"module": "yclients_client_links", "externalId": str(i),
                    "data": {"full_name": "Тест Клиент"}} for i in range(105)]
        packets = prep.packet_batches(records)
        self.assertEqual([len(json.loads(packet)) for packet in packets], [100, 5])
        self.assertTrue(all(len(packet) < 1024 * 1024 for packet in packets))
        records[0]["data"]["full_name"] = "X" * prep.MAX_PACKET_BYTES
        with self.assertRaisesRegex(ValueError, "CLIENT_ROW_EXCEEDS_PACKET_LIMIT"):
            prep.packet_batches(records)


if __name__ == "__main__":
    unittest.main()
