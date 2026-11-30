import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "migration"))
import run_amocrm_lead_budgets as budget
from audit_amocrm_leads import digest


def sample(source_id: str, lead_id: str, ordinal: str, amount: str) -> dict:
    return {"sourceLeadId": source_id, "crmLeadId": lead_id,
            "crmClientId": "42", "crmBranchId": "10", "sourceCsvRecordOrdinal": ordinal,
            "sourceRowSha256": "b" * 64, "budgetMinor": amount}


def live_for(row: dict) -> dict:
    return {"leadId": row["crmLeadId"], "revision": 1, "clientId": "42",
            "branchId": "10", "sourceCsvRecordOrdinal": row["sourceCsvRecordOrdinal"],
            "sourceRowSha256": row["sourceRowSha256"],
            "sourceFileSha256": budget.SOURCE_SHA, "origin": "import",
            "budgetMinor": None}


class FakeAdapter:
    def __init__(self, current: dict, unknown_apply: bool = False):
        self.current = current
        self.receipts = {}
        self.commands = []
        self.unknown_apply = unknown_apply

    def receipt(self, network_id, key):
        self.assert_network(network_id)
        return self.receipts.get(key)

    @staticmethod
    def assert_network(network_id):
        if network_id != budget.NETWORK_ID:
            raise AssertionError("network changed")

    def command(self, code, key, request):
        if code != "WF-35":
            raise AssertionError("unexpected workflow")
        self.commands.append((key, json.loads(json.dumps(request))))
        mode = request["mode"]
        result = {"previewHash": "a" * 64, "verified": len(request["budgetUpdates"]),
                  "planned": len(request["budgetUpdates"]), "skipped": 0,
                  "applied": len(request["budgetUpdates"]) if mode == "apply" else 0}
        self.receipts[key] = {"operationKey": key, "actorId": "7",
                              "command": code, "requestHash": digest({"code": code, "request": request}),
                              "status": 200, "response": {"ok": True, "result": result}}
        if mode == "apply":
            for item in request["budgetUpdates"]:
                row = self.current[item["sourceRecordId"]]
                row["budgetMinor"] = item["budgetMinor"]
                row["revision"] += 1
            if self.unknown_apply:
                self.unknown_apply = False
                raise TimeoutError("response lost after commit")
        return {"ok": True, "result": result}


class BudgetRunner(unittest.TestCase):
    def test_budget_branch_must_equal_original_wf27_packet(self):
        row = sample("12345", "100", "2", "225000")
        original = {"12345": {"branch_id": "10", "client_id": "42",
                               "source_csv_record_ordinal": "2",
                               "source_row_sha256": "b" * 64}}
        budget.check_packet_binding([row], original)
        with self.assertRaisesRegex(ValueError, "BUDGET_PLAN_PACKET_BRANCH_MISMATCH"):
            budget.check_packet_binding([{**row, "crmBranchId": "11"}], original)

    def test_unknown_apply_recovers_same_envelope_from_receipt(self):
        rows = [sample("12345", "100", "2", "225000"),
                sample("12346", "101", "3", "0")]
        current = {row["sourceLeadId"]: live_for(row) for row in rows}
        adapter = FakeAdapter(current, unknown_apply=True)
        state = {"networkId": budget.NETWORK_ID, "actorId": "7",
                 "sourceAttachmentId": "900", "backupReference": "backup-1",
                 "packets": {}}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "ledger.json"
            with patch.object(budget, "live_rows", lambda network_id: current):
                with self.assertRaisesRegex(RuntimeError,
                                            "COMMAND_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE"):
                    budget.run(adapter, rows, state, path)
                saved = json.loads(path.read_text())
                key = budget.packet_key(rows)
                original_apply = saved["packets"][key]["apply"]["envelope"]
                self.assertEqual(len(adapter.commands), 2)
                result = budget.run(adapter, rows, saved, path)
                self.assertEqual(result["packetsVerified"], 1)
                self.assertEqual(result["confirmedAppliedInNewlyVerifiedPackets"], 2)
                self.assertEqual(len(adapter.commands), 2)  # no second POST
                self.assertEqual(json.loads(path.read_text())["packets"][key]["apply"]["envelope"], original_apply)
                self.assertEqual([current[row["sourceLeadId"]]["budgetMinor"] for row in rows],
                                 ["225000", "0"])

    def test_unjournaled_populated_value_is_rejected(self):
        row = sample("12345", "100", "2", "225000")
        current = {"12345": {**live_for(row), "budgetMinor": "225000"}}
        state = {"networkId": budget.NETWORK_ID, "actorId": "7",
                 "sourceAttachmentId": "900", "backupReference": "backup-1", "packets": {}}
        with tempfile.TemporaryDirectory() as folder:
            with patch.object(budget, "live_rows", lambda network_id: current):
                with self.assertRaisesRegex(ValueError, "BUDGET_UNJOURNALED_VALUE_FOUND"):
                    budget.run(FakeAdapter(current), [row], state,
                               Path(folder) / "ledger.json")


if __name__ == "__main__":
    unittest.main()
