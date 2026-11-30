"""Synthetic unknown-outcome checks for the guarded service-assignment runner.

No CRM, source provider, production token, or private fixture is contacted.
"""

import copy
import unittest
from unittest.mock import patch

from scripts.migration.yclients import apply_staff_service_candidates as runner


PAIR = "8000000000000168812:8000000000000000100"
ITEM = {
    "pairKey": PAIR,
    "sourceRow": 20,
    "sourceStaffId": "4135968",
    "sourceServiceId": "10088628",
    "employeeId": "8000000000000168812",
    "serviceId": "8000000000000000100",
    "offerId": "8000000000000000200",
    "body": {"values": {"employee_id": "8000000000000168812",
                        "service_id": "8000000000000000100", "active": True}},
}


class StaffServiceCandidateRunnerTests(unittest.TestCase):
    def ledger(self):
        return {"backupReference": "/private/backup", "invariantHash": "pinned",
                "intents": {}}

    @staticmethod
    def record():
        return {"id": "8000000000000999999", "values": {
            "employee_id": [ITEM["employeeId"]],
            "service_id": [ITEM["serviceId"]], "active": [True]}}

    def test_unknown_post_committed_is_read_back_without_second_post(self):
        ledger = self.ledger()
        actual = {}
        journal = []
        posts = []

        def write(payload):
            journal.append(copy.deepcopy(payload))

        def http(path, method="GET", body=None):
            if method == "POST":
                # Exact body and context are durable before the first POST.
                self.assertEqual(journal[-1]["intents"][PAIR]["body"], body)
                posts.append(copy.deepcopy(body))
                actual[PAIR] = self.record()
                raise runner.GuardError("DOMAIN_OUTCOME_UNKNOWN")
            self.assertEqual(path.split("?")[0].split("/")[-1],
                             self.record()["id"])
            return {"recordID": self.record()["id"],
                    "network_id": runner.NETWORK,
                    **ITEM["body"]["values"]}

        with patch.object(runner, "write_ledger", side_effect=write), \
             patch.object(runner, "recheck"), \
             patch.object(runner, "live_targets",
                          side_effect=lambda _rows, _ledger: ([], actual)), \
             patch.object(runner, "http_json", side_effect=http), \
             patch.object(runner.time, "sleep"):
            self.assertTrue(runner.apply_item(ITEM, ledger, "planhash", []))
        self.assertEqual(posts, [ITEM["body"]])
        self.assertEqual(ledger["intents"][PAIR]["recordId"], self.record()["id"])

    def test_unknown_unobserved_outcome_retries_only_identical_body_twice(self):
        ledger = self.ledger()
        journal = []
        posts = []

        def http(_path, method="GET", body=None):
            self.assertEqual(method, "POST")
            self.assertEqual(journal[0]["intents"][PAIR]["body"], body)
            posts.append(copy.deepcopy(body))
            raise runner.GuardError("DOMAIN_OUTCOME_UNKNOWN")

        with patch.object(runner, "write_ledger",
                          side_effect=lambda payload: journal.append(copy.deepcopy(payload))), \
             patch.object(runner, "recheck"), \
             patch.object(runner, "live_targets", return_value=([], {})), \
             patch.object(runner, "http_json", side_effect=http), \
             patch.object(runner.time, "sleep"):
            with self.assertRaisesRegex(runner.GuardError,
                                        "POST_OUTCOME_UNKNOWN_RESUME_SAME_LEDGER"):
                runner.apply_item(ITEM, ledger, "planhash", [])
        self.assertEqual(posts, [ITEM["body"], ITEM["body"]])
        self.assertNotIn("recordId", ledger["intents"][PAIR])

    def test_known_forbidden_does_not_retry(self):
        ledger = self.ledger()
        posts = []

        def http(_path, method="GET", body=None):
            posts.append(body)
            raise runner.GuardError("DOMAIN_HTTP_403")

        with patch.object(runner, "write_ledger"), \
             patch.object(runner, "recheck"), \
             patch.object(runner, "live_targets", return_value=([], {})), \
             patch.object(runner, "http_json", side_effect=http):
            with self.assertRaisesRegex(runner.GuardError, "DOMAIN_HTTP_403"):
                runner.apply_item(ITEM, ledger, "planhash", [])
        self.assertEqual(len(posts), 1)


if __name__ == "__main__":
    unittest.main()
