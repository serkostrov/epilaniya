"""No-network checks of pinned visit packets and exact WF-27 replay."""
from __future__ import annotations

from copy import deepcopy
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.migration.yclients import run_yclients_multibranch_visits as runner


def private_write(path: Path, body: bytes) -> None:
    path.write_bytes(body)
    path.chmod(0o600)


def native(record_id: str, values: dict) -> dict:
    return {"id": record_id,
            "values": {key: [json.dumps(value, ensure_ascii=False, sort_keys=True)]
                       if isinstance(value, (list, dict)) else [value]
                       for key, value in values.items() if value is not None and value != ""}}


class FakeCRM:
    def __init__(self, state_path: Path, backup_path: Path) -> None:
        self.state_path, self.backup_path = state_path, backup_path
        self.visits: list[dict] = []
        self.links = [native("10", {"network_id": runner.NETWORK_ID,
                                    "source_system": "yclients",
                                    "source_tenant": runner.CATALOG_TENANT,
                                    "entity_kind": "branches", "external_id": "1039752",
                                    "target_module": "branches",
                                    "target_record_id": runner.BRANCHES["1039752"]})]
        self.receipts: dict[str, dict] = {}
        self.calls: list[tuple[str, str, dict]] = []
        self.uploads = 0
        self.backups = 0
        self.fail_before_receipt_once = False
        self.fail_after_receipt_once = False

    def actor_id(self) -> str:
        return "7"

    def snapshot(self, network_id: str) -> dict:
        assert network_id == runner.NETWORK_ID
        return deepcopy({"networks": [native(network_id, {"code": runner.NETWORK_CODE,
                                                         "active": True})],
                         "branches": [native(runner.BRANCHES["1039752"],
                                             {"network_id": network_id,
                                              "code": "YC-1039752", "active": True})],
                         "external_ids": self.links, "legacy_visits": self.visits,
                         **{handle: [] for handle in runner.FACTS}})

    def backup(self) -> str:
        self.backups += 1
        return str(self.backup_path)

    def upload(self, body: bytes, name: str) -> tuple[str, str]:
        self.uploads += 1
        return str(900 + self.uploads), runner.sha(body)

    def receipt(self, network_id: str, key: str) -> dict | None:
        assert network_id == runner.NETWORK_ID
        return deepcopy(self.receipts.get(key))

    def command(self, code: str, key: str, request: dict) -> dict:
        # Every call must already be recoverable from the private ledger.
        saved = json.loads(self.state_path.read_bytes())
        envelopes = [entry[phase]["envelope"] for entry in saved["packets"].values()
                     for phase in ("preview", "apply") if phase in entry]
        assert runner.envelope(key, request) in envelopes
        assert code == "WF-27" and request["networkId"] == runner.NETWORK_ID
        assert request["sourceTenant"] == "1039752"
        assert {row["module"] for row in request["records"]} == {"legacy_visits"}
        self.calls.append((code, key, deepcopy(request)))
        if request["mode"] == "apply" and self.fail_before_receipt_once:
            self.fail_before_receipt_once = False
            raise TimeoutError("unknown before commit")
        count = len(request["records"])
        skipped = sum(any(runner._value(link, "external_id") == row["externalId"]
                          for link in self.links) for row in request["records"])
        if request["mode"] == "preview":
            result = {"issues": [], "counts": {"legacy_visits": count},
                      "skipped": skipped, "previewHash": "a" * 64}
        else:
            assert request["mode"] == "apply"
            assert request["previewHash"] == "a" * 64
            for row in request["records"]:
                if any(runner._value(link, "external_id") == row["externalId"]
                       for link in self.links):
                    continue
                record_id = str(2000 + len(self.visits))
                self.visits.append(native(record_id, {"network_id": runner.NETWORK_ID,
                                                      **row["data"]}))
                self.links.append(native(str(3000 + len(self.links)), {
                    "network_id": runner.NETWORK_ID, "source_system": "yclients",
                    "source_tenant": "1039752", "entity_kind": "legacy_visits",
                    "external_id": row["externalId"], "target_module": "legacy_visits",
                    "target_record_id": record_id}))
            result = {"issues": [], "counts": {"legacy_visits": count},
                      "inserted": count - skipped, "skipped": skipped,
                      "previewHash": request["previewHash"]}
        receipt = {"operationKey": key, "actorId": "7", "command": code,
                   "requestHash": runner.digest({"code": code, "request": request}),
                   "status": 200, "response": {"ok": True, "result": result}}
        self.receipts[key] = receipt
        if request["mode"] == "apply" and self.fail_after_receipt_once:
            self.fail_after_receipt_once = False
            raise TimeoutError("unknown after commit")
        return receipt["response"]


class VisitRunnerTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        root_patch = patch.object(runner, "ROOT", self.root)
        root_patch.start()
        self.addCleanup(root_patch.stop)
        host_patch = patch.object(runner, "_crm_host", return_value=True)
        host_patch.start()
        self.addCleanup(host_patch.stop)
        rows_patch = patch.dict(runner.EXPECTED_ROWS, {"1039752": 2})
        rows_patch.start()
        self.addCleanup(rows_patch.stop)
        restore = patch.object(runner.subprocess, "run", return_value=subprocess.CompletedProcess(
            args=["pg_restore", "--list"], returncode=0))
        restore.start()
        self.addCleanup(restore.stop)
        self.tenant = "1039752"
        self.folder = self.root / "input"
        self.folder.mkdir(mode=0o700)
        self.packet_dir = self.folder / "packets"
        self.packet_dir.mkdir(mode=0o700)
        self.source = self.folder / "visits.xls"
        private_write(self.source, b"synthetic XLS bytes")
        self.source_sha = runner.sha(self.source.read_bytes())
        self.rows = []
        for first in (3, 4):
            raw = {"starts_at_local": "2026-09-01 12:00:00",
                   "employee_name": "Synthetic employee",
                   "client_name": "Synthetic client", "status": "complete"}
            content = runner.digest([raw, []])
            key = runner.digest(["yclients-xls-v1", "visit", self.tenant,
                                 self.source_sha, first])
            data = {"branch_id": runner.BRANCHES[self.tenant], "source_key": key,
                    "source_file_sha256": self.source_sha,
                    "source_row_start": str(first), "source_row_end": str(first),
                    "content_hash": content,
                    "logical_candidate_key": runner.digest(
                        ["yclients-visit-candidate-v1", self.tenant, content, first - 2]),
                    "starts_at_local": "2026-09-01T12:00:00",
                    "visit_date_local": "2026-09-01",
                    "employee_name": raw["employee_name"],
                    "client_name": raw["client_name"], "status": raw["status"],
                    "services_json": [], "source_visit_json": raw,
                    "client_source_key": None, "review_state": "needs_review"}
            self.rows.append({"module": "legacy_visits", "externalId": key, "data": data})
        packet_body = runner.json_bytes(self.rows) + b"\n"
        self.packet_path = self.packet_dir / "legacy-visits-001.json"
        private_write(self.packet_path, packet_body)
        self.manifest = {"format": runner.PACKET_FORMAT, "sourceSystem": "yclients",
                         "sourceTenant": self.tenant,
                         "targetBranchId": runner.BRANCHES[self.tenant],
                         "sourceFileSha256": self.source_sha, "visitCount": 2,
                         "packets": [{"name": self.packet_path.name, "count": 2,
                                      "bytes": len(packet_body),
                                      "sha256": runner.sha(packet_body)}]}
        self.manifest_path = self.packet_dir / "manifest.json"
        self.write_manifest()
        pins_patch = patch.dict(runner.REVIEWED_SHA256, {
            self.tenant: {"source": self.source_sha, "manifest": self.manifest_sha}})
        pins_patch.start()
        self.addCleanup(pins_patch.stop)
        self.state_path = (self.root / ".runtime/yclients-visits-multibranch-20260926" /
                           self.tenant / "run-ledger.json")
        self.backup = self.root / ".runtime/backups/20260926T100000Z"
        self.backup.mkdir(mode=0o700, parents=True)
        (self.root / ".runtime").chmod(0o755)  # Ledger's two child directories stay private.
        (self.root / ".runtime/backups").chmod(0o700)
        private_write(self.backup / "database.dump", b"synthetic restorable database")
        archive_path = self.backup / "runtime-private.tar.gz"
        with tarfile.open(archive_path, "w:gz") as archive:
            info = tarfile.TarInfo("environment.json")
            info.size = 2
            archive.addfile(info, io.BytesIO(b"{}"))
        archive_path.chmod(0o600)
        self.crm = FakeCRM(self.state_path, self.backup)

    def write_manifest(self) -> None:
        private_write(self.manifest_path, runner.json_bytes(self.manifest) + b"\n")
        self.manifest_sha = runner.sha(self.manifest_path.read_bytes())

    def run_it(self, *, apply: bool = False) -> dict:
        return runner.run(self.manifest_path, self.source, tenant=self.tenant,
                          manifest_sha256=self.manifest_sha,
                          source_sha256=self.source_sha, expected_rows=2,
                          apply=apply, state_path=self.state_path, adapter=self.crm)

    def test_inspect_is_read_only_and_checks_context(self) -> None:
        result = self.run_it()
        self.assertEqual((result["plannedRows"], result["alreadyMappedExactRows"]), (2, 0))
        self.assertIs(result["sourceXlsReparsed"], False)
        self.assertEqual((self.crm.backups, self.crm.uploads, self.crm.calls), (0, 0, []))
        self.crm.links[0]["values"]["source_tenant"] = ["foreign-catalog"]
        with self.assertRaisesRegex(ValueError, "WORKING_BRANCH_MAPPING_INVALID"):
            self.run_it()

    def test_unexpected_same_tenant_mapping_is_rejected(self) -> None:
        self.crm.links.append(native("11", {"network_id": runner.NETWORK_ID,
                                             "source_system": "yclients",
                                             "source_tenant": self.tenant,
                                             "entity_kind": "legacy_visits",
                                             "external_id": "f" * 64,
                                             "target_module": "legacy_visits",
                                             "target_record_id": "9999"}))
        with self.assertRaisesRegex(ValueError, "UNEXPECTED_TENANT_VISIT_MAPPING"):
            self.run_it()
        self.assertEqual((self.crm.backups, self.crm.uploads, self.crm.calls), (0, 0, []))

    def test_rejects_changed_packet_and_tenant_branch(self) -> None:
        with self.assertRaisesRegex(ValueError, "REVIEWED_MANIFEST_SHA256_MISMATCH"):
            runner.load_bundle(self.manifest_path, self.source, tenant=self.tenant,
                               manifest_sha256="a" * 64, source_sha256=self.source_sha,
                               expected_rows=2)
        self.manifest["targetBranchId"] = runner.BRANCHES["641454"]
        self.write_manifest()
        runner.REVIEWED_SHA256[self.tenant]["manifest"] = self.manifest_sha
        with self.assertRaisesRegex(ValueError, "MANIFEST_CONTEXT_INVALID"):
            self.run_it()

    def test_cli_hashes_cannot_override_reviewed_pins(self) -> None:
        with self.assertRaisesRegex(ValueError, "REVIEWED_SOURCE_SHA256_MISMATCH"):
            runner.run(self.manifest_path, self.source, tenant=self.tenant,
                       manifest_sha256=self.manifest_sha, source_sha256="b" * 64,
                       expected_rows=2, adapter=self.crm)
        with self.assertRaisesRegex(ValueError, "REVIEWED_MANIFEST_SHA256_MISMATCH"):
            runner.run(self.manifest_path, self.source, tenant=self.tenant,
                       manifest_sha256="a" * 64, source_sha256=self.source_sha,
                       expected_rows=2, adapter=self.crm)
        self.assertEqual((self.crm.backups, self.crm.uploads, self.crm.calls), (0, 0, []))

    def test_unknown_outcome_reuses_exact_apply_and_receipt(self) -> None:
        self.crm.fail_before_receipt_once = True
        with self.assertRaisesRegex(RuntimeError, "REPLAY_SAME_ENVELOPE"):
            self.run_it(apply=True)
        first_apply = next(call for call in self.crm.calls if call[2]["mode"] == "apply")
        state = json.loads(self.state_path.read_bytes())
        self.assertEqual(state["packets"][self.packet_path.name]["apply"]["envelope"],
                         runner.envelope(first_apply[1], first_apply[2]))
        result = self.run_it(apply=True)
        self.assertEqual(result["verifiedRows"], 2)
        applies = [call for call in self.crm.calls if call[2]["mode"] == "apply"]
        self.assertEqual(applies, [first_apply, first_apply])
        self.assertEqual((self.crm.backups, len(self.crm.visits)), (1, 2))
        self.assertEqual(self.state_path.stat().st_mode & 0o077, 0)
        self.assertEqual(self.state_path.parent.stat().st_mode & 0o077, 0)
        self.crm.visits[0]["values"]["status"] = ["changed"]
        with self.assertRaisesRegex(ValueError, "VISIT_MAPPING_CHANGED"):
            self.run_it(apply=True)

    def test_receipted_timeout_does_not_reapply(self) -> None:
        self.crm.fail_after_receipt_once = True
        with self.assertRaisesRegex(RuntimeError, "REPLAY_SAME_ENVELOPE"):
            self.run_it(apply=True)
        applied = [call for call in self.crm.calls if call[2]["mode"] == "apply"]
        self.assertEqual(len(applied), 1)
        self.assertEqual(self.run_it(apply=True)["verifiedRows"], 2)
        self.assertEqual([call for call in self.crm.calls if call[2]["mode"] == "apply"],
                         applied)

    def test_unledgered_mapping_and_host_guard(self) -> None:
        self.crm.visits.append(native("2000", {"network_id": runner.NETWORK_ID,
                                                **self.rows[0]["data"]}))
        self.crm.links.append(native("3000", {"network_id": runner.NETWORK_ID,
                                              "source_system": "yclients",
                                              "source_tenant": self.tenant,
                                              "entity_kind": "legacy_visits",
                                              "external_id": self.rows[0]["externalId"],
                                              "target_module": "legacy_visits",
                                              "target_record_id": "2000"}))
        with self.assertRaisesRegex(ValueError, "UNLEDGERED_VISIT_MAPPINGS_PRESENT"):
            self.run_it(apply=True)
        self.assertEqual((self.crm.backups, self.crm.uploads, self.crm.calls), (0, 0, []))
        with patch.object(runner, "_crm_host", return_value=False):
            with self.assertRaisesRegex(ValueError, "APPLY_REQUIRES_CRM_HOST_CHECKOUT"):
                self.run_it(apply=True)

    def test_request_size_guard(self) -> None:
        with self.assertRaisesRegex(ValueError, "WF27_REQUEST_EXCEEDS_1MIB"):
            runner.envelope("yclients:visits:test:preview", {"large": "x" * 1_048_576})


if __name__ == "__main__":
    unittest.main()
