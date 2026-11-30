"""Offline adapters only: no DB, native runtime, backup process or providers."""
from copy import deepcopy
import json
import hashlib
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

from scripts.migration.yclients import run_visit_materialization as runner


def row(record_id, **values):
    return {"recordID": str(record_id), "revision": 1, "network_id": runner.NETWORK_ID, **values}


class FakeCRM:
    def __init__(self, path):
        self.path = path
        self.actor = "7"
        self.data = {handle: [] for handle in runner.HANDLES}
        self.data["networks"] = [row(runner.NETWORK_ID, code=runner.NETWORK_CODE, active=True)]
        self.data["branches"] = [row(runner.BRANCH_ID, code=runner.BRANCH_CODE, active=True, timezone=runner.TIMEZONE)]
        self.data["import_runs"] = [row("50", source_system="yclients", state="succeeded", source_files=["60"], source_checksums_json={"60": "b" * 64})]
        for i, (status, code) in enumerate(runner.STATES.items()):
            self.data["lifecycle_states"].append(row(100 + i, entity_kind="visit", code=code, active=True,
                                                       occupies_slot=code in ("booked", "confirmed"), counts_as_attended=code == "arrived"))
            source = row(200 + i, branch_id=runner.BRANCH_ID, source_key=f"{i + 1:064x}",
                         source_file_sha256="b" * 64, content_hash=f"{i + 10:064x}",
                         starts_at_local=f"2026-09-{i + 1:02}T10:00:00", status=status,
                         client_name="TEST Client", employee_name="TEST Employee", source_visit_json={"comment": "TEST note"},
                         services_json=[{"service_name": "TEST Service", "base_price_rub": 1000,
                                         "final_price_rub": None if i == 1 else 900}])
            self.data["legacy_visits"].append(source)
            self.data["external_ids"].append(row(300 + i, source_system="yclients", source_tenant=runner.SOURCE_TENANT,
                                                  entity_kind="legacy_visits", external_id=source["source_key"],
                                                  target_module="legacy_visits", target_record_id=source["recordID"], import_run_id="50"))
        self.calls = []
        self.receipts = {}
        self.backups = 0
        self.next_id = 1000
        self.fail_before = False
        self.fail_after = False
        self.reject = False
        self.reject_without_receipt = False
        self.concurrent = 0
        self.mutate_readback = False
        self.bad_preview = False
        self.bad_receipt_actor = False
        self.snapshots = 0
        self.concurrent_snapshot = None

    def actor_id(self):
        return self.actor

    def snapshot(self, network_id):
        assert network_id == runner.NETWORK_ID
        self.snapshots += 1
        return deepcopy(self.data)

    def backup(self):
        self.backups += 1
        return "private-backup"

    def receipt(self, network_id, key):
        assert network_id == runner.NETWORK_ID
        return deepcopy(self.receipts.get(key))

    def create(self, module, values):
        self.next_id += 1
        result = row(self.next_id, **values)
        self.data[module].append(result)
        return result

    def preview(self, request):
        inv = runner.inventory(self.data)
        rows = [next(r for r in inv["sources"] if r["recordID"] == item["legacyVisitId"]) for item in request["rows"]]
        plans = []
        counts = dict(requested=len(rows), alreadyImported=0, visits=0, items=0, unlinkedClients=0,
                      unlinkedEmployees=0, knownFinalAmountMinor="0", unknownAmountCount=0)
        total = 0
        for source in rows:
            existing = inv["imported"].get(source["recordID"])
            if existing:
                counts["alreadyImported"] += 1
                plans.append({"legacyVisitId": source["recordID"], "visitId": existing["recordID"], "visit": None, "items": []})
                continue
            visit, items = runner.expected_source_plan(source, inv["states"])
            visit.update(client_id=None if source["recordID"] == "201" else "9", employee_id=None)
            for item in items:
                item["service_id"] = "8"
                counts["unknownAmountCount"] += item["final_amount_minor"] is None
                total += int(item["final_amount_minor"] or 0)
            plans.append({"legacyVisitId": source["recordID"], "visitId": None, "visit": visit, "items": items})
            counts["visits"] += 1
            counts["items"] += len(items)
            counts["unlinkedClients"] += visit["client_id"] is None
            counts["unlinkedEmployees"] += 1
        counts["knownFinalAmountMinor"] = str(total)
        result = {"previewHash": runner.digest({"rows": request["rows"], "plans": plans}), "counts": counts, "visits": plans}
        if self.bad_preview:
            result["counts"]["knownFinalAmountMinor"] = "999"
        return result

    def materialize(self, preview):
        run = self.create("import_runs", dict(source_system="yclients", state="succeeded", mapping_version="ordinary-visits-v1",
                                               source_files=["60"], source_checksums_json={"60": "b" * 64}))
        visits = []
        for plan in preview["visits"]:
            if plan["visit"] is None:
                visits.append(next(v for v in self.data["visits"] if v["recordID"] == plan["visitId"]))
                continue
            source = next(r for r in self.data["legacy_visits"] if r["recordID"] == plan["legacyVisitId"])
            visit = self.create("visits", deepcopy(plan["visit"]))
            for item in plan["items"]:
                actual = self.create("visit_items", {**deepcopy(item), "visit_id": visit["recordID"]})
                if self.mutate_readback:
                    actual["duration_minutes"] = "45"
            self.create("external_ids", dict(source_system="yclients", source_tenant=runner.SOURCE_TENANT,
                                              entity_kind="visits", external_id=source["source_key"], target_module="visits",
                                              target_record_id=visit["recordID"], import_run_id=run["recordID"]))
            source["visit_id"] = visit["recordID"]
            source["revision"] += 1
            visits.append(visit)
        return {"run": run, "previewHash": preview["previewHash"], "counts": preview["counts"], "visits": visits}

    def command(self, code, key, request):
        state = json.loads(self.path.read_text())
        entries = list(state["metrics"].values())
        for batch in state["batches"].values():
            entries.extend(batch["previews"])
            if "apply" in batch:
                entries.append(batch["apply"])
        assert {"code": code, "operationKey": key, "request": request,
                "requestHash": runner.digest({"code": code, "request": request})} in [e["envelope"] for e in entries]
        assert stat.S_IMODE(self.path.stat().st_mode) == 0o600
        self.calls.append((code, key, deepcopy(request)))
        if self.concurrent_snapshot is not None:
            assert self.snapshots > self.concurrent_snapshot
            self.concurrent_snapshot = None
        receipt = {"operationKey": key, "actorId": "99" if self.bad_receipt_actor else self.actor, "command": code,
                   "requestHash": runner.digest({"code": code, "request": request}), "status": 200}
        if self.reject_without_receipt:
            return {"ok": False, "error": {"code": "ROLE_FORBIDDEN"}}
        if self.concurrent:
            self.concurrent -= 1
            self.concurrent_snapshot = self.snapshots
            receipt.update(status=409, response={"ok": False, "error": {"code": "CONCURRENT_UPDATE"}})
        elif self.reject:
            receipt.update(status=409, response={"ok": False, "error": {"code": "REVISION_CONFLICT"}})
        elif code == "WF-12":
            assert all(s.get("visit_id") for s in self.data["legacy_visits"] if s["recordID"] in state["selectedIds"])
            metrics = self.create("client_metrics", {"client_id": request["clientId"], "visits_count": "1", "no_show_count": "1"})
            receipt["response"] = {"ok": True, "result": {"metrics": metrics}}
        elif request["mode"] == "preview":
            receipt["response"] = {"ok": True, "result": self.preview(request)}
        else:
            if self.fail_before:
                self.fail_before = False
                raise TimeoutError("TEST")
            preview = self.preview({**request, "mode": "preview"})
            assert preview["previewHash"] == request["previewHash"]
            receipt["response"] = {"ok": True, "result": self.materialize(preview)}
        self.receipts[key] = deepcopy(receipt)
        if code == "WF-37" and request["mode"] == "apply" and self.fail_after:
            self.fail_after = False
            raise TimeoutError("TEST")
        return deepcopy(receipt["response"])


class VisitRunnerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "private" / "journal.json"
        self.crm = FakeCRM(self.path)
        self.count = patch.object(runner, "EXPECTED_ROWS", 4)
        self.count.start()
        self.addCleanup(self.count.stop)
        self.batch = patch.object(runner, "BATCH_SIZE", 2)
        self.batch.start()
        self.addCleanup(self.batch.stop)
        self.excluded = patch.object(runner, "EXPECTED_EXCLUDED", 0)
        self.excluded.start()
        self.addCleanup(self.excluded.stop)
        self.exclusions = patch.object(runner, "load_exclusions", return_value=[])
        self.exclusions.start()
        self.addCleanup(self.exclusions.stop)
        self.backup = patch.object(runner, "verify_backup", side_effect=lambda ref, hashes=None: (ref, {"database.dump": "a" * 64}))
        self.backup.start()
        self.addCleanup(self.backup.stop)

    def run_mode(self, mode="inspect"):
        return runner.run(self.path, mode=mode, adapter=self.crm)

    def test_inspect_is_read_only_and_aggregates_all_four_states_and_source_money(self):
        result = self.run_mode()
        self.assertEqual(result["sourceRows"], 4)
        self.assertEqual(result["knownFinalAmountMinor"], "270000")
        self.assertEqual(result["unknownAmountCount"], 1)
        self.assertEqual(len(result["stateCounts"]), 4)
        self.assertEqual(self.crm.calls, [])
        self.assertEqual(self.crm.backups, 0)
        self.assertFalse(self.path.parent.exists())

    def test_preview_journals_exact_requests_and_does_not_materialize_or_backup(self):
        result = self.run_mode("preview")
        self.assertEqual(result["previewedRows"], 4)
        self.assertEqual(result["unlinkedClients"], 1)
        self.assertEqual(result["unlinkedEmployees"], 4)
        self.assertEqual(result["previewKnownFinalAmountMinor"], "270000")
        self.assertEqual(result["previewUnknownAmountCount"], 1)
        self.assertEqual(len(self.crm.calls), 2)
        self.assertEqual(self.crm.data["visits"], [])
        self.assertEqual(self.crm.backups, 0)
        self.assertEqual(stat.S_IMODE(self.path.parent.stat().st_mode), 0o700)
        self.run_mode("preview")
        self.assertEqual(len(self.crm.calls), 2)

    def test_apply_uses_fresh_previews_then_readback_then_unique_metrics(self):
        self.run_mode("preview")
        prior_keys = {call[1] for call in self.crm.calls}
        result = self.run_mode("apply")
        self.assertEqual(result["verifiedRows"], 4)
        self.assertEqual(result["refreshedClients"], 1)
        self.assertEqual(self.crm.backups, 1)
        new_previews = [c for c in self.crm.calls if c[0] == "WF-37" and c[2]["mode"] == "preview" and c[1] not in prior_keys]
        self.assertEqual(len(new_previews), 2)
        self.assertEqual([c[0] for c in self.crm.calls][-1], "WF-12")
        self.assertTrue(all(len(c[2]["rows"]) <= 2 for c in self.crm.calls if c[0] == "WF-37"))
        before = len(self.crm.calls)
        self.crm.data["visits"][0]["note"] = "TEST user edit"
        self.crm.data["visits"][0]["revision"] += 1
        self.run_mode("apply")
        self.assertEqual(len(self.crm.calls), before)
        self.assertEqual(self.crm.data["visits"][0]["note"], "TEST user edit")

    def test_preexisting_materialization_is_skipped_and_user_edits_preserved(self):
        request = {"rows": [{"legacyVisitId": "200", "expectedRevision": 1}]}
        self.crm.materialize(self.crm.preview(request))
        self.crm.data["visits"][0]["client_name_snapshot"] = "TEST corrected"
        self.run_mode("apply")
        self.assertEqual(len(self.crm.data["visits"]), 4)
        self.assertEqual(self.crm.data["visits"][0]["client_name_snapshot"], "TEST corrected")

    def test_unknown_before_commit_replays_same_apply_envelope(self):
        self.crm.fail_before = True
        with self.assertRaisesRegex(RuntimeError, "OUTCOME_UNKNOWN"):
            self.run_mode("apply")
        failed = self.crm.calls[-1]
        with self.assertRaisesRegex(ValueError, "APPLY_PENDING"):
            self.run_mode("preview")
        self.run_mode("apply")
        repeats = [call for call in self.crm.calls if call[1] == failed[1]]
        self.assertEqual(repeats, [failed, failed])
        self.assertEqual(len(self.crm.data["visits"]), 4)

    def test_unknown_after_commit_uses_receipt_and_does_not_send_again(self):
        self.crm.fail_after = True
        with self.assertRaisesRegex(RuntimeError, "OUTCOME_UNKNOWN"):
            self.run_mode("apply")
        failed = self.crm.calls[-1]
        self.run_mode("apply")
        self.assertEqual(sum(c[1] == failed[1] for c in self.crm.calls), 1)
        self.assertEqual(len(self.crm.data["visits"]), 4)

    def test_scope_count_states_source_and_actor_drift_fail_closed(self):
        mutations = [
            lambda: self.crm.data["networks"][0].update(code="WRONG"),
            lambda: self.crm.data["branches"][0].update(active=False),
            lambda: self.crm.data["branches"][0].update(timezone="Europe/Moscow"),
            lambda: self.crm.data["legacy_visits"].pop(),
            lambda: self.crm.data["legacy_visits"][0].update(status="UNKNOWN"),
            lambda: self.crm.data["lifecycle_states"][0].update(occupies_slot=False),
            lambda: self.crm.data["import_runs"][0].update(state="failed"),
        ]
        for mutate in mutations:
            original = deepcopy(self.crm.data)
            mutate()
            with self.assertRaises(ValueError):
                self.run_mode()
            self.crm.data = original
        self.run_mode("preview")
        self.crm.actor = "8"
        with self.assertRaisesRegex(ValueError, "JOURNAL_CONTEXT_DRIFT"):
            self.run_mode("apply")
        self.crm.actor = "7"
        self.crm.data["legacy_visits"][0]["client_name"] = "TEST drift"
        with self.assertRaisesRegex(ValueError, "JOURNAL_CONTEXT_DRIFT"):
            self.run_mode("apply")

    def test_source_revision_drift_rejects_even_when_content_same(self):
        self.run_mode("preview")
        self.crm.data["legacy_visits"][0]["revision"] += 1
        with self.assertRaisesRegex(ValueError, "SOURCE_REVISION_DRIFT"):
            self.run_mode("apply")

    def test_duplicate_source_or_visit_mapping_and_source_key_reject(self):
        source = self.crm.data["legacy_visits"][0]
        self.crm.data["external_ids"].append({**self.crm.data["external_ids"][0], "recordID": "999"})
        with self.assertRaisesRegex(ValueError, "MAPPING_DUPLICATE"):
            self.run_mode()
        self.crm.data["external_ids"].pop()
        self.crm.data["legacy_visits"][1]["source_key"] = source["source_key"]
        with self.assertRaisesRegex(ValueError, "SOURCE_KEY_DUPLICATE"):
            self.run_mode()

    def test_bad_preview_and_readback_cannot_continue_to_metrics(self):
        self.crm.bad_preview = True
        with self.assertRaisesRegex(ValueError, "PREVIEW_COUNTS_CHANGED"):
            self.run_mode("apply")
        self.assertEqual(self.crm.data["visits"], [])
        self.assertEqual(self.crm.backups, 0)

    def test_fabricated_duration_is_detected_in_independent_item_readback(self):
        self.crm.mutate_readback = True
        with self.assertRaisesRegex(ValueError, "NATIVE_PLAN_READBACK_MISMATCH"):
            self.run_mode("apply")
        self.assertFalse(any(c[0] == "WF-12" for c in self.crm.calls))
        self.assertEqual(len(self.crm.data["visits"]), 2)

    def test_receipt_binding_and_known_failure_stop(self):
        self.crm.bad_receipt_actor = True
        with self.assertRaisesRegex(ValueError, "RECEIPT_CONTEXT_CONFLICT"):
            self.run_mode("preview")

    def test_known_failure_cannot_be_retried_under_new_key(self):
        self.crm.reject = True
        with self.assertRaisesRegex(ValueError, "COMMAND_REJECTED"):
            self.run_mode("preview")
        self.crm.reject = False
        with self.assertRaisesRegex(ValueError, "COMMAND_REJECTED"):
            self.run_mode("apply")
        self.assertEqual(len(self.crm.calls), 1)

    def test_negative_response_without_receipt_is_not_replayed(self):
        self.crm.reject_without_receipt = True
        with self.assertRaisesRegex(ValueError, "COMMAND_REJECTED_WITHOUT_RECEIPT"):
            self.run_mode("preview")
        self.crm.reject_without_receipt = False
        with self.assertRaisesRegex(ValueError, "COMMAND_REJECTED_WITHOUT_RECEIPT"):
            self.run_mode("apply")
        self.assertEqual(len(self.crm.calls), 1)

    def test_excludes_one_exact_member_per_pair_and_reports_partial_scope(self):
        source = self.crm.data["legacy_visits"][0]
        old = {"sourceKey": source["source_key"], "contentHash": source["content_hash"], "fileSha256": source["source_file_sha256"]}
        new = {"sourceKey": "f" * 64, "contentHash": "e" * 64, "fileSha256": "d" * 64}
        with patch.object(runner, "EXPECTED_EXCLUDED", 1), patch.object(runner, "load_exclusions", return_value=[[old, new]]):
            result = self.run_mode("apply")
            self.assertEqual(result["sourceRows"], 4)
            self.assertEqual(result["selectedRows"], 3)
            self.assertEqual(result["excludedRows"], 1)
            self.assertEqual(result["verifiedRows"], 3)
            self.assertTrue(result["selectedComplete"])
            self.assertTrue(result["partial"])
            self.assertFalse(result["wholeCohortComplete"])
            self.assertNotIn("visit_id", source)
            state = json.loads(self.path.read_text())
            self.assertEqual(state["exclusionPairs"], [[old, new]])
            self.assertEqual(state["exclusionEvidenceSha256"], runner.EXCLUSION_EVIDENCE_SHA256)
            self.assertTrue(all(item["legacyVisitId"] != source["recordID"] for call in self.crm.calls if call[0] == "WF-37" for item in call[2]["rows"]))

    def test_exclusion_accepts_verified_future_alternative_and_rejects_both_or_missing(self):
        source = self.crm.data["legacy_visits"][0]
        old = {"sourceKey": "f" * 64, "contentHash": "e" * 64, "fileSha256": "d" * 64}
        future = {"sourceKey": source["source_key"], "contentHash": source["content_hash"], "fileSha256": source["source_file_sha256"]}
        with patch.object(runner, "EXPECTED_EXCLUDED", 1), patch.object(runner, "load_exclusions", return_value=[[old, future]]):
            self.assertEqual(self.run_mode()["selectedRows"], 3)
            missing = {**old, "sourceKey": "a" * 64}
            with patch.object(runner, "load_exclusions", return_value=[[old, missing]]):
                with self.assertRaisesRegex(ValueError, "PAIR_MEMBERSHIP_INVALID"):
                    self.run_mode()
            second = self.crm.data["legacy_visits"][1]
            old["sourceKey"] = second["source_key"]
            with self.assertRaisesRegex(ValueError, "PAIR_MEMBERSHIP_INVALID"):
                self.run_mode()

    def test_exclusion_proof_and_journal_changes_fail_closed(self):
        source = self.crm.data["legacy_visits"][0]
        proof = {"sourceKey": source["source_key"], "contentHash": "f" * 64, "fileSha256": source["source_file_sha256"]}
        with patch.object(runner, "EXPECTED_EXCLUDED", 1), patch.object(runner, "load_exclusions", return_value=[[proof]]):
            with self.assertRaisesRegex(ValueError, "EXCLUSION_SOURCE_PROOF_CHANGED"):
                self.run_mode()
        self.run_mode("preview")
        state = json.loads(self.path.read_text())
        state["exclusionEvidenceSha256"] = "f" * 64
        runner.save_state(self.path, state)
        with self.assertRaisesRegex(ValueError, "JOURNAL_CONTEXT_DRIFT"):
            self.run_mode("apply")

    def test_concurrent_update_retries_same_envelope_only_and_is_bounded(self):
        self.crm.concurrent = 2
        self.run_mode("preview")
        self.assertEqual(self.crm.calls[0], self.crm.calls[1])
        self.assertEqual(self.crm.calls[1], self.crm.calls[2])

    def test_repeated_concurrent_update_requires_review(self):
        self.crm.concurrent = 3
        with self.assertRaisesRegex(ValueError, "CONCURRENT_UPDATE_REVIEW_REQUIRED"):
            self.run_mode("preview")
        self.assertEqual(len(self.crm.calls), 3)
        with self.assertRaisesRegex(ValueError, "CONCURRENT_UPDATE_REVIEW_REQUIRED"):
            self.run_mode("preview")
        self.assertEqual(len(self.crm.calls), 3)

    def test_public_or_symlinked_journal_rejected(self):
        self.path.parent.mkdir(mode=0o755)
        with self.assertRaisesRegex(ValueError, "PRIVATE_FILE_REQUIRED"):
            self.run_mode("preview")
        self.path.parent.chmod(0o700)
        target = self.path.parent / "target"
        target.write_text("{}")
        target.chmod(0o600)
        self.path.symlink_to(target)
        with self.assertRaisesRegex(ValueError, "PRIVATE_FILE_REQUIRED"):
            self.run_mode("preview")

    def test_money_and_timezone_unknowns_remain_exact(self):
        self.assertIsNone(runner.rubles(None))
        self.assertEqual(runner.rubles("0"), "0")
        self.assertEqual(runner.rubles("1 234,56"), "123456")
        self.assertEqual(runner.instant("2026-09-01T10:00:00"), "2026-09-01T07:00:00.000Z")
        for amount in (True, "-1", "1.001", 2**53):
            with self.assertRaises(ValueError):
                runner.rubles(amount)


if __name__ == "__main__":
    unittest.main()
