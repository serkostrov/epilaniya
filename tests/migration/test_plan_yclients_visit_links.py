import sys
import unittest
from pathlib import Path


sys.path.insert(0, str(Path(__file__).parents[2] / "scripts" / "migration"))
from scripts.migration.yclients.plan_yclients_visit_links import BRANCH_IDS, build_offline_preflight, build_plan
from scripts.migration.yclients.resolve_legacy_visits import resolve
from scripts.migration.yclients.stage_legacy_xls import parse_clients, parse_visits


NETWORK = "515236727552475137"
HASHES = {key: "a" * 64 for key in
          ("crm", "visits", "clients", "oldVisits", "newVisits")}
SINGLE_HASHES = {key: "a" * 64 for key in
                 ("crm", "visits", "clients", "stagedVisits")}
OFFLINE_HASHES = {key: "a" * 64 for key in
                  ("crm", "visits", "clients", "resolutions")}


def client_row(first, last, number=""):
    row = [""] * 20
    row[0], row[2], row[3] = first, last, number
    return row


def visit_row(name, number):
    row = [""] * 20
    row[0], row[2], row[3], row[5] = "Мастер", name, number, "2026-09-25 12:00:00"
    return row


def fixture(client_rows=None, visit=None, source_tenant="710247"):
    clients = parse_clients(client_rows or [client_row("Анна", "Иванова", 79990000001)],
                            "c" * 64, source_tenant)
    visits = parse_visits([visit or visit_row("Несовпадающее имя", 79990000001)],
                          "v" * 64, source_tenant)
    crm = {"format": "epilaniya.amocrm-reconciliation-snapshot.v1",
           "networkId": NETWORK,
           "branches": [{"id": BRANCH_IDS[source_tenant],
                         "code": f"YC-{source_tenant}", "active": True}],
           "clients": [{"id": "42", "active": True, "mergedIntoId": None}],
           "clientExternalIds": [{"sourceSystem": "yclients", "sourceTenant": source_tenant,
                                  "entityKind": "clients", "targetModule": "clients",
                                  "externalId": clients[0]["sourceKey"], "targetRecordId": "42"}],
           "clientContacts": [{"kind": "phone", "active": True,
                               "normalizedValue": "+79990000001", "clientId": "42"}]}
    live = {"format": "epilaniya.yclients-visit-link-snapshot.v1",
            "networkId": NETWORK, "count": 1,
            "visits": [{"id": "100", "revision": 1, "sourceKey": visits[0]["sourceKey"],
                        "branchId": BRANCH_IDS[source_tenant],
                        "clientSourceKey": clients[0]["sourceKey"],
                        "reviewState": "client_candidate", "correctedClientId": None}]}
    return clients, visits, crm, live


