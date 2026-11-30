import importlib.util
import sys
import unittest
from pathlib import Path


SCRIPT = Path(__file__).parents[2] / "scripts" / "migration" / "yclients" / "stage_legacy_xls.py"
spec = importlib.util.spec_from_file_location("stage_legacy_xls", SCRIPT)
stage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage)
sys.path.insert(0, str(SCRIPT.parent))
from scripts.migration.yclients.resolve_legacy_visits import resolve
from scripts.migration.yclients.build_legacy_visit_packets import import_rows, packets


def visit_row(**cells):
    row = [""] * 20
    for column, value in cells.items():
        row[int(column)] = value
    return row


def client_row(first_name, last_name, phone="", email=""):
    row = [""] * 20
    row[0], row[2], row[3], row[4] = first_name, last_name, phone, email
    return row


def staged_visits(*contacts, branch="710247"):
    return stage.parse_visits([
        visit_row(**{"0": "Мастер", "2": name, "3": phone, "4": email,
                     "5": f"2026-09-25 {12 + index:02}:00:00"})
        for index, (name, phone, email) in enumerate(contacts)
    ], "v" * 64, branch)


class LegacyXlsStageTests(unittest.TestCase):
    def test_multiline_visit_and_identical_visit_remain_separate(self):
        header = visit_row(**{"0": "Мастер", "2": "Клиент", "5": "2026-09-25 12:00:00",
                              "14": "Услуга", "15": 1000, "16": 900})
        continuation = visit_row(**{"14": "Вторая услуга", "15": 500, "16": 500})
        records = stage.parse_visits([header, continuation, header, continuation], "a" * 64, "710247")
        self.assertEqual(len(records), 2)
        self.assertEqual([len(r["services"]) for r in records], [2, 2])
        self.assertEqual((records[0]["excelRowStart"], records[0]["excelRowEnd"]), (3, 4))
        self.assertEqual([r["contentOccurrence"] for r in records], [1, 2])
        self.assertNotEqual(records[0]["sourceKey"], records[1]["sourceKey"])
        self.assertNotEqual(records[0]["logicalCandidateKey"], records[1]["logicalCandidateKey"])
        self.assertEqual(records[0]["contentHash"], records[1]["contentHash"])

    def test_anonymous_visit_is_preserved(self):
        header = visit_row(**{"0": "Мастер", "5": "2026-09-25 12:00:00"})
        record = stage.parse_visits([header], "a" * 64, "710247")[0]
        self.assertEqual(record["visit"]["client_name"], "")
        self.assertEqual(record["services"], [])

    def test_continuation_without_header_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "UNEXPECTED_CONTINUATION"):
            stage.parse_visits([visit_row(**{"14": "Услуга"})], "a" * 64, "710247")

    def test_finance_negative_text_and_report_total(self):
        row = ["2026-09-25 12:00:00", "", "", "", "", "", "", "'-12,50", "", ""]
        total = [""] * 10
        total[7] = -12.50
        operations, amount = stage.parse_finance([row, total], "b" * 64)
        self.assertEqual(amount, -1250)
        self.assertEqual(operations[0]["amountMinor"], -1250)
        self.assertIsNone(operations[0]["sourceBranchYclientsId"])
        with self.assertRaisesRegex(ValueError, "FINANCE_TOTAL_MISMATCH"):
            stage.parse_finance([row, [*total[:7], 0, *total[8:]]], "b" * 64)

    def test_shared_phone_needs_unique_complete_name(self):
        clients = stage.parse_clients([
            client_row("Анна", "Иванова", 79990000001, "anna@example.com"),
            client_row("Ольга", "Петрова", 79990000001, "olga@example.com"),
        ], "c" * 64, "710247")
        visits = staged_visits(("Петрова Ольга", 79990000001, ""),
                               ("Другая Клиентка", 79990000001, "olga@example.com"),
                               ("Ольга", 79990000001, ""))
        rows, counts = resolve(visits, clients)
        self.assertEqual(rows[0]["clientSourceKey"], clients[1]["sourceKey"])
        self.assertEqual(rows[0]["reason"], "EXACT_PHONE_AND_NAME")
        self.assertIsNone(rows[1]["clientSourceKey"])
        self.assertEqual(rows[2]["status"], "review")
        self.assertEqual(counts["PHONE_NAME_CONFLICT"], 2)

        duplicate = stage.parse_clients([client_row("Ольга", "Петрова", 79990000001)],
                                        "d" * 64, "710247")
        repeated, _ = resolve(visits[:1], clients + duplicate)
        self.assertEqual(repeated[0]["reason"], "MULTIPLE_EXACT_CLIENT_ROWS")
        self.assertIsNone(repeated[0]["clientSourceKey"])

        # Real source exports can put both parts of a full name in first_name.
        combined = stage.parse_clients([client_row("Ольга Петрова", "", 79990000001)],
                                       "e" * 64, "710247")
        combined_match, _ = resolve(visits[:1], clients[:1] + combined)
        self.assertEqual(combined_match[0]["reason"], "EXACT_PHONE_AND_NAME")
        self.assertEqual(combined_match[0]["clientSourceKey"], combined[0]["sourceKey"])

    def test_unique_phone_wins_without_name_and_never_falls_back_to_email(self):
        clients = stage.parse_clients([
            client_row("Анна", "Иванова", 79990000001, "anna@example.com"),
            client_row("Ольга", "Петрова", 79990000002, "olga@example.com"),
        ], "c" * 64, "710247")
        visits = staged_visits(("Другое Имя", "8 (999) 000-00-01", "olga@example.com"),
                               ("", 79990000001, ""),
                               ("Иванова Анна", 79990000003, "anna@example.com"))
        rows, counts = resolve(visits, clients)
        self.assertEqual([row["reason"] for row in rows],
                         ["UNIQUE_PHONE", "UNIQUE_PHONE", "PHONE_NOT_IN_CLIENT_REPORT"])
        self.assertEqual([row["clientSourceKey"] for row in rows],
                         [clients[0]["sourceKey"], clients[0]["sourceKey"], None])
        self.assertEqual(counts["UNIQUE_PHONE"], 2)

    def test_email_only_without_usable_visit_phone(self):
        clients = stage.parse_clients([
            client_row("Анна", "Иванова", 79990000001, "anna@example.com"),
            client_row("Ольга", "Петрова", "", "olga@example.com"),
        ], "c" * 64, "710247")
        visits = staged_visits(("Другое Имя", "", " ANNA@Example.Com "),
                               ("", "79999999999", "OLGA@example.com"),
                               ("", "", "nobody@example.com"),
                               ("", "", "not an email"))
        rows, _ = resolve(visits, clients)
        self.assertEqual([row["reason"] for row in rows],
                         ["UNIQUE_EMAIL", "UNIQUE_EMAIL", "EMAIL_NOT_IN_CLIENT_REPORT",
                          "MISSING_PHONE_AND_EMAIL"])
        self.assertEqual([row["clientSourceKey"] for row in rows],
                         [clients[0]["sourceKey"], clients[1]["sourceKey"], None, None])

    def test_shared_email_requires_unique_complete_name(self):
        clients = stage.parse_clients([
            client_row("Анна", "Иванова", "", "shared@example.com"),
            client_row("Ольга", "Петрова", "", "SHARED@example.com"),
        ], "c" * 64, "710247")
        visits = staged_visits(("Петрова Ольга", "", "shared@example.com"),
                               ("Ольга", "", "shared@example.com"),
                               ("Другая Клиентка", "", "shared@example.com"))
        rows, _ = resolve(visits, clients)
        self.assertEqual([row["reason"] for row in rows],
                         ["EXACT_EMAIL_AND_NAME", "EMAIL_NAME_CONFLICT", "EMAIL_NAME_CONFLICT"])
        self.assertEqual(rows[0]["clientSourceKey"], clients[1]["sourceKey"])
        self.assertTrue(all(row["clientSourceKey"] is None for row in rows[1:]))
        duplicate = stage.parse_clients([client_row("Ольга", "Петрова", "",
                                                        "shared@example.com")], "d" * 64, "710247")
        repeated, _ = resolve(visits[:1], clients + duplicate)
        self.assertEqual(repeated[0]["reason"], "MULTIPLE_EXACT_EMAIL_CLIENT_ROWS")

    def test_junk_keys_never_match_and_source_branch_is_preserved(self):
        bad = stage.parse_clients([client_row("Анна", "Иванова", "79999999999",
                                                  "anna@bad..domain")], "c" * 64, "710247")
        missing, _ = resolve(staged_visits(("Иванова Анна", "79999999999",
                                            "anna@bad..domain")), bad)
        self.assertEqual(missing[0]["reason"], "MISSING_PHONE_AND_EMAIL")
        foreign = stage.parse_clients([client_row("Анна", "Иванова", 79990000001,
                                                       "anna@example.com")], "c" * 64, "999999")
        visits = staged_visits(("Иванова Анна", 79990000001, ""),
                               ("Иванова Анна", "", "anna@example.com"))
        rows, _ = resolve(visits, foreign)
        self.assertEqual([row["reason"] for row in rows],
                         ["SOURCE_BRANCH_MISMATCH", "SOURCE_BRANCH_MISMATCH"])
        self.assertTrue(all(row["sourceBranchYclientsId"] == "710247" for row in rows))
        self.assertTrue(all(row["clientSourceKey"] is None for row in rows))

        local = stage.parse_clients([client_row("Ольга", "Петрова", 79990000001)],
                                    "d" * 64, "710247")
        resolved, _ = resolve(visits[:1], foreign + local)
        self.assertEqual(resolved[0]["reason"], "UNIQUE_PHONE")
        self.assertEqual(resolved[0]["clientSourceKey"], local[0]["sourceKey"])

    def test_resolution_packet_bridge_accepts_only_reviewable_reasons(self):
        clients = stage.parse_clients([
            client_row("Анна", "Иванова", 79990000001),
            client_row("Ольга", "Петрова", "", "olga@example.com"),
        ], "c" * 64, "710247")
        visits = staged_visits(("Другое Имя", 79990000001, ""),
                               ("Другое Имя", "", "olga@example.com"),
                               ("", "", ""))
        resolutions, _ = resolve(visits, clients)
        imported = import_rows(visits, resolutions, "123", "710247")
        self.assertEqual([row["data"]["review_state"] for row in imported],
                         ["client_candidate", "client_candidate", "needs_review"])
        for visit, row in zip(visits, imported):
            self.assertEqual(row["data"]["source_key"], visit["sourceKey"])
            self.assertEqual(row["data"]["source_visit_json"], visit["visit"])
            self.assertEqual(row["data"]["branch_id"], "123")
        self.assertEqual(imported[0]["data"]["client_source_key"], clients[0]["sourceKey"])
        self.assertEqual(imported[1]["data"]["client_source_key"], clients[1]["sourceKey"])
        self.assertIsNone(imported[2]["data"]["client_source_key"])
        for replacement in ({"reason": "PHONE_NAME_CONFLICT"},
                            {"clientSourceKey": None},
                            {"sourceBranchYclientsId": "999999"}):
            invalid = [{**resolutions[0], **replacement}]
            with self.assertRaises(ValueError):
                import_rows(visits[:1], invalid, "123", "710247")
        with self.assertRaisesRegex(ValueError, "RESOLUTION_REASON_MISMATCH"):
            import_rows(visits[2:], [{**resolutions[2],
                                      "clientSourceKey": clients[0]["sourceKey"]}],
                        "123", "710247")

        shared = stage.parse_clients([
            client_row("Анна", "Иванова", "", "shared@example.com"),
            client_row("Ольга", "Петрова", "", "shared@example.com"),
        ], "s" * 64, "710247")
        shared_visits = staged_visits(("Петрова Ольга", "", "shared@example.com"),
                                      ("Неизвестный Клиент", "", "shared@example.com"))
        shared_resolutions, _ = resolve(shared_visits, shared)
        shared_imported = import_rows(shared_visits, shared_resolutions, "123", "710247")
        self.assertEqual(shared_resolutions[0]["reason"], "EXACT_EMAIL_AND_NAME")
        self.assertEqual(shared_imported[0]["data"]["client_source_key"], shared[1]["sourceKey"])
        self.assertEqual(shared_resolutions[1]["reason"], "EMAIL_NAME_CONFLICT")
        self.assertEqual(shared_imported[1]["data"]["review_state"], "needs_review")
        self.assertIsNone(shared_imported[1]["data"]["client_source_key"])

    def test_archive_packets_keep_all_visits_and_do_not_infer_end_or_payment(self):
        visits = stage.parse_visits([
            visit_row(**{"0": "Мастер", "5": "2026-09-25 12:00:00"}),
        ], "v" * 64, "710247")
        matches = [{"visitSourceKey": visits[0]["sourceKey"],
                    "sourceBranchYclientsId": "710247", "status": "review",
                    "reason": "MISSING_PHONE_AND_EMAIL", "clientSourceKey": None}]
        rows = import_rows(visits, matches, "123", "710247")
        data = rows[0]["data"]
        self.assertEqual(data["branch_id"], "123")
        self.assertEqual(data["review_state"], "needs_review")
        self.assertEqual(data["starts_at_local"], "2026-09-25T12:00:00")
        self.assertEqual(data["visit_date_local"], "2026-09-25")
        self.assertNotIn("ends_at", data)
        self.assertNotIn("payment_state", data)
        many = [{"module": "legacy_visits", "externalId": str(i), "data": data} for i in range(501)]
        groups = packets(many)
        self.assertEqual([len(__import__("json").loads(chunk)) for chunk in groups], [250, 250, 1])
        self.assertTrue(all(len(chunk) <= 900_000 for chunk in groups))


if __name__ == "__main__":
    unittest.main()
