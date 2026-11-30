"""WF-27 short-name create-only journal and unknown-outcome invariants."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "migration"))
from scripts.migration.yclients import run_yclients_short_name_clients as runner  # noqa: E402


def native(record_id: str, **values: object) -> dict:
    return {"id": record_id, "revision": 1,
            "values": {key: [value] for key, value in values.items() if value is not None}}


class FakeAdapter:
    def __init__(self, bundle: dict, snapshot: dict) -> None:
        self.bundle, self.live = bundle, snapshot
        self.uploads: dict[str, bytes] = {}
        self.receipts: dict[str, dict] = {}
        self.commands: list[tuple[str, str, dict]] = []
        self.next_id = 100
        self.backups = 0
        self.apply_failure: str | None = None
        self.failed_once = False
        self.hide_apply_receipt = False
        self.replayed = False

    def actor_id(self) -> str:
        return "1"

    def runtime_proof(self) -> dict:
        return {"helperSha256": self.bundle["manifest"]["sourceProofHelperSha256"],
                "operationsSha256": self.bundle["manifest"]["sourceProofOperationsSha256"],
                "stageShas": self.bundle["stageShas"]}

    def snapshot(self, network_id: str) -> dict:
        assert network_id == self.live["networkId"]
        return self.live

    def upload(self, body: bytes, name: str) -> tuple[str, str]:
        self.next_id += 1
        self.uploads[str(self.next_id)] = body
        return str(self.next_id), hashlib.sha256(body).hexdigest()

    def attachment(self, attachment_id: str, actor_id: str) -> dict:
        assert actor_id == "1"
        body = self.uploads[attachment_id]
        return {"id": attachment_id,
                "sha256": hashlib.sha256(body).hexdigest(), "bytes": len(body)}

    def receipt(self, network_id: str, key: str) -> dict | None:
        assert network_id == self.live["networkId"]
        if self.hide_apply_receipt and key.endswith(":apply") and not self.replayed:
            return None
        return self.receipts.get(key)

    def backup(self) -> str:
        self.backups += 1
        return "/synthetic/backups/short-name"

    def _commit(self, body: dict) -> None:
        for record in body["records"]:
            key = record["externalId"]
            fields = self.bundle["source"][key]["fields"]
            client_id = "200"
            self.live["clients"].append(native(client_id, network_id="1", active="true",
                                               full_name=record["data"]["full_name"]))
            for index, contact in enumerate(runner._contacts(fields), 1):
                self.live["client_contacts"].append(native(
                    str(300 + index), network_id="1", active="true", client_id=client_id,
                    kind=contact["kind"], raw_value=contact["raw"],
                    normalized_value=contact["value"],
                    is_primary="true" if contact["primary"] else "false"))
            self.live["external_ids"].append(native(
                "400", network_id="1", source_system="yclients", source_tenant="1039752",
                entity_kind="clients", external_id=key,
                target_module="clients", target_record_id=client_id))

    def command(self, code: str, key: str, body: dict) -> dict:
        self.commands.append((code, key, body))
        if key in self.receipts:
            self.replayed = True
            assert self.receipts[key]["requestHash"] == hashlib.sha256(
                runner.transport._canonical({"code": code, "request": body})).hexdigest()
            return self.receipts[key]["response"]
        if body["mode"] == "apply" and self.apply_failure == "before_commit" and not self.failed_once:
            self.failed_once = True
            raise TimeoutError("synthetic unknown before commit")
        if body["mode"] == "apply":
            self._commit(body)
            result = {"issues": [], "counts": {"yclients_client_links": len(body["records"])},
                      "inserted": len(body["records"]), "skipped": 0,
                      "createdClients": len(body["records"]), "linkedClients": 0,
                      "previewHash": body["previewHash"], "run": {"recordID": "500"}}
        else:
            result = {"issues": [], "counts": {"yclients_client_links": len(body["records"])},
                      "inserted": 0, "skipped": 0, "previewHash": "f" * 64}
        self.receipts[key] = {"operationKey": key, "actorId": "1", "command": code,
                              "requestHash": hashlib.sha256(runner.transport._canonical(
                                  {"code": code, "request": body})).hexdigest(),
                              "status": 200, "response": {"ok": True, "result": result}}
        if body["mode"] == "apply" and self.apply_failure in (
                "after_commit", "hidden_receipt") and not self.failed_once:
            self.failed_once = True
            if self.apply_failure == "hidden_receipt":
                self.hide_apply_receipt = True
            raise TimeoutError("synthetic unknown after commit")
        return self.receipts[key]["response"]


class ShortNameRunnerTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.root.chmod(0o700)
        xls = self.root / "source.xls"
        xls.write_bytes(b"source")
        xls.chmod(0o600)
        fields = {"phone": "8 (999) 000-00-01", "email": "X@example.com",
                  "additional_phone": "8 (999) 000-00-02"}
        record = {"module": "yclients_client_links", "externalId": "source-key",
                  "data": {"branch_id": "2", "source_file_sha256": "a" * 64,
                           "source_row_start": "2", "content_hash": "b" * 64,
                           "full_name": "Иван", "phone": fields["phone"],
                           "decision": "create"}}
        packet_body = json.dumps([record], ensure_ascii=False).encode()
        packet_sha = hashlib.sha256(packet_body).hexdigest()
        self.bundle = {
            "manifestSha256": "c" * 64,
            "manifest": {"networkId": "1", "sourceProofHelperSha256": "d" * 64,
                         "sourceProofOperationsSha256": "e" * 64,
                         "tenants": {"1039752": {
                             "branchId": "2", "source": {
                                 "xlsSha256": hashlib.sha256(b"source").hexdigest()},
                             "mappingVersion":
                                 "yclients-clients-1039752-20260926-short-name-v2"}}},
            "packets": [{"tenant": "1039752", "name": "1039752/create-one-token-001.json",
                         "rows": [record], "body": packet_body, "sha256": packet_sha}],
            "source": {"source-key": {"fields": fields}},
            "sourcePaths": {"1039752": xls},
            "stageShas": {"1039752": "a" * 64},
        }
        live = {"networkId": "1", "atomic": False, "capturedAt": "synthetic",
                "networks": [native("1", code=runner.transport.NETWORK_CODE, active="true")],
                "branches": [native("2", code="YC-1039752", active="true",
                                    network_id="1")],
                "clients": [], "client_contacts": [],
                "external_ids": [native("3", network_id="1", source_system="yclients",
                                        entity_kind="branches", external_id="1039752",
                                        target_module="branches", target_record_id="2")],
                }
        self.adapter = FakeAdapter(self.bundle, live)
        self.ledger = self.root / "run-ledger.json"

    @staticmethod
    def backup_check(reference: str, expected: dict | None = None):
        hashes = {"database.dump": "1" * 64, "runtime-private.tar.gz": "2" * 64}
        if expected is not None and hashes != expected:
            raise ValueError("backup changed")
        return reference, hashes

    def run_apply(self) -> dict:
        return runner.run_live(self.bundle, self.adapter, self.ledger,
                               mode="apply", max_packets=1,
                               backup_verifier=self.backup_check)

    def test_first_apply_is_create_only_and_restart_uses_receipts(self) -> None:
        result = self.run_apply()
        self.assertEqual((result["rows"], result["mappedRows"]), (1, 1))
        self.assertEqual([body[2]["mode"] for body in self.adapter.commands],
                         ["preview", "apply"])
        self.assertEqual(len(self.adapter.live["client_contacts"]), 3)
        self.assertEqual(self.adapter.backups, 1)
        saved = json.loads(self.ledger.read_bytes())
        self.assertTrue(saved["packets"][self.bundle["packets"][0]["name"]]["verified"])
        self.assertEqual(saved["format"], runner.LEDGER_FORMAT)
        self.run_apply()
        self.assertEqual(len(self.adapter.commands), 2)
        self.assertEqual(len(self.adapter.uploads), 2)

    def test_unknown_without_receipt_replays_exact_envelope(self) -> None:
        self.adapter.apply_failure = "before_commit"
        with self.assertRaisesRegex(RuntimeError, "OUTCOME_UNKNOWN"):
            self.run_apply()
        first = self.adapter.commands[-1]
        self.assertEqual(len(self.adapter.live["clients"]), 0)
        result = self.run_apply()
        self.assertEqual(result["mappedRows"], 1)
        self.assertEqual(self.adapter.commands[-1], first)
        self.assertEqual(len(self.adapter.live["clients"]), 1)

    def test_committed_receipt_before_ledger_verification_resumes_without_post(self) -> None:
        self.adapter.apply_failure = "after_commit"
        with self.assertRaisesRegex(RuntimeError, "OUTCOME_UNKNOWN"):
            self.run_apply()
        self.assertEqual(len(self.adapter.live["clients"]), 1)
        first_commands = list(self.adapter.commands)
        result = self.run_apply()
        self.assertEqual(result["mappedRows"], 1)
        self.assertEqual(self.adapter.commands, first_commands)

    def test_transient_receipt_gap_allows_only_exact_idempotent_replay(self) -> None:
        self.adapter.apply_failure = "hidden_receipt"
        with self.assertRaisesRegex(RuntimeError, "OUTCOME_UNKNOWN"):
            self.run_apply()
        first = self.adapter.commands[-1]
        self.run_apply()
        self.assertEqual(self.adapter.commands[-1], first)
        self.assertEqual(len(self.adapter.live["clients"]), 1)
        self.assertEqual(len(self.adapter.live["external_ids"]), 2)

    def test_unledgered_mapping_blocks_before_upload(self) -> None:
        self.adapter._commit({"records": self.bundle["packets"][0]["rows"]})
        with self.assertRaisesRegex(ValueError, "SHORT_NAME_UNLEDGERED_MAPPING"):
            self.run_apply()
        self.assertFalse(self.adapter.uploads)


if __name__ == "__main__":
    unittest.main()
