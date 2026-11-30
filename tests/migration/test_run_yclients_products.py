"""No-network runner checks for reviewed product packets and exact WF-27 replay."""
from __future__ import annotations

from copy import deepcopy
import hashlib
import io
import json
from pathlib import Path
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/migration"))
from scripts.migration.yclients import prepare_yclients_products as prepared
from scripts.migration.yclients import run_yclients_products as runner


def sha(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


def private_write(path: Path, body: bytes) -> None:
    path.write_bytes(body)
    path.chmod(0o600)


def native(record_id: str, values: dict) -> dict:
    return {"id": record_id,
            "values": {key: value if isinstance(value, list) else [value]
                       for key, value in values.items()}}


class FakeCRM:
    def __init__(self, backup: Path, state: Path) -> None:
        self.backup_path, self.state_path = backup, state
        self.network_id = prepared.NETWORK_ID
        self.tenant = "710247"
        self.retail: list[dict] = []
        self.links = [native("10", {"network_id": self.network_id,
                                    "source_system": "yclients", "source_tenant": "catalog",
                                    "entity_kind": "branches", "external_id": self.tenant,
                                    "target_module": "branches", "target_record_id": "1234"})]
        self.receipts: dict[str, dict] = {}
        self.calls: list[tuple[str, str, dict]] = []
        self.uploads: list[tuple[str, str]] = []
        self.backups = 0
        self.fail_before_receipt_once = False
        self.fail_after_receipt_once = False
        self.mutate_price = False
        self.preview_issues = False
        self.concurrent_remaining: dict[str, int] = {}
        self.snapshot_calls = 0
        self.last_concurrent_snapshot_count: int | None = None

    def actor_id(self) -> str:
        return "7"

    def snapshot(self, network_id: str) -> dict:
        assert network_id == self.network_id
        self.snapshot_calls += 1
        return deepcopy({
            "networks": [native(network_id, {"code": runner.WORKING_NETWORK_CODE,
                                             "active": True})],
            "branches": [native("1234", {"network_id": network_id,
                                         "code": f"YC-{self.tenant}", "active": True})],
            "retail_items": self.retail, "external_ids": self.links,
        })

    def backup(self) -> str:
        self.backups += 1
        return str(self.backup_path)

    def upload(self, body: bytes, name: str) -> tuple[str, str]:
        self.uploads.append((name, sha(body)))
        return str(900 + len(self.uploads)), sha(body)

    def receipt(self, network_id: str, key: str) -> dict | None:
        assert network_id == self.network_id
        return deepcopy(self.receipts.get(key))

    def command(self, code: str, key: str, request: dict) -> dict:
        saved = json.loads(self.state_path.read_text())
        envelopes = [entry[phase]["envelope"] for entry in saved["packets"].values()
                     for phase in ("preview", "apply") if phase in entry]
        assert {"code": code, "operationKey": key, "request": request,
                "requestHash": runner.digest({"code": code, "request": request})} in envelopes
        self.calls.append((code, key, deepcopy(request)))
        if self.last_concurrent_snapshot_count is not None:
            assert self.snapshot_calls > self.last_concurrent_snapshot_count
            self.last_concurrent_snapshot_count = None
        if self.concurrent_remaining.get(request["mode"], 0):
            self.concurrent_remaining[request["mode"]] -= 1
            self.last_concurrent_snapshot_count = self.snapshot_calls
            receipt = {"operationKey": key, "actorId": "7", "command": code,
                       "requestHash": runner.digest({"code": code, "request": request}),
                       "status": 409, "response": {"ok": False,
                                                     "error": {"code": "CONCURRENT_UPDATE"}}}
            self.receipts[key] = receipt
            return receipt["response"]
        count = len(request["records"])
        if request["mode"] == "preview":
            result = {"issues": [{"code": "TEST_COLLISION"}] if self.preview_issues else [],
                      "counts": {"retail_items": count},
                      "skipped": sum(any(runner._value(link, "external_id") == row["externalId"]
                                         for link in self.links)
                                     for row in request["records"]),
                      "previewHash": "a" * 64}
        else:
            assert request["mode"] == "apply" and request["previewHash"] == "a" * 64
            if self.fail_before_receipt_once:
                self.fail_before_receipt_once = False
                raise TimeoutError("simulated unknown before commit")
            inserted = 0
            for row in request["records"]:
                if any(runner._value(link, "external_id") == row["externalId"]
                       for link in self.links):
                    continue
                inserted += 1
                record_id = str(2000 + len(self.retail))
                data = deepcopy(row["data"])
                if self.mutate_price:
                    data["price_minor"] = "999"
                self.retail.append(native(record_id, {"network_id": self.network_id,
                                                      **data}))
                self.links.append(native(str(3000 + len(self.links)), {
                    "network_id": self.network_id, "source_system": "yclients",
                    "source_tenant": self.tenant, "entity_kind": "retail_items",
                    "external_id": row["externalId"], "target_module": "retail_items",
                    "target_record_id": record_id}))
            result = {"issues": [], "counts": {"retail_items": count},
                      "inserted": inserted, "skipped": count - inserted,
                      "previewHash": request["previewHash"]}
        receipt = {"operationKey": key, "actorId": "7", "command": code,
                   "requestHash": runner.digest({"code": code, "request": request}),
                   "status": 200, "response": {"ok": True, "result": result}}
        self.receipts[key] = receipt
        if request["mode"] == "apply" and self.fail_after_receipt_once:
            self.fail_after_receipt_once = False
            raise TimeoutError("simulated unknown after commit")
        return receipt["response"]


class ProductRunnerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        root_patch = patch.object(runner, "ROOT", self.root)
        root_patch.start()
        self.addCleanup(root_patch.stop)
        restore_patch = patch.object(runner.subprocess, "run", return_value=subprocess.CompletedProcess(
            args=["pg_restore", "--list"], returncode=0))
        self.restore = restore_patch.start()
        self.addCleanup(restore_patch.stop)
        self.packet_dir = self.root / "packets"
        self.packet_dir.mkdir(mode=0o700)
        self.source = self.root / "source.xls"
        self.source.write_bytes(b"synthetic pinned XLS bytes")
        self.source_sha = sha(self.source.read_bytes())
        self.manifest_path = self.packet_dir / "manifest.json"
        self.state_path = self.packet_dir / "run-ledger.json"
        self.backup = self.root / ".runtime/backups/20260926T100000Z"
        self.backup.mkdir(parents=True, mode=0o700)
        private_write(self.backup / "database.dump", b"synthetic restorable database")
        private_archive = self.backup / "runtime-private.tar.gz"
        with tarfile.open(private_archive, "w:gz") as archive:
            item = tarfile.TarInfo("environment.json")
            item.size = 2
            archive.addfile(item, io.BytesIO(b"{}"))
        private_archive.chmod(0o600)
        self.records, provenance = [], []
        for excel_row, source_id, name, price in ((2, "101", "Synthetic A", 12.34),
                                                  (3, "102", "Synthetic B", 0.0)):
            values = ["" for _ in prepared.HEADERS]
            types = [0 for _ in prepared.HEADERS]
            values[2], types[2] = float(source_id), 2
            values[3], types[3] = name, 1
            values[7], types[7] = price, 2
            price_minor = str(int(price * 100))
            self.records.append({"module": "retail_items", "externalId": source_id,
                                 "data": {"code": f"YC-710247-PRODUCT-{source_id}",
                                          "name": name, "price_minor": price_minor,
                                          "branch_ids": ["1234"], "active": False}})
            provenance.append({"excelRow": excel_row,
                               "sourceFileSha256": self.source_sha,
                               "sourceProductId": source_id,
                               "sourceRowSha256": runner.digest({"values": values,
                                                                 "cellTypes": types}),
                               "fields": dict(zip(prepared.HEADERS, values)),
                               "cellTypes": types})
        row_body = b"".join(prepared.json_bytes(row) + b"\n" for row in provenance)
        private_write(self.packet_dir / "row-manifest.jsonl", row_body)
        infos = []
        for index, row in enumerate(self.records, 1):
            name = f"products-{index:03}.json"
            body = prepared.json_bytes([row]) + b"\n"
            private_write(self.packet_dir / name, body)
            infos.append({"name": name, "sha256": sha(body), "bytes": len(body),
                          "rows": 1, "priceTotalMinor": row["data"]["price_minor"]})
        self.manifest = {"format": prepared.PACKET_FORMAT, "mode": "offline_review_only",
                         "sourceSystem": "yclients", "sourceTenant": "710247",
                         "sourceFileSha256": self.source_sha,
                         "snapshotSha256": "a" * 64,
                         "networkId": prepared.NETWORK_ID, "targetBranchId": "1234",
                         "mappingVersion": prepared.MAPPING_VERSION,
                         "sourceRowCount": 2, "priceTotalMinor": "1234",
                         "rowManifest": {"name": "row-manifest.jsonl",
                                         "sha256": sha(row_body), "rows": 2,
                                         "sourceHeaders": list(prepared.HEADERS)},
                         "packets": infos}
        private_write(self.manifest_path, prepared.json_bytes(self.manifest) + b"\n")
        self.manifest_sha = sha(self.manifest_path.read_bytes())
        self.crm = FakeCRM(self.backup, self.state_path)

    def run_it(self, apply: bool = False) -> dict:
        return runner.run(self.manifest_path, self.source, self.state_path,
                          apply=apply, adapter=self.crm,
                          manifest_sha256=self.manifest_sha,
                          source_sha256=self.source_sha,
                          packet_rows=(1, 1), price_total_minor=1234)

    def switch_tenant(self, tenant: str) -> None:
        self.crm.tenant = tenant
        self.crm.links[0]["values"]["external_id"] = [tenant]
        self.manifest["sourceTenant"] = tenant
        self.manifest["mappingVersion"] = f"yclients-products-{tenant}-20260926-v1"
        for index, row in enumerate(self.records, 1):
            row["data"]["code"] = f"YC-{tenant}-PRODUCT-{row['externalId']}"
            body = prepared.json_bytes([row]) + b"\n"
            private_write(self.packet_dir / f"products-{index:03}.json", body)
            self.manifest["packets"][index - 1]["sha256"] = sha(body)
            self.manifest["packets"][index - 1]["bytes"] = len(body)
        private_write(self.manifest_path, prepared.json_bytes(self.manifest) + b"\n")
        self.manifest_sha = sha(self.manifest_path.read_bytes())

    def test_other_confirmed_tenant_uses_own_branch_and_durable_keys(self) -> None:
        self.switch_tenant("705004")
        inspected = self.run_it()
        self.assertEqual(inspected["sourceTenant"], "705004")
        self.assertEqual(inspected["alreadyMappedExactRows"], 0)
        applied = self.run_it(apply=True)
        self.assertEqual(applied["verifiedRows"], 2)
        self.assertEqual(self.crm.uploads[0][0], "yclients-products-705004.xls")
        self.assertTrue(all(call[2]["sourceTenant"] == "705004" and
                            ":705004:" in call[1] for call in self.crm.calls))
        self.assertEqual(self.run_it()["alreadyMappedExactRows"], 2)

    def test_unknown_tenant_and_wrong_branch_fail_before_crm_calls(self) -> None:
        self.switch_tenant("999999")
        with self.assertRaisesRegex(ValueError, "PRODUCT_MANIFEST_CONTEXT_INVALID"):
            self.run_it()
        self.assertEqual(self.crm.snapshot_calls, 0)
        self.switch_tenant("641454")
        self.crm.tenant = "705004"
        with self.assertRaisesRegex(ValueError, "WORKING_BRANCH_INVALID"):
            self.run_it()

    def test_inspect_is_read_only_and_checks_live_natural_collisions(self) -> None:
        report = self.run_it()
        self.assertEqual(report["mode"], "inspect")
        self.assertEqual(report["plannedRows"], 2)
        self.assertEqual(report["alreadyMappedExactRows"], 0)
        self.assertFalse(self.state_path.exists())
        self.assertEqual(self.crm.calls, [])
        self.assertEqual(self.crm.uploads, [])
        self.assertEqual(self.crm.backups, 0)
        self.crm.retail.append(native("9999", {"network_id": prepared.NETWORK_ID,
                                                **self.records[0]["data"]}))
        with self.assertRaisesRegex(ValueError, "PRODUCT_NATURAL_CODE_COLLISION"):
            self.run_it()

    def test_full_apply_journals_then_verifies_two_packets_and_resume(self) -> None:
        result = self.run_it(apply=True)
        self.assertEqual(result["verifiedRows"], 2)
        self.assertEqual([call[2]["mode"] for call in self.crm.calls],
                         ["preview", "apply", "preview", "apply"])
        self.assertEqual(len(self.crm.uploads), 3)
        self.assertEqual(self.crm.backups, 1)
        self.assertEqual(stat.S_IMODE(self.state_path.stat().st_mode), 0o600)
        state = json.loads(self.state_path.read_text())
        self.assertEqual(len(state["packets"]), 2)
        self.assertTrue(all(entry["verified"] for entry in state["packets"].values()))
        self.assertTrue(all(entry["preview"]["attempts"] == 1 and
                            entry["apply"]["attempts"] == 1
                            for entry in state["packets"].values()))
        result = self.run_it(apply=True)
        self.assertEqual(result["verifiedRows"], 2)
        self.assertEqual(len(self.crm.calls), 4)
        self.assertEqual(len(self.crm.uploads), 3)
        self.assertEqual(self.crm.backups, 1)

    def test_unknown_result_replays_only_exact_saved_key_and_body(self) -> None:
        self.crm.fail_before_receipt_once = True
        with self.assertRaisesRegex(RuntimeError, "COMMAND_OUTCOME_UNKNOWN"):
            self.run_it(apply=True)
        first_apply = self.crm.calls[-1]
        state = json.loads(self.state_path.read_text())
        saved = state["packets"]["products-001.json"]["apply"]["envelope"]
        self.assertEqual((first_apply[0], first_apply[1], first_apply[2]),
                         (saved["code"], saved["operationKey"], saved["request"]))
        self.assertEqual(self.run_it(apply=True)["verifiedRows"], 2)
        matching = [call for call in self.crm.calls if call[1] == first_apply[1]]
        self.assertEqual(matching, [first_apply, first_apply])
        self.assertEqual(len(self.crm.uploads), 3)

    def test_unknown_after_commit_uses_durable_receipt_without_resubmission(self) -> None:
        self.crm.fail_after_receipt_once = True
        with self.assertRaisesRegex(RuntimeError, "COMMAND_OUTCOME_UNKNOWN"):
            self.run_it(apply=True)
        calls_before = len(self.crm.calls)
        self.assertEqual(self.run_it(apply=True)["verifiedRows"], 2)
        self.assertEqual(len(self.crm.calls), calls_before + 2)  # second packet only

    def test_concurrent_update_rechecks_live_then_replays_exact_envelope_once(self) -> None:
        self.crm.concurrent_remaining = {"preview": 1, "apply": 1}
        self.assertEqual(self.run_it(apply=True)["verifiedRows"], 2)
        modes = [call[2]["mode"] for call in self.crm.calls]
        self.assertEqual(modes, ["preview", "preview", "apply", "apply",
                                 "preview", "apply"])
        self.assertEqual(self.crm.calls[0], self.crm.calls[1])
        self.assertEqual(self.crm.calls[2], self.crm.calls[3])
        state = json.loads(self.state_path.read_text())
        first = state["packets"]["products-001.json"]
        self.assertEqual(first["preview"]["concurrentUpdateRetries"], 1)
        self.assertEqual(first["apply"]["concurrentUpdateRetries"], 1)
        self.assertEqual(first["preview"]["attempts"], 2)
        self.assertEqual(first["apply"]["attempts"], 2)

    def test_repeated_concurrent_update_stops_without_new_key_or_third_post(self) -> None:
        self.crm.concurrent_remaining = {"preview": 2}
        with self.assertRaisesRegex(ValueError, "WF27_CONCURRENT_UPDATE_REVIEW_REQUIRED"):
            self.run_it(apply=True)
        self.assertEqual(len(self.crm.calls), 2)
        self.assertEqual(self.crm.calls[0], self.crm.calls[1])
        with self.assertRaisesRegex(ValueError, "WF27_CONCURRENT_UPDATE_REVIEW_REQUIRED"):
            self.run_it(apply=True)
        self.assertEqual(len(self.crm.calls), 2)

    def test_backup_location_privacy_restore_list_and_nonempty_tar_are_required(self) -> None:
        reference, hashes = runner.verify_backup(str(self.backup))
        self.assertEqual(reference, str(self.backup.resolve()))
        self.assertEqual(set(hashes), {"database.dump", "runtime-private.tar.gz"})
        self.restore.assert_called_once()
        with self.assertRaisesRegex(ValueError, "BACKUP_REFERENCE_INVALID"):
            runner.verify_backup(str(self.root))
        archive = self.backup / "runtime-private.tar.gz"
        archive.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "PRIVATE_FILE_REQUIRED"):
            runner.verify_backup(str(self.backup))
        archive.chmod(0o600)
        with tarfile.open(archive, "w:gz"):
            pass
        archive.chmod(0o600)
        with self.assertRaisesRegex(ValueError, "BACKUP_ARCHIVE_EMPTY"):
            runner.verify_backup(str(self.backup))
        self.restore.side_effect = subprocess.CalledProcessError(1, "pg_restore")
        with self.assertRaisesRegex(ValueError, "BACKUP_DATABASE_INVALID"):
            runner.verify_backup(str(self.backup))

    def test_reviewed_bytes_preview_and_native_readback_fail_closed(self) -> None:
        with self.assertRaisesRegex(ValueError, "REVIEWED_MANIFEST_SHA256_MISMATCH"):
            runner.load_bundle(self.manifest_path, self.source,
                               manifest_sha256="0" * 64,
                               source_sha256=self.source_sha,
                               packet_rows=(1, 1), price_total_minor=1234)
        self.crm.preview_issues = True
        with self.assertRaisesRegex(ValueError, "WF27_PRODUCT_PREVIEW_NOT_CLEAN"):
            self.run_it(apply=True)
        self.assertFalse(any(call[2]["mode"] == "apply" for call in self.crm.calls))

    def test_native_field_mismatch_does_not_mark_verified(self) -> None:
        self.crm.mutate_price = True
        with self.assertRaisesRegex(ValueError, "PRODUCT_EXTERNAL_ID_COLLISION"):
            self.run_it(apply=True)
        state = json.loads(self.state_path.read_text())
        self.assertFalse(state["packets"]["products-001.json"].get("verified", False))

    def test_verified_ledger_cannot_hide_changed_command_body(self) -> None:
        self.run_it(apply=True)
        state = json.loads(self.state_path.read_text())
        state["packets"]["products-001.json"]["apply"]["envelope"]["request"][
            "records"][0]["data"]["name"] = "Changed after apply"
        private_write(self.state_path, prepared.json_bytes(state) + b"\n")
        with self.assertRaisesRegex(ValueError, "SAVED_PRODUCT_COMMAND_ENVELOPE_DRIFT"):
            self.run_it(apply=True)

    def test_unledgered_exact_mapping_is_not_silently_adopted(self) -> None:
        item = self.records[0]
        self.crm.retail.append(native("2000", {"network_id": prepared.NETWORK_ID,
                                                **item["data"]}))
        self.crm.links.append(native("3000", {"network_id": prepared.NETWORK_ID,
                                               "source_system": "yclients",
                                               "source_tenant": "710247",
                                               "entity_kind": "retail_items",
                                               "external_id": item["externalId"],
                                               "target_module": "retail_items",
                                               "target_record_id": "2000"}))
        with self.assertRaisesRegex(ValueError, "UNLEDGERED_PRODUCT_MAPPINGS_PRESENT"):
            self.run_it(apply=True)
        self.assertFalse(self.state_path.exists())


if __name__ == "__main__":
    unittest.main()
