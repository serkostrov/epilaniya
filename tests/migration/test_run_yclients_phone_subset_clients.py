"""Synthetic WF-27 phone-subset transport and identity-drift checks."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/migration"))
from scripts.migration.yclients import run_yclients_phone_subset_clients as runner  # noqa: E402


def native(record_id: str, revision: int = 1, **values: object) -> dict:
    return {"id": record_id, "revision": revision,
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
        return self.bundle["runtimeProof"]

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
        return {"id": attachment_id, "sha256": hashlib.sha256(body).hexdigest(),
                "bytes": len(body)}

    def receipt(self, network_id: str, key: str) -> dict | None:
        assert network_id == self.live["networkId"]
        if self.hide_apply_receipt and key.endswith(":apply") and not self.replayed:
            return None
        return self.receipts.get(key)

    def backup(self) -> str:
        self.backups += 1
        return "/synthetic/backups/phone-subset"

    def _commit(self, body: dict) -> None:
        record = body["records"][0]
        self.live["external_ids"].append(native(
            "400", network_id="1", source_system="yclients",
            source_tenant="1039752", entity_kind="clients",
            external_id=record["externalId"], target_module="clients",
            target_record_id=record["data"]["target_client_id"]))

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
        count = len(body["records"])
        if body["mode"] == "apply":
            self._commit(body)
            result = {"issues": [], "counts": {"yclients_client_links": count},
                      "inserted": count, "skipped": 0, "createdClients": 0,
                      "linkedClients": count, "previewHash": body["previewHash"],
                      "run": {"recordID": "500"}}
        else:
            result = {"issues": [], "counts": {"yclients_client_links": count},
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


class PhoneSubsetRunnerTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.root.chmod(0o700)
        xls = self.root / "source.xls"
        xls.write_bytes(b"synthetic source")
        xls.chmod(0o600)
        key = "a" * 64
        record = {"module": "yclients_client_links", "externalId": key,
                  "data": {"branch_id": runner.BRANCH_IDS["1039752"],
                           "source_file_sha256": "b" * 64,
                           "source_row_start": "2", "content_hash": "c" * 64,
                           "full_name": "Другая Фамилия", "phone": "8 (999) 000-00-01",
                           "decision": "link", "target_client_id": "200",
                           "expected_revision": 7}}
        body = json.dumps([record], ensure_ascii=False).encode()
        packet_sha = hashlib.sha256(body).hexdigest()
        tenant_details = {tenant: {"branchId": branch,
                                   "source": {"xlsSha256": hashlib.sha256(
                                       b"synthetic source").hexdigest()},
                                   "mappingVersion":
                                       f"yclients-clients-{tenant}-20260927-phone-subset-v3"}
                          for tenant, branch in runner.BRANCH_IDS.items()}
        self.bundle = {
            "manifestSha256": "d" * 64, "proofSha256": "e" * 64,
            "manifest": {"networkId": "1", "tenants": tenant_details},
            "runtimeProof": {"helperSha256": "f" * 64},
            "packets": [{"tenant": "1039752", "name":
                         "1039752/client-phone-subset-001.json", "rows": [record],
                         "body": body, "sha256": packet_sha}],
            "sourcePaths": {"1039752": xls},
            "source": {key: {"fields": {"last_name": "Другая",
                                         "first_name": "Фамилия",
                                         "phone": "8 (999) 000-00-01"}}},
            "matches": {key: {"sourceTenant": "1039752", "sourceKey": key,
                              "targetClientId": "200",
                              "targetFullName": "Другая Фамилия Отчество",
                              "expectedRevision": 7,
                              "normalizedPhone": "+79990000001"}},
        }
        live = {"networkId": "1", "atomic": False, "capturedAt": "synthetic",
                "networks": [native("1", code=runner.transport.NETWORK_CODE,
                                    active="true")],
                "branches": [native(branch, code=f"YC-{tenant}", active="true",
                                    network_id="1") for tenant, branch in
                             runner.BRANCH_IDS.items()],
                "clients": [native("200", revision=7, network_id="1", active="true",
                                   full_name="Другая Фамилия Отчество")],
                "client_contacts": [native("300", network_id="1", active="true",
                                           kind="phone", client_id="200",
                                           normalized_value="+79990000001")],
                "external_ids": [native(str(301 + i), network_id="1",
                                        source_system="yclients", entity_kind="branches",
                                        external_id=tenant, target_module="branches",
                                        target_record_id=branch)
                                 for i, (tenant, branch) in enumerate(
                                     runner.BRANCH_IDS.items())]}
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

    def test_link_only_and_restart_from_receipts(self) -> None:
        result = self.run_apply()
        self.assertEqual((result["rows"], result["mappedRows"]), (1, 1))
        self.assertEqual([call[2]["mode"] for call in self.adapter.commands],
                         ["preview", "apply"])
        self.assertEqual(self.adapter.backups, 1)
        self.assertEqual(len(self.adapter.live["clients"]), 1)
        self.run_apply()
        self.assertEqual(len(self.adapter.commands), 2)

    def test_unknown_before_commit_replays_exact_envelope(self) -> None:
        self.adapter.apply_failure = "before_commit"
        with self.assertRaisesRegex(RuntimeError, "OUTCOME_UNKNOWN"):
            self.run_apply()
        first = self.adapter.commands[-1]
        self.run_apply()
        self.assertEqual(self.adapter.commands[-1], first)
        self.assertEqual(len(self.adapter.live["external_ids"]), 4)

    def test_committed_receipt_resumes_without_post(self) -> None:
        self.adapter.apply_failure = "after_commit"
        with self.assertRaisesRegex(RuntimeError, "OUTCOME_UNKNOWN"):
            self.run_apply()
        calls = list(self.adapter.commands)
        self.run_apply()
        self.assertEqual(self.adapter.commands, calls)

    def test_receipt_gap_replays_only_same_command(self) -> None:
        self.adapter.apply_failure = "hidden_receipt"
        with self.assertRaisesRegex(RuntimeError, "OUTCOME_UNKNOWN"):
            self.run_apply()
        first = self.adapter.commands[-1]
        self.run_apply()
        self.assertEqual(self.adapter.commands[-1], first)
        self.assertEqual(len(self.adapter.live["external_ids"]), 4)

    def test_unledgered_mapping_blocks_before_upload(self) -> None:
        self.adapter._commit({"records": self.bundle["packets"][0]["rows"]})
        with self.assertRaisesRegex(ValueError, "UNLEDGERED_OR_WRONG_MAPPING"):
            self.run_apply()
        self.assertFalse(self.adapter.uploads)

    def test_owner_or_revision_drift_blocks_before_upload(self) -> None:
        self.adapter.live["clients"][0]["revision"] = 8
        with self.assertRaisesRegex(ValueError, "TARGET_LIVE_DRIFT"):
            self.run_apply()
        self.assertFalse(self.adapter.uploads)
        self.adapter.live["clients"][0]["revision"] = 7
        self.adapter.live["client_contacts"].append(native(
            "301", network_id="1", active="true", kind="phone",
            client_id="201", normalized_value="+79990000001"))
        with self.assertRaisesRegex(ValueError, "TARGET_LIVE_DRIFT"):
            self.run_apply()
        self.assertFalse(self.adapter.uploads)


class BundlePreflightTest(unittest.TestCase):
    """The mutable private files must match an independently reviewed hash."""

    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.root.chmod(0o700)

    def directory(self, relative: str) -> Path:
        path = self.root / relative
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
        for parent in (path, *[p for p in path.parents if p != self.root and
                               self.root in p.parents]):
            parent.chmod(0o700)
        return path

    def write(self, relative: str, value: object) -> tuple[Path, str]:
        path = self.root / relative
        self.directory(str(path.parent.relative_to(self.root)))
        body = (value if isinstance(value, bytes) else
                json.dumps(value, ensure_ascii=False, sort_keys=True,
                           separators=(",", ":")).encode() + b"\n")
        path.write_bytes(body)
        path.chmod(0o600)
        return path, hashlib.sha256(body).hexdigest()

    def fixture(self):
        source_root = self.directory("sources")
        stage_root = self.directory("trusted-stages")
        ui_root = self.directory("private/ui")
        private = self.directory("private")
        self.directory("private/stages")
        self.directory("private/packets")
        source_manifest = {}
        source_rows = {}
        ui_ids = {}
        for index, tenant in enumerate(runner.ALL_TENANTS):
            number = f"7999000000{index + 1}"
            ui_ids[tenant] = str(900 + index)
            xls_body = f"synthetic-{tenant}".encode()
            if tenant in runner.TENANTS:
                xls, xls_sha = self.write(f"sources/{tenant}/clients.xls", xls_body)
            else:
                xls_sha = hashlib.sha256(xls_body).hexdigest()
            row = {"sourceKind": "yclients_client_report",
                   "sourceBranchYclientsId": tenant,
                   "sourceKey": f"{index + 1:064x}",
                   "sourceFileSha256": xls_sha, "excelRow": 2,
                   "contentHash": f"{index + 10:064x}",
                   "fields": {"first_name": "Иван", "last_name": "Иванов",
                              "middle_name": "", "phone": "+" + number}}
            source_rows[tenant] = row
            stage_path = (f"trusted-stages/{tenant}.jsonl" if tenant in runner.TENANTS
                          else "private/stages/710247.jsonl")
            stage_body = json.dumps(source_rows[tenant], ensure_ascii=False).encode() + b"\n"
            _, stage_sha = self.write(stage_path, stage_body)
            ui = {"branch_yclients_id": tenant, "count": 1,
                  "records": [{"source_id": ui_ids[tenant], "name": "Иванов И.",
                               "row_text": ("Иванов И.\t+7 " + number[1:4] +
                                            " " + number[4:7] + "-" + number[7:9] +
                                            "-" + number[9:11])}]}
            _, ui_sha = self.write(f"private/ui/{tenant}.json", ui)
            source_manifest[tenant] = {"xlsSha256": xls_sha,
                                       "stageSha256": stage_sha,
                                       "uiSnapshotSha256": ui_sha}
        selected = source_rows["1039752"]
        selected_phone = "79990000001"
        proof = {"format": runner.PROOF_FORMAT, "networkId": runner.NETWORK_ID,
                 "sourceManifest": source_manifest,
                 "matches": [{"sourceTenant": "1039752",
                              "sourceKey": selected["sourceKey"],
                              "sourceFileSha256": selected["sourceFileSha256"],
                              "excelRow": 2, "contentHash": selected["contentHash"],
                              "sourceFullName": "Иванов Иван",
                              "normalizedPhone": "+" + selected_phone,
                              "sourceUiId": ui_ids["1039752"],
                              "targetClientId": "200", "expectedRevision": 7,
                              "targetFullName": "Иванов Иван Отчество"}]}
        proof_path, proof_sha = self.write("private/proof.json", proof)
        crm = {"format": "epilaniya.amocrm-reconciliation-snapshot.v1",
               "networkId": runner.NETWORK_ID, "atomic": False,
               "clients": [{"id": "200", "active": True,
                            "mergedIntoId": None,
                            "fullName": "Иванов Иван Отчество"}],
               "clientContacts": [{"kind": "phone", "active": True,
                                   "clientId": "200",
                                   "normalizedValue": "+" + selected_phone}]}
        crm_path, crm_sha = self.write("private/crm-snapshot.json", crm)
        revisions_path, revisions_sha = self.write(
            "private/revisions.json", {"networkId": runner.NETWORK_ID,
                                       "revisions": {"200": 7}})
        visits_path, visits_sha = self.write(
            "private/visits.json", {"networkId": runner.NETWORK_ID,
                                    "format": "epilaniya.yclients-visit-link-snapshot.v1",
                                    "count": 1, "visits": [{
                                        "sourceKey": "f" * 64,
                                        "clientSourceKey": selected["sourceKey"],
                                        "branchId": runner.BRANCH_IDS["1039752"],
                                        "reviewState": "client_candidate",
                                        "correctedClientId": None,
                                        "revision": 1}]})
        packet_row = {"module": "yclients_client_links",
                      "externalId": selected["sourceKey"],
                      "data": {"branch_id": runner.BRANCH_IDS["1039752"],
                               "source_file_sha256": selected["sourceFileSha256"],
                               "source_row_start": "2",
                               "content_hash": selected["contentHash"],
                               "full_name": "Иванов Иван",
                               "phone": "+" + selected_phone,
                               "decision": "link", "target_client_id": "200",
                               "expected_revision": 7}}
        packet_name = "1039752/client-phone-subset-001.json"
        packet_path, packet_sha = self.write("private/packets/" + packet_name,
                                             [packet_row])
        tenants = {}
        for tenant in runner.TENANTS:
            tenants[tenant] = {"branchId": runner.BRANCH_IDS[tenant],
                               "source": {"xlsSha256":
                                          source_manifest[tenant]["xlsSha256"],
                                          "stageSha256":
                                          source_manifest[tenant]["stageSha256"],
                                          "rows": 1},
                               "mappingVersion":
                                   f"yclients-clients-{tenant}-20260927-phone-subset-v3",
                               "candidateRows": 1 if tenant == "1039752" else 0,
                               "packets": ([{"name": packet_name,
                                             "sha256": packet_sha,
                                             "bytes": packet_path.stat().st_size,
                                             "rows": 1}] if tenant == "1039752" else [])}
        manifest = {"format": runner.MANIFEST_FORMAT,
                    "networkId": runner.NETWORK_ID, "proofSha256": proof_sha,
                    "crmSnapshotSha256": crm_sha,
                    "revisionsSha256": revisions_sha,
                    "visitSnapshotSha256": visits_sha,
                    "candidateRows": 1, "tenants": tenants}
        manifest_path, manifest_sha = self.write("private/packets/manifest.json",
                                                  manifest)
        args = (manifest_path, proof_path, source_root, stage_root, ui_root,
                crm_path, revisions_path, visits_path)
        return args, manifest_sha, packet_path, source_rows, source_manifest

    def test_exact_bundle_preflight_and_packet_tamper(self) -> None:
        args, manifest_sha, packet_path, source_rows, source_manifest = self.fixture()
        with patch.object(runner.source_tools, "load_pinned_xls_rows",
                          return_value=[]), patch.object(
                              runner.source_tools, "parse_clients",
                              side_effect=lambda _rows, _sha, tenant: [source_rows[tenant]]), \
                patch.dict(runner.source_tools.SOURCE_PINS, {
                    tenant: (source_manifest[tenant]["xlsSha256"], 1)
                    for tenant in runner.TENANTS}), \
                patch.dict(runner.short.STAGE_SHA256, {
                    tenant: source_manifest[tenant]["stageSha256"]
                    for tenant in runner.TENANTS}), \
                patch.object(runner, "FOURTH_XLS_SHA256",
                             source_manifest["710247"]["xlsSha256"]), \
                patch.object(runner, "FOURTH_STAGE_SHA256",
                             source_manifest["710247"]["stageSha256"]):
            bundle = runner.load_bundle(*args, manifest_sha256=manifest_sha,
                                        expected_rows=1, expected_visits=1)
            self.assertEqual(bundle["counts"]["clientRows"], 1)
            packet_path.write_bytes(packet_path.read_bytes() + b" ")
            with self.assertRaisesRegex(ValueError, "PACKET_SHA256_MISMATCH"):
                runner.load_bundle(*args, manifest_sha256=manifest_sha,
                                   expected_rows=1, expected_visits=1)

    def test_ui_phone_requires_one_distinct_whole_tab_field(self) -> None:
        row = {"source_id": "1", "name": "И.",
               "row_text": "И.\t+7 999 000-00-01\t2026-09-27"}
        self.assertEqual(runner._ui_phones(row), {"79990000001"})
        row["row_text"] = "И. +7 999 000-00-01\t2026-09-27"
        self.assertEqual(runner._ui_phones(row), set())
        row["row_text"] = "+7 999 000-00-01\t+7 999 000-00-02"
        self.assertEqual(runner._ui_phones(row), set())
        row["row_text"] = "+7 999 000-00-01\t+7 999 000-00-01"
        self.assertEqual(runner._ui_phones(row), {"79990000001"})

    def test_reviewed_cohort_defaults(self) -> None:
        self.assertEqual(runner.load_bundle.__kwdefaults__["expected_rows"], 136)
        self.assertEqual(runner.load_bundle.__kwdefaults__["expected_visits"], 1257)


if __name__ == "__main__":
    unittest.main()
