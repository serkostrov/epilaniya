"""Read-only WF-27 client packet preflight and live-identity drift tests."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import shutil
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "migration"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from scripts.migration.yclients import run_yclients_client_reconcile as runner  # noqa: E402
from test_prepare_yclients_client_reconcile import Fixture, dump  # noqa: E402


def native(record_id: str, revision: int = 1, **values: object) -> dict:
    return {"id": record_id, "revision": revision,
            "values": {key: [value] for key, value in values.items() if value is not None}}


class RunnerTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.fixture = Fixture(Path(temp.name))
        self.fixture.run()
        self.manifest_path = self.fixture.output / "manifest.json"
        for directory in (self.fixture.source_root,
                          self.fixture.xls_path.parent,
                          self.fixture.stage_path.parent):
            directory.chmod(0o700)
        for file in (self.fixture.xls_path, self.fixture.stage_path,
                     self.fixture.plan_path, self.fixture.snapshot_path,
                     self.fixture.revisions_path):
            file.chmod(0o600)
        self.spec = self.fixture.spec
        self.expected_counts = {"sourceRows": 6, "candidateRows": 3,
                                "readyRows": 2, "nameReviewRows": 1,
                                "blockedRows": 3, "packetCount": 1}
        self.expected_tenants = {self.fixture.tenant: {
            "candidateRows": 3, "readyRows": 2, "nameReviewRows": 1,
            "blockedRows": 3, "packetCount": 1}}
        self.manifest_sha = hashlib.sha256(self.manifest_path.read_bytes()).hexdigest()

    def bundle(self, *, manifest_sha: str | None = None) -> dict:
        with patch.object(runner.prepared, "load_pinned_xls_rows",
                          return_value=self.fixture.rows):
            return runner.load_bundle(
                self.manifest_path, self.fixture.source_root,
                self.fixture.plan_path, self.fixture.snapshot_path,
                self.fixture.revisions_path,
                manifest_sha256=manifest_sha or self.manifest_sha,
                spec=self.spec, expected_counts=self.expected_counts,
                expected_tenants=self.expected_tenants)

    def run_inspect(self, *, adapter: object | None = None,
                    apply: bool = False) -> dict:
        with patch.object(runner.prepared, "load_pinned_xls_rows",
                          return_value=self.fixture.rows):
            return runner.run(
                self.manifest_path, self.fixture.source_root,
                self.fixture.plan_path, self.fixture.snapshot_path,
                self.fixture.revisions_path, live_adapter=adapter, apply=apply,
                manifest_sha256=self.manifest_sha, spec=self.spec,
                expected_counts=self.expected_counts,
                expected_tenants=self.expected_tenants)

    def live(self) -> dict:
        network, branch, tenant = (self.fixture.network,
                                   self.fixture.branch, self.fixture.tenant)
        return {"networkId": network, "atomic": False,
                "capturedAt": "2026-09-26T12:00:00Z",
                "networks": [native(network, code=runner.NETWORK_CODE, active="true")],
                "branches": [native(branch, network_id=network,
                                    code=f"YC-{tenant}", active="true")],
                "clients": [native("10", revision=7, network_id=network,
                                   active="true", full_name="Иванов Иван")],
                "client_contacts": [native("11", network_id=network, client_id="10",
                                           active="true", kind="phone",
                                           normalized_value="+79990000001")],
                "external_ids": [native("12", network_id=network,
                                        source_system="yclients", entity_kind="branches",
                                        external_id=tenant, target_module="branches",
                                        target_record_id=branch)],
                }

    def test_source_inspection_rebuilds_exact_packets_and_remains_fail_closed(self) -> None:
        result = self.run_inspect()
        self.assertTrue(result["sourceValidated"])
        self.assertTrue(result["sourceXlsReparsed"])
        self.assertFalse(result["liveChecked"])
        self.assertFalse(result["liveApplyAuthorized"])
        self.assertEqual(result["readyRows"], 2)
        self.assertEqual(result["nameReviewRows"], 1)
        self.assertEqual(len(self.bundle()["records"]), 2)

    def test_manifest_and_packet_checksum_tampering_fail(self) -> None:
        manifest = json.loads(self.manifest_path.read_bytes())
        packet = self.fixture.output / manifest["tenants"][self.fixture.tenant]["packets"][0]["name"]
        packet.write_bytes(packet.read_bytes().replace(b"\"create\"", b"\"creatf\"", 1))
        with self.assertRaisesRegex(ValueError, "CLIENT_PACKET_SHA256_MISMATCH"):
            self.bundle()
        packet.write_bytes(dump([{"module": "yclients_client_links",
                                  "externalId": "0" * 64, "data": {"decision": "create"}}]))
        manifest["tenants"][self.fixture.tenant]["packets"][0]["sha256"] = hashlib.sha256(
            packet.read_bytes()).hexdigest()
        manifest["tenants"][self.fixture.tenant]["packets"][0]["bytes"] = len(packet.read_bytes())
        manifest["tenants"][self.fixture.tenant]["packets"][0]["rows"] = 1
        self.manifest_path.write_bytes(dump(manifest))
        with self.assertRaisesRegex(ValueError, "REVIEWED_MANIFEST_SHA256_MISMATCH"):
            self.bundle()
        with self.assertRaisesRegex(ValueError, "CLIENT_PACKET_SOURCE_KEY_INVALID"):
            self.bundle(manifest_sha=hashlib.sha256(self.manifest_path.read_bytes()).hexdigest())

    def test_pinned_xls_stage_and_plan_are_rechecked(self) -> None:
        self.fixture.xls_path.write_bytes(b"substituted")
        with self.assertRaisesRegex(ValueError, "SOURCE_XLS_SHA256_MISMATCH"):
            self.bundle()
        self.fixture.xls_path.write_bytes(b"synthetic-biff-fixture")
        self.fixture.stage_path.write_bytes(self.fixture.stage_path.read_bytes() + b"{}\n")
        with self.assertRaisesRegex(ValueError, "SOURCE_STAGE_XLS_MISMATCH"):
            self.bundle()

    def test_rehashed_packet_decision_drift_is_rejected_by_source_semantics(self) -> None:
        manifest = json.loads(self.manifest_path.read_bytes())
        entry = manifest["tenants"][self.fixture.tenant]["packets"][0]
        packet = self.fixture.output / entry["name"]
        rows = json.loads(packet.read_bytes())
        rows[0]["data"]["decision"] = "create"
        rows[0]["data"].pop("target_client_id")
        rows[0]["data"].pop("expected_revision")
        body = dump(rows)
        packet.write_bytes(body)
        entry["sha256"] = hashlib.sha256(body).hexdigest()
        entry["bytes"] = len(body)
        self.manifest_path.write_bytes(dump(manifest))
        with self.assertRaisesRegex(ValueError, "CLIENT_PACKET_SOURCE_SEMANTICS_MISMATCH"):
            self.bundle(manifest_sha=hashlib.sha256(self.manifest_path.read_bytes()).hexdigest())

    def test_apply_is_rejected_before_any_bundle_or_live_access(self) -> None:
        with self.assertRaisesRegex(ValueError, "CLIENT_APPLY_DISABLED_SOURCE_PROOF_NOT_DEPLOYED"):
            self.run_inspect(adapter=object(), apply=True)

    def test_live_identity_accepts_exact_link_and_unowned_create(self) -> None:
        live = self.live()
        class Adapter:
            def snapshot(self, network_id: str) -> dict:
                assert network_id == live["networkId"]
                return live
        result = self.run_inspect(adapter=Adapter())
        self.assertTrue(result["liveChecked"])
        self.assertEqual(result["liveSnapshotSource"], "native")
        self.assertFalse(result["liveSnapshotAtomic"])
        self.assertEqual(result["unmappedRows"], 2)
        self.assertEqual(result["alreadyMappedExactRows"], 0)
        self.assertFalse(result["liveApplyAuthorized"])

    def test_live_create_contact_ownership_and_link_revision_drift_fail(self) -> None:
        live = self.live()
        live["clients"].append(native("20", network_id=self.fixture.network,
                                      active="true", full_name="Петров Петр"))
        live["client_contacts"].append(native("21", network_id=self.fixture.network,
                                             client_id="20", active="true", kind="phone",
                                             normalized_value="+79990000002"))
        with self.assertRaisesRegex(ValueError, "LIVE_CREATE_CONTACT_OWNED"):
            runner.check_live(self.bundle(), live)
        live = self.live()
        live["clients"][0]["revision"] = 8
        with self.assertRaisesRegex(ValueError, "LIVE_LINK_REVISION_CHANGED"):
            runner.check_live(self.bundle(), live)

    def test_live_branch_mapping_and_client_source_mapping_conflicts_fail(self) -> None:
        live = self.live()
        live["external_ids"][0]["values"]["target_record_id"] = ["999"]
        with self.assertRaisesRegex(ValueError, "LIVE_WORKING_BRANCH_INVALID"):
            runner.check_live(self.bundle(), live)
        live = self.live()
        key = self.fixture.staged[0]["sourceKey"]
        live["external_ids"].append(native("30", network_id=self.fixture.network,
                                           source_system="yclients",
                                           source_tenant=self.fixture.tenant,
                                           entity_kind="clients", external_id=key,
                                           target_module="clients", target_record_id="999"))
        with self.assertRaisesRegex(ValueError, "LIVE_CLIENT_MAPPING_CONFLICT"):
            runner.check_live(self.bundle(), live)

    def test_private_input_permissions_are_required(self) -> None:
        self.fixture.plan_path.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "PRIVATE_SOURCE_FILE_REQUIRED"):
            self.bundle()

    def live_bundle(self) -> tuple[dict, Path]:
        stage_root = self.fixture.base / "trusted-stages"
        stage_root.mkdir(mode=0o700)
        stage_file = stage_root / f"{self.fixture.tenant}.jsonl"
        shutil.copyfile(self.fixture.stage_path, stage_file)
        stage_file.chmod(0o600)
        stage_sha = hashlib.sha256(stage_file.read_bytes()).hexdigest()
        with patch.object(runner.prepared, "load_pinned_xls_rows",
                          return_value=self.fixture.rows):
            bundle = runner.load_live_bundle(
                self.manifest_path, self.fixture.source_root, stage_root,
                manifest_sha256=self.manifest_sha, spec=self.spec,
                expected_counts=self.expected_counts,
                expected_tenants=self.expected_tenants,
                stage_shas={self.fixture.tenant: stage_sha})
        return bundle, stage_root

    def fake_adapter(self, stage_sha: str):
        live = self.live()
        class Adapter:
            def __init__(self) -> None:
                self.uploads: dict[str, bytes] = {}
                self.receipts: dict[str, dict] = {}
                self.commands: list[tuple[str, str, dict]] = []
                self.next_id = 100
                self.timeout_after_receipt = False
                self.proof_drift = False
                self.backups = 0

            def actor_id(self) -> str:
                return "1"

            def runtime_proof(self) -> dict:
                return {"helperSha256": ("0" * 64 if self.proof_drift else
                                          runner.SOURCE_PROOF_HELPER_SHA256),
                        "operationsSha256": runner.SOURCE_PROOF_OPERATIONS_SHA256,
                        "stageShas": {self_tenant: stage_sha}}

            def snapshot(self, network_id: str) -> dict:
                assert network_id == live["networkId"]
                return live

            def upload(self, body: bytes, name: str) -> tuple[str, str]:
                self.next_id += 1
                attachment_id = str(self.next_id)
                self.uploads[attachment_id] = body
                return attachment_id, hashlib.sha256(body).hexdigest()

            def attachment(self, attachment_id: str, actor_id: str) -> dict:
                assert actor_id == "1"
                body = self.uploads[attachment_id]
                return {"id": attachment_id,
                        "sha256": hashlib.sha256(body).hexdigest(),
                        "bytes": len(body)}

            def receipt(self, network_id: str, key: str) -> dict | None:
                return self.receipts.get(key)

            def backup(self) -> str:
                self.backups += 1
                return "/synthetic/backups/client-pilot"

            def command(self, code: str, key: str, body: dict) -> dict:
                self.commands.append((code, key, body))
                request_hash = hashlib.sha256(runner._canonical(
                    {"code": code, "request": body})).hexdigest()
                if body["mode"] == "apply":
                    next_client = 20
                    for row in body["records"]:
                        data = row["data"]
                        if data["decision"] == "link":
                            client_id = data["target_client_id"]
                        else:
                            client_id = str(next_client)
                            next_client += 1
                            live["clients"].append(native(
                                client_id, network_id=live["networkId"],
                                active="true", full_name=data["full_name"]))
                            normalized = "+" + str(data["phone"]) if "phone" in data else data["email"]
                            live["client_contacts"].append(native(
                                str(200 + next_client), network_id=live["networkId"],
                                client_id=client_id, active="true",
                                kind="phone" if "phone" in data else "email",
                                normalized_value=normalized))
                        live["external_ids"].append(native(
                            str(300 + len(live["external_ids"])), network_id=live["networkId"],
                            source_system="yclients", source_tenant=self_tenant,
                            entity_kind="clients", external_id=row["externalId"],
                            target_module="clients", target_record_id=client_id))
                    result = {"issues": [], "counts": {"yclients_client_links":
                                                           len(body["records"])},
                              "inserted": len(body["records"]), "skipped": 0,
                              "createdClients": 1, "linkedClients": 1,
                              "previewHash": body["previewHash"],
                              "run": {"recordID": "900"}}
                else:
                    result = {"issues": [],
                              "counts": {"yclients_client_links": len(body["records"])},
                              "inserted": 0, "skipped": 0,
                              "previewHash": "a" * 64}
                self.receipts[key] = {"operationKey": key, "actorId": "1",
                                      "command": code, "requestHash": request_hash,
                                      "status": 200, "response": {"ok": True,
                                                           "result": result}}
                if self.timeout_after_receipt:
                    raise TimeoutError("synthetic unknown transport result")
                return self.receipts[key]["response"]

        self_tenant = self.fixture.tenant
        return Adapter()

    def test_live_bundle_reproves_trusted_stage_and_exact_ready_rows(self) -> None:
        bundle, _ = self.live_bundle()
        self.assertEqual(len(bundle["packets"]), 1)
        self.assertEqual(len(bundle["records"]), 2)
        self.assertEqual(bundle["counts"], self.expected_counts)

    def test_first_preview_journals_exact_attachments_and_receipt_replays(self) -> None:
        bundle, _ = self.live_bundle()
        adapter = self.fake_adapter(bundle["stageShas"][self.fixture.tenant])
        ledger = self.fixture.base / "client-ledger.json"
        result = runner.run_live(bundle, adapter, ledger, mode="preview", max_packets=1)
        self.assertEqual((result["previewedPackets"], result["previewedRows"]), (1, 2))
        self.assertFalse(result["liveApplyAuthorized"])
        self.assertEqual(len(adapter.commands), 1)
        self.assertEqual(len(adapter.uploads), 2)
        self.assertEqual(stat.S_IMODE(ledger.stat().st_mode), 0o600)
        saved = json.loads(ledger.read_bytes())
        packet_state = saved["packets"][bundle["packets"][0]["name"]]
        self.assertEqual(packet_state["previewHash"], "a" * 64)
        request = adapter.commands[0][2]
        self.assertEqual(request["mode"], "preview")
        self.assertEqual(request["records"], bundle["packets"][0]["rows"])
        self.assertEqual({hashlib.sha256(body).hexdigest() for body in adapter.uploads.values()},
                         set(request["checksums"].values()))
        runner.run_live(bundle, adapter, ledger, mode="preview", max_packets=1)
        self.assertEqual(len(adapter.commands), 1)
        self.assertEqual(len(adapter.uploads), 2)

    def test_unknown_preview_outcome_resumes_only_same_envelope(self) -> None:
        bundle, _ = self.live_bundle()
        adapter = self.fake_adapter(bundle["stageShas"][self.fixture.tenant])
        adapter.timeout_after_receipt = True
        ledger = self.fixture.base / "client-ledger.json"
        with self.assertRaisesRegex(RuntimeError, "CLIENT_WF27_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE"):
            runner.run_live(bundle, adapter, ledger, mode="preview", max_packets=1)
        first = adapter.commands[0]
        adapter.timeout_after_receipt = False
        runner.run_live(bundle, adapter, ledger, mode="preview", max_packets=1)
        self.assertEqual(len(adapter.commands), 1)
        saved = json.loads(ledger.read_bytes())
        envelope = saved["packets"][bundle["packets"][0]["name"]]["preview"]["envelope"]
        self.assertEqual((envelope["operationKey"], envelope["request"]),
                         (first[1], first[2]))

    def test_preview_fails_before_upload_if_runtime_proof_drifted(self) -> None:
        bundle, _ = self.live_bundle()
        adapter = self.fake_adapter(bundle["stageShas"][self.fixture.tenant])
        adapter.proof_drift = True
        with self.assertRaisesRegex(ValueError, "CLIENT_LIVE_SOURCE_PROOF_DRIFT"):
            runner.run_live(bundle, adapter, self.fixture.base / "client-ledger.json",
                            mode="preview", max_packets=1)
        self.assertFalse(adapter.uploads)

    def test_fake_apply_requires_backup_and_readback_then_replays_receipts(self) -> None:
        bundle, _ = self.live_bundle()
        adapter = self.fake_adapter(bundle["stageShas"][self.fixture.tenant])
        ledger = self.fixture.base / "client-ledger.json"
        runner.run_live(bundle, adapter, ledger, mode="preview", max_packets=1)
        calls = []
        def backup_verifier(reference: str, expected: dict | None = None):
            calls.append((reference, expected))
            self.assertEqual(reference, "/synthetic/backups/client-pilot")
            actual = {"database.dump": "b" * 64,
                      "runtime-private.tar.gz": "c" * 64}
            if expected is not None:
                self.assertEqual(expected, actual)
            return reference, actual
        result = runner.run_live(bundle, adapter, ledger, mode="apply", max_packets=1,
                                 backup_verifier=backup_verifier)
        self.assertEqual((result["verifiedPackets"], result["verifiedRows"]), (1, 2))
        self.assertEqual(adapter.backups, 1)
        self.assertEqual([request[2]["mode"] for request in adapter.commands],
                         ["preview", "apply"])
        saved = json.loads(ledger.read_bytes())
        state = saved["packets"][bundle["packets"][0]["name"]]
        self.assertTrue(state["verified"])
        self.assertEqual(state["apply"]["envelope"]["request"]["backupReference"],
                         "/synthetic/backups/client-pilot")
        runner.run_live(bundle, adapter, ledger, mode="apply", max_packets=1,
                        backup_verifier=backup_verifier)
        self.assertEqual(len(adapter.commands), 2)
        self.assertEqual(adapter.backups, 1)


if __name__ == "__main__":
    unittest.main()
