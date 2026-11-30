import json
import sys
import unittest
from copy import deepcopy
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.migration.yclients.catalog_safe import select_catalog


class SafeCatalogTest(unittest.TestCase):
    def test_only_consistent_unflagged_inactive_rows_are_selected(self):
        draft = {"services": [{"sourceServiceId": "10", "nameCandidates": ["Test"],
                               "categoryCandidates": ["Category"], "review": []}],
                 "offers": [{"sourceBranchId": "1", "sourceServiceId": "10",
                             "priceCandidatesMinor": [{"from": 100, "to": 100}],
                             "durationCandidatesMinutes": [30], "review": []}]}
        services, offers = select_catalog(draft)
        self.assertEqual((len(services), len(offers)), (1, 1))
        self.assertFalse(services[0]["data"]["active"])
        self.assertEqual(services[0]["data"]["base_price_minor"], "100")
        self.assertNotIn("sourceStaffIds", offers[0])
        for mutation in (
            lambda d: d["offers"][0]["review"].append("duration_review"),
            lambda d: d["offers"][0]["priceCandidatesMinor"][0].update(to=200),
            lambda d: d["offers"][0]["durationCandidatesMinutes"].append(40),
            lambda d: d["services"][0]["nameCandidates"].append("Other"),
        ):
            variant = deepcopy(draft)
            mutation(variant)
            self.assertEqual(select_catalog(variant), ([], []))


if __name__ == "__main__":
    unittest.main()
