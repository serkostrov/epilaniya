"""Command runner safety gates: approval, exact replay, preview, readback."""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/migration"))
from audit_amocrm_leads import digest, file_sha256
from materialize_amocrm_lead_packets import APPROVAL_FORMAT, PACKET_FORMAT
from prepare_amocrm_new_clients import APPROVED_SOURCE_TENANT, PLAN_FORMAT, wf01_operation_key
from run_amocrm_live_import import (
    DOMAIN_FILES, LIVE_APPROVAL_FORMAT, _atomic_json, _envelope, _lead_request,
    _new_state, _reconcile_packet, _run_clients, _run_leads, _receipt_success, execute_command,
    preflight_clients, validate_inputs, validate_state,
)
from snapshot_amo_reconciliation import FORMAT as SNAPSHOT_FORMAT


def write_private(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, sort_keys=True) + "\n", encoding="utf-8")
    path.chmod(0o600)


class FakeCommands:
    def __init__(self, state_path: Path | None = None) -> None:
        self.state_path = state_path
        self.rows: dict[str, dict] = {}
        self.calls: list[tuple[str, str, dict]] = []
        self.uploads: list[tuple[str, str]] = []
        self.outcome: dict[str, dict] = {}

    def receipt(self, network_id: str, key: str) -> dict | None:
        return self.rows.get(key)

    def command(self, code: str, key: str, request: dict) -> dict:
        if self.state_path is not None:
            saved = json.loads(self.state_path.read_text())
            # At least one exact command intent is already fsynced before POST.
            self_test = (saved["clients"] if code == "WF-01" else saved["packets"])
            assert self_test
        self.calls.append((code, key, request))
        result = self.outcome[key]
        receipt = {"operationKey": key, "actorId": "7", "command": code,
                   "requestHash": digest({"code": code, "request": request}),
                   "status": 200, "response": {"ok": True, "result": result}}
        self.rows[key] = receipt
        return receipt["response"]

    def upload(self, body: bytes, name: str) -> tuple[str, str]:
        self.uploads.append((name, hashlib.sha256(body).hexdigest()))
        return str(900 + len(self.uploads)), hashlib.sha256(body).hexdigest()


class AmoRunnerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for filename in DOMAIN_FILES:
            target = self.root / filename
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(filename, encoding="utf-8")
        self.source = self.root / "source.csv"
        self.source.write_bytes(b"ID\n10\n")
        self.source_hash = file_sha256(self.source)
        self.backup = self.root / "backups" / "one"
        self.backup.mkdir(parents=True)
        (self.backup / "database.dump").write_bytes(b"db")
        (self.backup / "runtime-private.tar.gz").write_bytes(b"runtime")
        self.plan_path = self.root / "plan.json"
        self.identity_path = self.root / "identity.json"
        self.live_path = self.root / "live.json"
        self.request = {"networkId": "100", "mode": "amocrm_import_client",
                        "sourceSystem": "amocrm", "sourceTenant": APPROVED_SOURCE_TENANT,
                        "sourceYclientsClientId": "40", "sourceFileSha256": self.source_hash,
                        "fullName": "Example Client", "contacts": [
                            {"kind": "phone", "value": "+79000000000", "primary": True}]}
        self.lead_data = {"branch_id": "12", "stage_id": "13", "source_id": "14",
                          "source_company_yclients_id": "710247", "source_stage": "New"}
        self.plan = {
            "format": PLAN_FORMAT, "mode": "offline_review_only", "networkId": "100",
            "sourceSystem": "amocrm", "sourceTenant": APPROVED_SOURCE_TENANT,
            "sourceTenantKind": "project_approved_namespace_not_provider_account_id",
            "sourceFileSha256": self.source_hash, "clientCount": 1, "leadCount": 1,
            "clients": [{"sourceYclientsClientId": "40",
                         "sourceExternalId": "yc-client-id-from-amo:40",
                         "wf01OperationKey": wf01_operation_key(self.source_hash, "40"),
                         "wf01Request": self.request,
                         "wf01RequestSha256": digest(self.request),
                         "leadTemplates": [{"externalId": "10",
                                            "dataWithoutClientId": self.lead_data}]}],
        }
        write_private(self.plan_path, self.plan)
        self.identity = {"format": APPROVAL_FORMAT, "planSha256": file_sha256(self.plan_path),
                         "networkId": "100", "sourceTenant": APPROVED_SOURCE_TENANT,
                         "sourceFileSha256": self.source_hash,
                         "approvedBy": "reviewer", "approvedAtUtc": "2026-09-26T01:00:00Z",
                         "confirmNewClientIdentityReview": True,
                         "approvedSourceYclientsClientIds": ["40"]}
        write_private(self.identity_path, self.identity)
        self.live = {"format": LIVE_APPROVAL_FORMAT, "phase": "clients",
                     "planSha256": file_sha256(self.plan_path),
                     "identityApprovalSha256": file_sha256(self.identity_path),
                     "sourceFileSha256": self.source_hash, "networkId": "100",
                     "sourceTenant": APPROVED_SOURCE_TENANT,
                     "approvedClientCount": 1, "approvedLeadCount": 1,
                     "authorizeCommandWrites": True, "reviewedBy": "reviewer",
                     "approvedAtUtc": "2026-09-26T02:00:00Z",
                     "backupReference": str(self.backup),
                     "domainFileSha256": {name: file_sha256(self.root / name)
                                          for name in DOMAIN_FILES}}
        write_private(self.live_path, self.live)
        self.state_path = self.root / "state" / "ledger.json"
        self.snapshot = {
            "format": SNAPSHOT_FORMAT, "networkId": "100", "atomic": False,
            "capturedAt": datetime.now(timezone.utc).isoformat(),
            "clients": [], "clientContacts": [], "clientExternalIds": [],
            "lifecycleStates": [{"id": "13", "entityKind": "lead", "name": "New",
                                 "active": True}],
            "channels": [{"id": "14", "code": "amocrm_import", "active": True}],
            "branches": [{"id": "12", "code": "YC-710247", "active": True}],
        }

    def test_approval_and_fingerprint_drift_fail_closed(self) -> None:
        validate_inputs(self.source, self.plan_path, self.identity_path,
                        self.live_path, "clients", root=self.root)
        self.live["authorizeCommandWrites"] = False
        write_private(self.live_path, self.live)
        with self.assertRaisesRegex(ValueError, "LIVE_APPROVAL_CONTEXT_INVALID"):
            validate_inputs(self.source, self.plan_path, self.identity_path,
                            self.live_path, "clients", root=self.root)
        self.live["authorizeCommandWrites"] = True
        write_private(self.live_path, self.live)
        (self.root / DOMAIN_FILES[0]).write_text("changed", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "REVIEWED_DOMAIN_CODE_DRIFT"):
            validate_inputs(self.source, self.plan_path, self.identity_path,
                            self.live_path, "clients", root=self.root)

    def test_private_approval_and_full_identity_set_required(self) -> None:
        self.live_path.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "PRIVATE_APPROVAL_FILES_REQUIRED"):
            validate_inputs(self.source, self.plan_path, self.identity_path,
                            self.live_path, "clients", root=self.root)
        self.live_path.chmod(0o600)
        self.identity["approvedSourceYclientsClientIds"] = []
        write_private(self.identity_path, self.identity)
        with self.assertRaisesRegex(ValueError, "IDENTITY_APPROVAL_INCOMPLETE_OR_DRIFTED"):
            validate_inputs(self.source, self.plan_path, self.identity_path,
                            self.live_path, "clients", root=self.root)

    def test_live_client_collision_and_target_drift(self) -> None:
        self.assertEqual(preflight_clients(self.plan, self.snapshot)["newClientCandidates"], 1)
        fake = FakeCommands()
        fake.client_snapshot = lambda _network: self.snapshot
        dry = _run_clients(fake, self.plan, self.source, self.plan_path,
                           self.identity_path, None, None, False)
        self.assertEqual(dry["mode"], "dry-run")
        self.assertEqual(fake.calls, [])
        self.assertEqual(fake.uploads, [])
        self.snapshot["clientContacts"] = [{"kind": "phone", "normalizedValue": "+79000000000",
                                            "clientId": "88", "active": True}]
        with self.assertRaisesRegex(ValueError, "NEW_CLIENT_LIVE_CONTACT_OR_NAME_COLLISION"):
            preflight_clients(self.plan, self.snapshot)
        self.snapshot["clientContacts"] = []
        self.snapshot["lifecycleStates"][0]["name"] = "Edited"
        with self.assertRaisesRegex(ValueError, "LIVE_LEAD_TARGET_DRIFT"):
            preflight_clients(self.plan, self.snapshot)

    def test_exact_wf01_replay_after_unknown_outcome_and_readback_gate(self) -> None:
        state = _new_state(self.plan, self.plan_path, self.identity_path, self.source, "7")
        _atomic_json(self.state_path, state)
        envelope = _envelope("WF-01", self.plan["clients"][0]["wf01OperationKey"], self.request)
        entry = {"envelope": envelope, "attempts": 0}
        state["clients"][envelope["operationKey"]] = entry
        _atomic_json(self.state_path, state)

        class Unknown(FakeCommands):
            def command(self, code, key, request):
                self.calls.append((code, key, request))
                raise TimeoutError("outcome unknown")

        uncertain = Unknown(self.state_path)
        with self.assertRaisesRegex(RuntimeError, "COMMAND_OUTCOME_UNKNOWN"):
            execute_command(uncertain, state, self.state_path, entry, envelope)
        self.assertEqual(json.loads(self.state_path.read_text())["clients"][envelope["operationKey"]]
                         ["attempts"], 1)
        resumed = FakeCommands(self.state_path)
        resumed.outcome[envelope["operationKey"]] = {"client": {"recordID": "80"}}
        result = execute_command(resumed, state, self.state_path, entry, envelope)
        self.assertEqual(result["client"]["recordID"], "80")
        self.assertEqual(resumed.calls, [("WF-01", envelope["operationKey"], self.request)])
        self.assertEqual(len(resumed.calls), 1)
        execute_command(resumed, state, self.state_path, entry, envelope)
        self.assertEqual(len(resumed.calls), 1)
        bad = dict(resumed.rows[envelope["operationKey"]], requestHash="f" * 64)
        with self.assertRaisesRegex(ValueError, "DURABLE_COMMAND_RECEIPT_CONFLICT"):
            _receipt_success(bad, envelope, "7")
        changed = _new_state(self.plan, self.plan_path, self.identity_path, self.source, "8")
        with self.assertRaisesRegex(ValueError, "DURABLE_LEDGER_CONTEXT_DRIFT"):
            validate_state(state, changed)

    def test_lead_phase_exact_preview_apply_and_no_second_write_on_resume(self) -> None:
        self.live["phase"] = "leads"
        packet_dir = self.root / "packets"
        packet_dir.mkdir()
        rows = [{"module": "leads", "externalId": "10",
                 "data": {"client_id": "80", **self.lead_data}}]
        packet_body = (json.dumps(rows, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
        packet_path = packet_dir / "amocrm-leads-001.json"
        packet_path.write_bytes(packet_body)
        info = {"name": packet_path.name, "bytes": len(packet_body), "count": 1,
                "sha256": file_sha256(packet_path)}
        manifest = {"format": PACKET_FORMAT, "networkId": "100", "sourceSystem": "amocrm",
                    "sourceTenant": APPROVED_SOURCE_TENANT,
                    "sourceFileSha256": self.source_hash,
                    "planSha256": file_sha256(self.plan_path),
                    "approvalSha256": file_sha256(self.identity_path),
                    "clientCount": 1, "leadCount": 1,
                    "mappingVersion": "amocrm-leads-v1:test", "packets": [info]}
        manifest_path = packet_dir / "manifest.json"
        write_private(manifest_path, manifest)
        self.live["packetManifestSha256"] = file_sha256(manifest_path)
        write_private(self.live_path, self.live)
        state = _new_state(self.plan, self.plan_path, self.identity_path, self.source, "7")
        state["clientsVerified"] = True
        state["clientsLiveApprovalSha256"] = "a" * 64
        client_key = self.plan["clients"][0]["wf01OperationKey"]
        state["clients"][client_key] = {
            "envelope": _envelope("WF-01", client_key, self.request),
            "receipt": {"operationKey": client_key, "actorId": "7", "command": "WF-01",
                        "requestHash": digest({"code": "WF-01", "request": self.request}),
                        "status": 200, "response": {"ok": True,
                                                     "result": {"client": {"recordID": "80"}}}}}
        _atomic_json(self.state_path, state)
        fake = FakeCommands(self.state_path)
        preview_request = _lead_request(self.plan, manifest, rows, "901", "902",
                                        self.source_hash, info["sha256"])
        key = f"amocrm:leads:{file_sha256(manifest_path)}:{info['sha256']}"
        fake.outcome[key + ":preview"] = {"issues": [], "counts": {"leads": 1},
                                           "previewHash": "a" * 64}
        fake.outcome[key + ":apply"] = {"issues": [], "counts": {"leads": 1},
                                         "inserted": 1, "skipped": 0}
        def fake_reconcile(*_args):
            return {"verifiedImportedLeadCount": 1, "status": "partially-imported",
                    "readbackSnapshotSha256": "f" * 64,
                    "readbackSnapshotPath": str(self.state_path.parent / "readbacks" / "one.json"),
                    "rowLedgerPath": str(self.state_path.parent / "row-ledgers" / "one.json")}
        with patch("run_amocrm_live_import._materialized_exact"), \
             patch("run_amocrm_live_import._reconcile_packet", side_effect=fake_reconcile), \
             patch.object(fake, "client_snapshot", return_value=self.snapshot, create=True):
            dry = _run_leads(fake, self.plan, self.identity_path, self.source,
                             self.plan_path, manifest, manifest_path, str(self.backup),
                             state, self.state_path, False, None)
            self.assertEqual(dry["reviewedLeadRows"], 1)
            self.assertEqual(fake.calls, [])
            self.assertEqual(fake.uploads, [])
            first = _run_leads(fake, self.plan, self.identity_path, self.source,
                               self.plan_path, manifest, manifest_path, str(self.backup),
                               state, self.state_path, True, None)
            self.assertEqual(first["verifiedImportedLeadRows"], 1)
            self.assertEqual([call[0] for call in fake.calls], ["WF-27", "WF-27"])
            self.assertEqual(fake.calls[0][2], preview_request)
            self.assertEqual(fake.calls[1][2]["previewHash"], "a" * 64)
            self.assertEqual(fake.calls[1][2]["backupReference"], str(self.backup))
            self.assertEqual(len(fake.uploads), 2)
            _run_leads(fake, self.plan, self.identity_path, self.source,
                       self.plan_path, manifest, manifest_path, str(self.backup),
                       state, self.state_path, True, None)
        self.assertEqual(len(fake.calls), 2)
        self.assertEqual(len(fake.uploads), 2)

    def test_packet_readbacks_are_distinct_durable_artifacts(self) -> None:
        packet_dir = self.root / "packets"
        packet_dir.mkdir()
        rows = [{"module": "leads", "externalId": "10", "data": {"client_id": "80"}}]
        packet = packet_dir / "packet.json"
        packet.write_text(json.dumps(rows), encoding="utf-8")
        manifest = packet_dir / "manifest.json"
        write_private(manifest, {"networkId": "100"})
        fake = FakeCommands()
        fake.lead_snapshot = lambda _network: {"networkId": "100", "leads": []}

        def verified(_source, _packet, _snapshot, output_dir, _index=None):
            output_dir.mkdir(parents=True)
            (output_dir / "verified-rows.jsonl").write_text(
                json.dumps({"sourceLeadId": "10", "planned": True}) + "\n")
            (output_dir / "ledger.json").write_text("{}\n")
            return {"verifiedImportedLeadCount": 1, "verifiedPlannedLeadCount": 1,
                    "status": "partially-imported"}

        with patch("run_amocrm_live_import.reconcile", side_effect=verified):
            first = _reconcile_packet(fake, self.source, manifest,
                                      {"name": "packet.json", "sha256": "a" * 64},
                                      self.state_path, None)
            second = _reconcile_packet(fake, self.source, manifest,
                                       {"name": "packet.json", "sha256": "a" * 64},
                                       self.state_path, None)
        self.assertNotEqual(first["readbackSnapshotPath"], second["readbackSnapshotPath"])
        self.assertTrue(Path(first["readbackSnapshotPath"]).is_file())
        self.assertTrue(Path(second["readbackSnapshotPath"]).is_file())
        self.assertTrue(Path(first["rowLedgerPath"]).is_file())


if __name__ == "__main__":
    unittest.main()
