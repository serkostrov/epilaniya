import copy
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/migration"))
from scripts.migration.yclients import run_yclients_visit_links as links


def row(visit_id="101", source_key="a" * 64, client_id="201",
        branch_id=links.BRANCH_IDS["710247"]):
    return {"visitId": visit_id, "sourceKey": source_key,
            "clientId": client_id, "clientSourceKey": "b" * 64,
            "expectedRevision": 3, "branchId": branch_id,
            "evidence": "UNIQUE_PHONE", "matchPhone": "79991112233",
            "matchNameTokens": []}


def plan(rows=None, source_tenant="710247"):
    return {"format": links.PLAN_FORMAT, "networkId": "401",
            "sourceSnapshotSha256": "c" * 64,
            "visitSnapshotSha256": "d" * 64,
            "sourceBranchYclientsId": source_tenant,
            "targetBranchId": links.BRANCH_IDS[source_tenant],
            "rows": rows if rows is not None else [row(branch_id=links.BRANCH_IDS[source_tenant])]}


class FakeAdapter:
    def __init__(self, source, ledger_path):
        self.source = source
        self.ledger_path = ledger_path
        self.visits = {}
        self.clients = {}
        self.mappings = {}
        self.visit_mappings = {}
        self.branch_mappings = [source["targetBranchId"]]
        self.active_branch_ids = [source["targetBranchId"]]
        self.network_record = {"recordID": source["networkId"],
                               "code": "EPILANIYA_MIGRATION_20260925", "active": "true"}
        self.branch_record = {"recordID": source["targetBranchId"],
                              "networkId": source["networkId"],
                              "code": "YC-" + source["sourceBranchYclientsId"],
                              "active": "true"}
        for item in source["rows"]:
            self.visits[item["visitId"]] = {
                "recordID": item["visitId"], "networkId": source["networkId"],
                "revision": item["expectedRevision"], "branchId": item["branchId"],
                "sourceKey": item["sourceKey"],
                "clientSourceKey": item["clientSourceKey"],
                "reviewState": "client_candidate", "operatorCorrection": None,
                "sourceVisit": {"phone": "+7 999 111-22-33",
                                "client_name": "Test Person"},
                "clientName": "Test Person"}
            self.clients[item["clientId"]] = {
                "recordID": item["clientId"], "networkId": source["networkId"],
                "active": "true", "mergedIntoId": None,
                "fullName": "Test Person"}
            self.mappings[item["clientSourceKey"]] = [item["clientId"]]
            self.visit_mappings[item["sourceKey"]] = [item["visitId"]]
        self.phone_owner_ids = [source["rows"][0]["clientId"]]
        self.receipts = {}
        self.audit_rows = {}
        self.commands = []
        self.unknown_after_commit = False
        self.unknown_before_commit = False
        self.concurrent_once = False

    def actor_id(self):
        return "7"

    def network(self, network_id):
        assert network_id == self.source["networkId"]
        return copy.deepcopy(self.network_record)

    def branch(self, network_id, branch_id):
        assert network_id == self.source["networkId"]
        assert branch_id == self.source["targetBranchId"]
        return copy.deepcopy(self.branch_record)

    def active_branches(self, network_id, code):
        assert network_id == self.source["networkId"]
        assert code == "YC-" + self.source["sourceBranchYclientsId"]
        return copy.deepcopy(self.active_branch_ids)

    def visit(self, network_id, record_id):
        assert network_id == self.source["networkId"]
        return copy.deepcopy(self.visits.get(record_id))

    def client(self, network_id, record_id):
        assert network_id == self.source["networkId"]
        return copy.deepcopy(self.clients.get(record_id))

    def mapping(self, network_id, source_tenant, source_key, entity_kind="clients"):
        assert network_id == self.source["networkId"]
        assert source_tenant == self.source["sourceBranchYclientsId"]
        if entity_kind == "branches":
            assert source_key == source_tenant
            return copy.deepcopy(self.branch_mappings)
        if entity_kind == "legacy_visits":
            return copy.deepcopy(self.visit_mappings.get(source_key, []))
        assert entity_kind == "clients"
        return copy.deepcopy(self.mappings.get(source_key, []))

    def phone_owners(self, network_id, number):
        assert network_id == self.source["networkId"]
        assert number == "79991112233"
        return copy.deepcopy(self.phone_owner_ids)

    def receipt(self, network_id, key):
        assert network_id == self.source["networkId"]
        return copy.deepcopy(self.receipts.get(key))

    def audits(self, network_id, visit_id, operation_id):
        assert network_id == self.source["networkId"]
        return copy.deepcopy(self.audit_rows.get((visit_id, operation_id), []))

    def command(self, key, request):
        # The exact envelope must already be durable before a simulated POST.
        saved = links.read_ledger(self.ledger_path)
        entry = saved["requests"][request["legacyVisitId"]]
        assert entry["envelope"]["operationKey"] == key
        assert entry["envelope"]["request"] == request
        prior_for_visit = sum(command[1]["legacyVisitId"] == request["legacyVisitId"]
                              for command in self.commands)
        assert entry["attempts"] == prior_for_visit + 1
        self.commands.append((key, copy.deepcopy(request)))
        if self.unknown_before_commit:
            self.unknown_before_commit = False
            raise TimeoutError("synthetic lost request")
        if self.concurrent_once:
            self.concurrent_once = False
            self.receipts[key] = {
                "operationKey": key, "actorId": "7", "command": "WF-34",
                "requestHash": links.digest({"code": "WF-34", "request": request}),
                "status": 409, "response": {"ok": False,
                                           "error": {"code": "CONCURRENT_UPDATE"}}}
            return {"httpStatus": 409, "body": self.receipts[key]["response"]}
        visit = self.visits[request["legacyVisitId"]]
        before = {"revision": visit["revision"], "operator_correction_json": {}}
        visit["revision"] += 1
        visit["operatorCorrection"] = {"clientId": request["patch"]["clientId"]}
        after = {"revision": visit["revision"],
                 "operator_correction_json": {"clientId": request["patch"]["clientId"]}}
        operation_id = "501"
        self.audit_rows[(request["legacyVisitId"], operation_id)] = [{
            "networkId": request["networkId"], "actorId": "7",
            "entityKind": "legacy_visits", "recordId": request["legacyVisitId"],
            "actionCode": "operator_correct", "reason": request["reason"],
            "before": before, "after": after}]
        self.receipts[key] = {
            "operationKey": key, "actorId": "7", "command": "WF-34",
            "requestHash": links.digest({"code": "WF-34", "request": request}),
            "status": 200, "response": {"ok": True, "operationId": operation_id,
                                       "result": {"legacyVisit": {
                                           "recordID": request["legacyVisitId"],
                                           "revision": visit["revision"],
                                           "effective_client_id": request["patch"]["clientId"]}}}}
        if self.unknown_after_commit:
            self.unknown_after_commit = False
            raise TimeoutError("synthetic lost response")
        return {"httpStatus": 200, "body": {"ok": True}}


class LinkRunnerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.plan_path = self.directory / "plan.json"
        self.state_path = self.directory / "ledger.json"
        self.plan = plan()
        self._save_plan(self.plan)
        self.loaded, self.raw_hash, self.plan_hash, self.rows_hash = links.load_plan(self.plan_path)
        self.state = links.expected_ledger(self.loaded, self.plan_path,
                                           self.raw_hash, self.plan_hash,
                                           self.rows_hash, "7", "/backup/one",
                                           {"database.dump": "e" * 64,
                                            "runtime-private.tar.gz": "f" * 64})
        links.atomic_json(self.state_path, self.state)
        self.adapter = FakeAdapter(self.loaded, self.state_path)

    def _save_plan(self, value):
        self.plan_path.write_bytes(links.canonical(value) + b"\n")
        os.chmod(self.plan_path, 0o600)

    def _run(self, state=None, apply=True):
        return links.run(self.adapter, self.loaded, state if state is not None else self.state,
                         self.state_path, apply=apply, plan_hash=self.raw_hash)

    def test_inspect_is_read_only_and_checks_fresh_context(self):
        result = self._run(apply=False)
        self.assertEqual(result["ready"], 1)
        self.assertEqual(result["verified"], 0)
        self.assertEqual(self.adapter.commands, [])
        self.assertEqual(links.read_ledger(self.state_path)["requests"], {})

    def test_each_pinned_tenant_keeps_exact_proof_and_checkpoint_readback(self):
        for tenant in links.BRANCH_IDS:
            with self.subTest(tenant=tenant):
                source = plan(source_tenant=tenant)
                self._save_plan(source)
                loaded, raw_hash, canonical_hash, rows_hash = links.load_plan(self.plan_path)
                state = links.expected_ledger(loaded, self.plan_path, raw_hash,
                                              canonical_hash, rows_hash, "7", "/backup/one",
                                              {"database.dump": "e" * 64,
                                               "runtime-private.tar.gz": "f" * 64})
                links.atomic_json(self.state_path, state)
                adapter = FakeAdapter(loaded, self.state_path)
                result = links.run(adapter, loaded, state, self.state_path,
                                   apply=True, plan_hash=raw_hash)
                self.assertEqual(result["finalReadbackVerified"], 1)
                self.assertEqual(len(adapter.commands), 1)
                evidence = adapter.commands[0][1]["matchEvidence"]
                self.assertEqual(evidence["sourceTenant"], tenant)
                self.assertEqual(evidence["expectedBranchCode"], f"YC-{tenant}")
                self.assertTrue(links.read_ledger(self.state_path)["requests"]["101"]["verified"])

    def test_new_tenant_plan_requires_pinned_branch_and_offline_format_cannot_apply(self):
        source = plan(source_tenant="705004")
        source["targetBranchId"] = links.BRANCH_IDS["710247"]
        self._save_plan(source)
        with self.assertRaisesRegex(ValueError, "LINK_PLAN_BRANCH_PIN_MISMATCH"):
            links.load_plan(self.plan_path)
        source["format"] = "epilaniya.yclients-visit-link-offline-preflight.v1"
        self._save_plan(source)
        with self.assertRaisesRegex(ValueError, "LINK_PLAN_FORMAT_INVALID"):
            links.load_plan(self.plan_path)
        with self.assertRaisesRegex(ValueError, "LINK_PLAN_LIVE_CONTEXT_INVALID"):
            links.run(self.adapter, source, self.state, self.state_path,
                      apply=True, plan_hash=self.raw_hash)
        self.assertEqual(self.adapter.commands, [])
        self.assertEqual(links.default_ledger_dir("710247").name,
                         "yclients-visit-link-ledger")
        self.assertEqual(links.default_ledger_dir("705004").name,
                         "yclients-visit-link-ledger-705004")

    def test_missing_live_network_branch_visit_or_client_mapping_blocks_post(self):
        for mutate, code in [
            (lambda a: a.network_record.update(active="false"),
             "LINK_BRANCH_LIVE_IDENTITY_DRIFT"),
            (lambda a: a.branch_record.update(code="YC-705004"),
             "LINK_BRANCH_LIVE_IDENTITY_DRIFT"),
            (lambda a: a.branch_mappings.clear(),
             "LINK_BRANCH_LIVE_IDENTITY_DRIFT"),
            (lambda a: a.active_branch_ids.append("999"),
             "LINK_BRANCH_LIVE_IDENTITY_DRIFT"),
            (lambda a: a.visits.clear(),
             "LINK_VISIT_LIVE_IDENTITY_DRIFT"),
            (lambda a: a.visit_mappings.clear(),
             "LINK_VISIT_SOURCE_MAPPING_DRIFT"),
            (lambda a: a.mappings.clear(),
             "LINK_CLIENT_SOURCE_MAPPING_DRIFT"),
        ]:
            with self.subTest(code=code):
                adapter = FakeAdapter(self.loaded, self.state_path)
                mutate(adapter)
                with self.assertRaisesRegex(ValueError, code):
                    links.run(adapter, self.loaded, self.state, self.state_path,
                              apply=True, plan_hash=self.raw_hash)
                self.assertEqual(adapter.commands, [])
                self.assertEqual(links.read_ledger(self.state_path)["requests"], {})

    def test_live_phone_lookup_normalizes_seven_and_eight_and_rejects_drift(self):
        adapter = object.__new__(links.LiveAdapter)
        adapter.registry = {"modules": {"client_contacts": {
            "moduleID": "11", "table": "contact_rows"}}}
        adapter.namespace_id = "1"
        queries = []
        rows = [{"clientId": "201", "normalizedValue": "+7 (999) 111-22-33"},
                {"clientId": "201", "normalizedValue": "89991112233"}]
        adapter._query = lambda sql: queries.append(sql) or rows
        self.assertEqual(adapter.phone_owners("401", "79991112233"), ["201"])
        self.assertIn("regexp_replace", queries[0])
        rows.append({"clientId": "202", "normalizedValue": "79991112233"})
        self.assertEqual(adapter.phone_owners("401", "79991112233"), ["201", "202"])
        rows[0]["normalizedValue"] = "+79991112234"
        with self.assertRaisesRegex(ValueError, "LINK_PHONE_CONTACT_INVALID"):
            adapter.phone_owners("401", "79991112233")

    def test_unknown_after_commit_uses_receipt_without_second_post(self):
        self.adapter.unknown_after_commit = True
        with self.assertRaisesRegex(RuntimeError, "OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE"):
            self._run()
        saved = links.read_ledger(self.state_path)
        original = copy.deepcopy(saved["requests"]["101"]["envelope"])
        self.assertEqual(saved["requests"]["101"]["attempts"], 1)
        result = self._run(saved)
        self.assertEqual(result["verified"], 1)
        self.assertEqual(result["finalReadbackVerified"], 1)
        self.assertEqual(len(self.adapter.commands), 1)
        self.assertEqual(links.read_ledger(self.state_path)["requests"]["101"]["envelope"],
                         original)
        self.assertEqual(self.state_path.stat().st_mode & 0o777, 0o600)

    def test_unknown_before_commit_replays_identical_key_and_body(self):
        self.adapter.unknown_before_commit = True
        with self.assertRaisesRegex(RuntimeError, "OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE"):
            self._run()
        saved = links.read_ledger(self.state_path)
        result = self._run(saved)
        self.assertEqual(result["verified"], 1)
        self.assertEqual(len(self.adapter.commands), 2)
        self.assertEqual(self.adapter.commands[0], self.adapter.commands[1])
        self.assertEqual(links.read_ledger(self.state_path)["requests"]["101"]["attempts"], 2)

    def test_command_envelope_binds_exact_match_evidence(self):
        request = links.envelope("401", self.raw_hash, row())["request"]
        self.assertEqual(request["matchEvidence"], {
            "sourceKey": "a" * 64, "clientSourceKey": "b" * 64,
            "sourceTenant": "710247", "expectedPhone": "79991112233",
            "evidence": "UNIQUE_PHONE", "matchNameTokens": [],
            "expectedBranchCode": "YC-710247"})

    def test_concurrent_receipt_retries_same_envelope_only_after_fresh_checks(self):
        self.adapter.concurrent_once = True
        with self.assertRaisesRegex(RuntimeError, "CONCURRENT_RETRY_SAME_ENVELOPE"):
            self._run()
        saved = links.read_ledger(self.state_path)
        original = copy.deepcopy(saved["requests"]["101"]["envelope"])
        self.adapter.visits["101"]["revision"] += 1
        with self.assertRaisesRegex(ValueError, "LINK_VISIT_REVISION_DRIFT"):
            self._run(saved)
        self.assertEqual(len(self.adapter.commands), 1)
        self.adapter.visits["101"]["revision"] -= 1
        self.assertEqual(self._run(saved)["verified"], 1)
        self.assertEqual(self.adapter.commands[0], self.adapter.commands[1])
        self.assertEqual(links.read_ledger(self.state_path)["requests"]["101"]["envelope"],
                         original)

    def test_apply_reports_progress_and_final_readback_for_every_row(self):
        second = row("102", "e" * 64, "201")
        self.loaded["rows"].append(second)
        self.adapter.visits["102"] = {**self.adapter.visits["101"],
                                       "recordID": "102", "sourceKey": "e" * 64}
        self.adapter.visit_mappings["e" * 64] = ["102"]
        progress = []
        result = links.run(self.adapter, self.loaded, self.state, self.state_path,
                           apply=True, plan_hash=self.raw_hash,
                           progress=lambda phase, done, total: progress.append(
                               (phase, done, total)))
        self.assertEqual(result["finalReadbackVerified"], 2)
        self.assertEqual(progress, [("commands", 2, 2), ("finalReadback", 2, 2)])
        self.assertEqual(len(self.adapter.commands), 2)

    def test_pilot_verifies_one_command_and_resume_finishes_original_plan(self):
        second = row("102", "e" * 64, "201")
        self.loaded["rows"].append(second)
        self.adapter.visits["102"] = {**self.adapter.visits["101"],
                                       "recordID": "102", "sourceKey": "e" * 64}
        self.adapter.visit_mappings["e" * 64] = ["102"]
        pilot = links.run(self.adapter, self.loaded, self.state, self.state_path,
                          apply=True, plan_hash=self.raw_hash, max_new_commands=1)
        self.assertEqual(pilot["mode"], "apply-pilot")
        self.assertEqual(pilot["newCommandsVerified"], 1)
        self.assertEqual(pilot["processed"], 1)
        self.assertEqual(len(self.adapter.commands), 1)
        saved = links.read_ledger(self.state_path)
        result = links.run(self.adapter, self.loaded, saved, self.state_path,
                           apply=True, plan_hash=self.raw_hash)
        self.assertEqual(result["finalReadbackVerified"], 2)
        self.assertEqual(len(self.adapter.commands), 2)

    def test_late_revision_or_different_corrected_client_blocks_post(self):
        self.adapter.visits["101"]["revision"] += 1
        with self.assertRaisesRegex(ValueError, "LINK_VISIT_REVISION_DRIFT"):
            self._run()
        self.adapter.visits["101"]["revision"] -= 1
        self.adapter.visits["101"]["operatorCorrection"] = {"clientId": "999"}
        with self.assertRaisesRegex(ValueError, "LINK_VISIT_ALREADY_CORRECTED"):
            self._run()
        self.assertEqual(self.adapter.commands, [])

    def test_client_mapping_and_branch_drift_block_post(self):
        self.adapter.mappings["b" * 64] = ["202"]
        with self.assertRaisesRegex(ValueError, "LINK_CLIENT_SOURCE_MAPPING_DRIFT"):
            self._run()
        self.adapter.mappings["b" * 64] = ["201"]
        self.adapter.visits["101"]["branchId"] = "302"
        with self.assertRaisesRegex(ValueError, "LINK_VISIT_LIVE_IDENTITY_DRIFT"):
            self._run()
        self.assertEqual(self.adapter.commands, [])

    def test_live_phone_owner_and_client_state_block_post(self):
        self.adapter.phone_owner_ids = ["202"]
        with self.assertRaisesRegex(ValueError, "LINK_LIVE_PHONE_OWNER_DRIFT"):
            self._run()
        self.adapter.phone_owner_ids = ["201"]
        self.adapter.clients["201"]["active"] = "false"
        with self.assertRaisesRegex(ValueError, "LINK_CLIENT_LIVE_NETWORK_DRIFT"):
            self._run()
        self.assertEqual(self.adapter.commands, [])

    def test_shared_phone_requires_exact_live_name_tokens(self):
        shared = row()
        shared["evidence"] = "EXACT_PHONE_AND_NAME"
        shared["matchNameTokens"] = ["person", "test"]
        self.loaded["rows"] = [shared]
        self.plan_hash = links.digest(self.loaded)
        self.adapter.phone_owner_ids = []  # shared phone can lack a CRM contact
        self.assertEqual(self._run(apply=False)["ready"], 1)
        self.adapter.clients["201"]["fullName"] = "Other Person"
        with self.assertRaisesRegex(ValueError, "LINK_LIVE_SHARED_NAME_DRIFT"):
            self._run(apply=False)
        self.adapter.clients["201"]["fullName"] = "Test Person"
        self.adapter.visits["101"]["clientName"] = "Other Person"
        with self.assertRaisesRegex(ValueError, "LINK_LIVE_SHARED_NAME_DRIFT"):
            self._run(apply=False)

    def test_old_plan_can_inspect_but_cannot_apply(self):
        old = copy.deepcopy(self.loaded)
        del old["rows"][0]["matchPhone"]
        del old["rows"][0]["matchNameTokens"]
        self._save_plan(old)
        loaded, *_ = links.load_plan(self.plan_path)
        self.assertEqual(loaded["rows"][0]["evidence"], "UNIQUE_PHONE")
        with self.assertRaisesRegex(ValueError, "LINK_PLAN_LIVE_PROOF_REQUIRED"):
            links.require_apply_evidence(loaded)

    def test_missing_audit_fails_readback_and_preserves_pending_ledger(self):
        original_audits = self.adapter.audits
        self.adapter.audits = lambda *_: []
        with self.assertRaisesRegex(ValueError, "LINK_WF34_AUDIT_MISSING"):
            self._run()
        self.adapter.audits = original_audits
        saved = links.read_ledger(self.state_path)
        self.assertFalse(saved["requests"]["101"]["verified"])
        self.assertEqual(self._run(saved)["verified"], 1)
        self.assertEqual(len(self.adapter.commands), 1)

    def test_plan_or_ledger_context_change_is_rejected(self):
        self._save_plan({**self.plan, "visitSnapshotSha256": "e" * 64})
        with self.assertRaisesRegex(ValueError, "LINK_PLAN_FILE_CHANGED_DURING_RUN"):
            self._run()
        self._save_plan(self.plan)
        changed = copy.deepcopy(self.state)
        changed["actorId"] = "8"
        with self.assertRaisesRegex(ValueError, "LINK_LEDGER_CONTEXT_DRIFT"):
            links.validate_ledger(changed, self.state, self.loaded)
        changed = copy.deepcopy(self.state)
        changed["requests"]["101"] = {"envelope": links.envelope("401", self.raw_hash, row()),
                                         "attempts": 0, "verified": False}
        changed["requests"]["101"]["envelope"]["request"]["patch"]["clientId"] = "202"
        with self.assertRaisesRegex(ValueError, "LINK_LEDGER_REQUEST_DRIFT"):
            links.validate_ledger(changed, self.state, self.loaded)

    def test_duplicate_source_identity_rejected(self):
        duplicate = plan([row(), row("102", "a" * 64, "202")])
        self._save_plan(duplicate)
        with self.assertRaisesRegex(ValueError, "LINK_PLAN_ROW_IDENTITY_INVALID"):
            links.load_plan(self.plan_path)

    def test_backup_must_be_private_and_archive_readable(self):
        backup_dir = self.directory / ".runtime/backups/20260926T100000Z"
        backup_dir.mkdir(parents=True, mode=0o700)
        database = backup_dir / "database.dump"
        database.write_bytes(b"synthetic pg_dump")
        os.chmod(database, 0o600)
        private = backup_dir / "runtime-private.tar.gz"
        with tarfile.open(private, "w:gz") as archive:
            import io
            item = tarfile.TarInfo("environment.json")
            item.size = 2
            archive.addfile(item, io.BytesIO(b"{}"))
        os.chmod(private, 0o600)
        with patch.object(links, "ROOT", self.directory), patch.object(
                links.subprocess, "run") as restore:
            reference, hashes = links.backup(backup_dir)
            self.assertEqual(reference, str(backup_dir.resolve()))
            self.assertEqual(set(hashes), {"database.dump", "runtime-private.tar.gz"})
            restore.assert_called_once()
            os.chmod(private, 0o644)
            with self.assertRaisesRegex(ValueError, "LINK_PRIVATE_FILE_REQUIRED"):
                links.backup(backup_dir)


if __name__ == "__main__":
    unittest.main()