class PlanYclientsVisitLinksTests(unittest.TestCase):
    def test_unique_phone_can_confirm_existing_card_despite_name_difference(self):
        for tenant in BRANCH_IDS:
            with self.subTest(tenant=tenant):
                clients, visits, crm, live = fixture(source_tenant=tenant)
                plan = build_plan(clients, visits, crm, live, HASHES, tenant)
                self.assertEqual(plan["summary"]["linkActions"], 1)
                self.assertEqual(plan["sourceBranchYclientsId"], tenant)
                self.assertEqual(plan["targetBranchId"], BRANCH_IDS[tenant])
                self.assertEqual(plan["rows"][0]["evidence"], "UNIQUE_PHONE")
                self.assertEqual(plan["rows"][0]["clientId"], "42")
                self.assertEqual(plan["rows"][0]["expectedRevision"], 1)
                self.assertEqual(plan["rows"][0]["matchPhone"], "79990000001")
                self.assertEqual(plan["rows"][0]["matchNameTokens"], [])
                if tenant != "710247":
                    single = build_plan(clients, visits, crm, live,
                                        SINGLE_HASHES, tenant)
                    self.assertEqual(set(single["stagedSourceSha256"]),
                                     {"clients", "stagedVisits"})

    def test_fails_closed_on_changed_link_or_contact_or_branch(self):
        for changed in ("clientSourceKey", "normalizedValue", "branchId", "correctedClientId"):
            with self.subTest(changed=changed):
                clients, visits, crm, live = fixture()
                if changed == "normalizedValue":
                    crm["clientContacts"][0][changed] = "+79990000002"
                else:
                    live["visits"][0][changed] = "99"
                with self.assertRaises(ValueError):
                    build_plan(clients, visits, crm, live, HASHES)

    def test_anonymous_visit_is_not_linked(self):
        clients, visits, crm, live = fixture(visit=visit_row("", ""))
        live["visits"][0].update(clientSourceKey=None, reviewState="needs_review")
        plan = build_plan(clients, visits, crm, live, HASHES)
        self.assertEqual(plan["summary"]["linkActions"], 0)
        self.assertEqual(plan["summary"]["skipped"], {"MISSING_PHONE_AND_EMAIL": 1})

    def test_shared_phone_requires_unique_full_name_without_merging(self):
        clients, visits, crm, live = fixture(
            client_rows=[client_row("Анна", "Иванова", 79990000001),
                         client_row("Ольга Петрова", "", 79990000001)],
            visit=visit_row("Петрова Ольга", 79990000001))
        crm["clients"].append({"id": "43", "active": True,
                               "fullName": "Петрова Ольга", "mergedIntoId": None})
        crm["clientExternalIds"].append({"sourceSystem": "yclients", "sourceTenant": "710247",
                                         "entityKind": "clients", "targetModule": "clients",
                                         "externalId": clients[1]["sourceKey"],
                                         "targetRecordId": "43"})
        crm["clientContacts"] = []  # shared source phone must not have two active owners
        live["visits"][0]["clientSourceKey"] = clients[1]["sourceKey"]
        plan = build_plan(clients, visits, crm, live, HASHES)
        self.assertEqual(plan["rows"][0]["clientId"], "43")
        self.assertEqual(plan["rows"][0]["evidence"], "EXACT_PHONE_AND_NAME")
        self.assertEqual(plan["rows"][0]["matchNameTokens"], ["ольга", "петрова"])

    def test_new_tenants_have_source_candidates_but_no_invented_crm_identity(self):
        for tenant in ("1039752", "641454", "705004"):
            with self.subTest(tenant=tenant):
                clients, visits, crm, live = fixture(source_tenant=tenant)
                crm["clients"] = []
                crm["clientExternalIds"] = []
                resolutions, _ = resolve(visits, clients)
                offline = build_offline_preflight(
                    clients, visits, resolutions, crm, OFFLINE_HASHES, tenant)
                self.assertFalse(offline["readyForLive"])
                self.assertEqual(offline["targetBranchId"], BRANCH_IDS[tenant])
                self.assertEqual(offline["summary"]["sourceCandidates"], 1)
                self.assertEqual(offline["summary"]["crmClientMappingsAtSnapshot"], 0)
                self.assertEqual(offline["sourceCandidateRows"][0]["evidence"], "UNIQUE_PHONE")
                self.assertFalse({"visitId", "clientId", "matchPhone"} &
                                 set(offline["sourceCandidateRows"][0]))
                live_plan = build_plan(clients, visits, crm, live, HASHES, tenant)
                self.assertEqual(live_plan["rows"], [])
                self.assertEqual(live_plan["summary"]["skipped"],
                                 {"source_client_unmapped": 1})
                live["visits"][0]["clientSourceKey"] = "f" * 64
                with self.assertRaisesRegex(ValueError, "CLIENT_LINK_OR_VISIT_STATE_CHANGED"):
                    build_plan(clients, visits, crm, live, HASHES, tenant)

    def test_offline_preflight_fails_on_branch_or_resolution_drift(self):
        clients, visits, crm, _ = fixture(source_tenant="705004")
        resolutions, _ = resolve(visits, clients)
        crm["branches"][0]["id"] = "999"
        with self.assertRaisesRegex(ValueError, "SOURCE_BRANCH_NOT_PINNED_ACTIVE"):
            build_offline_preflight(clients, visits, resolutions, crm,
                                    OFFLINE_HASHES, "705004")
        crm["branches"][0]["id"] = BRANCH_IDS["705004"]
        resolutions[0]["clientSourceKey"] = "f" * 64
        with self.assertRaisesRegex(ValueError, "OFFLINE_RESOLUTION_DRIFT"):
            build_offline_preflight(clients, visits, resolutions, crm,
                                    OFFLINE_HASHES, "705004")

    def test_shared_phone_conflict_and_email_only_are_not_live_link_actions(self):
        clients, visits, crm, _ = fixture(
            client_rows=[client_row("Анна", "Иванова", 79990000001),
                         client_row("Ольга", "Петрова", 79990000001)],
            visit=visit_row("Другой человек", 79990000001), source_tenant="641454")
        resolutions, _ = resolve(visits, clients)
        offline = build_offline_preflight(clients, visits, resolutions, crm,
                                          OFFLINE_HASHES, "641454")
        self.assertEqual(offline["sourceCandidateRows"], [])
        self.assertEqual(offline["summary"]["skipped"], {"PHONE_NAME_CONFLICT": 1})
        email_client = client_row("Анна", "Иванова")
        email_client[4] = "test@example.invalid"
        email_visit = visit_row("Анна Иванова", "")
        email_visit[4] = "test@example.invalid"
        clients, visits, crm, _ = fixture(client_rows=[email_client], visit=email_visit,
                                          source_tenant="705004")
        resolutions, _ = resolve(visits, clients)
        offline = build_offline_preflight(clients, visits, resolutions, crm,
                                          OFFLINE_HASHES, "705004")
        self.assertEqual(offline["sourceCandidateRows"], [])
        self.assertEqual(offline["summary"]["skipped"], {"EMAIL_PROOF_UNSUPPORTED": 1})


if __name__ == "__main__":
    unittest.main()
