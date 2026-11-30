"""Pure, synthetic identity-boundary checks for the offline phone planner."""
from __future__ import annotations

from copy import deepcopy
from pathlib import Path
import sys
import unittest


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "migration"))
from scripts.migration.yclients import prepare_yclients_phone_subset as prep  # noqa: E402


def fixture():
    tenant = "1039752"
    branch = prep.BRANCHES[tenant]
    client_key, visit_key = "a" * 64, "b" * 64
    raw_phone = "+7 912 345-67-89"
    client = {"sourceKey": client_key, "sourceBranchYclientsId": tenant,
              "sourceFileSha256": "c" * 64, "excelRow": 2, "contentHash": "d" * 64,
              "fields": {"last_name": "Gamma", "first_name": "Alpha",
                         "middle_name": "Beta", "phone": raw_phone,
                         "email": None, "additional_phone": None}}
    visit = {"sourceKey": visit_key, "sourceBranchYclientsId": tenant,
             "visit": {"phone": raw_phone, "client_name": "Gamma Alpha Beta"}}
    ui = [(tenant, {"source_id": "99", "name": "Alpha Beta",
                    "row_text": "Alpha Beta\t+7 912 345-67-89"})]
    crm = {"format": "epilaniya.amocrm-reconciliation-snapshot.v1",
           "networkId": prep.NETWORK, "atomic": False,
           "branches": [{"code": f"YC-{t}", "id": b, "active": True}
                        for t, b in prep.BRANCHES.items()],
           "clients": [{"id": "42", "active": True, "mergedIntoId": None,
                        "fullName": "Alpha Beta"}],
           "clientContacts": [{"clientId": "42", "kind": "phone", "active": True,
                               "normalizedValue": "+79123456789"}],
           "clientExternalIds": []}
    revisions = {"networkId": prep.NETWORK, "revisions": {"42": 3}}
    live = {"format": "epilaniya.yclients-visit-link-snapshot.v1",
            "networkId": prep.NETWORK, "atomic": False, "count": 1,
            "visits": [{"id": "100", "sourceKey": visit_key, "revision": 1,
                        "branchId": branch, "clientSourceKey": client_key,
                        "reviewState": "client_candidate", "correctedClientId": None}]}
    return [client], [visit], ui, crm, revisions, live


class PhoneSubsetSelectionTest(unittest.TestCase):
    def test_unique_identity_and_visit_are_selected(self):
        matches, links = prep.select(*fixture())
        self.assertEqual(len(matches), 1)
        self.assertEqual(len(links), 1)
        self.assertEqual(matches[0]["expectedRevision"], 3)
        self.assertEqual(links[0]["expectedRevision"], 1)

    def test_shared_primary_or_secondary_source_contact_fails_closed(self):
        items = fixture()
        other = deepcopy(items[0][0])
        other["sourceKey"] = "e" * 64
        items[0].append(other)
        self.assertEqual(prep.select(*items), ([], []))
        items = fixture()
        items[0][0]["fields"]["email"] = "shared@example.test"
        other = deepcopy(items[0][0])
        other["sourceKey"] = "e" * 64
        other["fields"]["phone"] = "+7 900 111-22-33"
        items[0].append(other)
        self.assertEqual(prep.select(*items), ([], []))

    def test_ambiguous_name_or_visit_context_fails_closed(self):
        items = fixture()
        items[0][0]["fields"]["middle_name"] = "Beta"
        items[0][0]["fields"]["last_name"] = "Beta"
        self.assertEqual(prep.select(*items), ([], []))
        items = fixture()
        items[1][0]["visit"]["client_name"] = "Other Alpha Beta"
        self.assertEqual(prep.select(*items), ([], []))
        items = fixture()
        items[5]["visits"][0]["clientSourceKey"] = "wrong"
        self.assertEqual(prep.select(*items), ([], []))

    def test_reverse_distinct_two_to_three_is_allowed(self):
        items = fixture()
        items[0][0]["fields"]["middle_name"] = None
        items[1][0]["visit"]["client_name"] = "Gamma Alpha"
        items[2][0][1]["name"] = "Gamma Alpha"
        items[3]["clients"][0]["fullName"] = "Gamma Alpha Beta"
        matches, links = prep.select(*items)
        self.assertEqual((len(matches), len(links)), (1, 1))


if __name__ == "__main__":
    unittest.main()
