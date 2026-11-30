import importlib.util
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).parents[2] / "scripts" / "migration" / "yclients" / "normalize_yclients_export.py"
spec = importlib.util.spec_from_file_location("normalize_yclients_export", SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class NormalizeYclientsExportTests(unittest.TestCase):
    def test_clients_deduplicate_identical_source_rows(self):
        rows = [
            {"ID клиента": 1001, "ФИО": "Тестовый клиент", "Телефон": "+70000000001"},
            {"ID клиента": 1001, "ФИО": "Тестовый клиент", "Телефон": "+70000000001"},
        ]
        records, summary = module.normalize_rows(rows, "clients", "641454")
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["source_id"], "1001")
        self.assertEqual(summary["identical_duplicates_removed"], 1)

    def test_rejects_conflicting_duplicates_and_wrong_branch(self):
        rows = [
            {"ID клиента": "1001", "ФИО": "Первый"},
            {"ID клиента": "1001", "ФИО": "Измененный"},
        ]
        with self.assertRaisesRegex(ValueError, "DUPLICATE_ID_CONFLICT"):
            module.normalize_rows(rows, "clients", "641454")
        with self.assertRaisesRegex(ValueError, "BRANCH_ID_MISMATCH"):
            module.normalize_rows([{"ID": "1001", "ФИО": "Тест", "ID филиала": "705004"}], "clients", "641454")

    def test_visit_record_id_is_distinct_from_client_id(self):
        rows = [{
            "ID записи": "visit-4321",
            "ID клиента": "client-987",
            "Дата визита": "24.09.2026 11:30",
        }]
        records, _ = module.normalize_rows(rows, "visits", "641454")
        self.assertEqual(records[0]["source_id"], "visit-4321")
        self.assertEqual(records[0]["client_source_id"], "client-987")

    def test_csv_rejects_rows_with_too_many_or_too_few_columns(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "malformed.csv"
            path.write_text("ID;ФИО\n1001;Тест;лишнее\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "CSV_ROW_2_COLUMN_COUNT_MISMATCH"):
                module.read_rows(path)
            path.write_text("ID;ФИО\n1001\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "CSV_ROW_2_COLUMN_COUNT_MISMATCH"):
                module.read_rows(path)

    def test_dates_and_russian_money_are_normalized_to_iso_and_minor_units(self):
        rows = [
            {"ID операции": "12", "Дата операции": "24.09.2026 14:05", "Сумма": "1 234,56 ₽"},
            {"ID операции": "13", "Дата операции": "2026-09-25", "Сумма": "(25,50 руб.)"},
        ]
        records, summary = module.normalize_rows(rows, "finance", "705004")
        self.assertEqual(records[0]["amount_minor"], 123456)
        self.assertEqual(records[1]["amount_minor"], -2550)
        self.assertEqual(summary["amount_total_minor"], 120906)
        self.assertEqual(summary["date_min"], "2026-09-24T14:05:00")

    def test_xlsx_header_and_rows_are_read_offline(self):
        import openpyxl
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "source.xlsx"
            book = openpyxl.Workbook()
            sheet = book.active
            sheet.append(["ID клиента", "ФИО"])
            sheet.append([123, "Синтетическая запись"])
            book.save(path)
            loaded = module.read_rows(path)
            records, summary = module.normalize_rows(loaded, "clients", "710247")
            self.assertEqual(summary["unique_source_ids"], 1)
            self.assertEqual(records[0]["source_id"], "123")

    def test_amount_precision_and_required_schema_are_strict(self):
        with self.assertRaisesRegex(ValueError, "AMOUNT_PRECISION_INVALID"):
            module.parse_amount_minor("1,001")
        with self.assertRaisesRegex(ValueError, "SCHEMA_MISSING"):
            module.normalize_rows([{"ID клиента": "123"}], "clients", "1039752")


if __name__ == "__main__":
    unittest.main()
