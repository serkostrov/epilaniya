import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "migration"))
from plan_amocrm_lead_budgets import budget_minor


class BudgetParsing(unittest.TestCase):
    def test_exact_ruble_to_kopeck_conversion(self):
        self.assertEqual(budget_minor("2250"), "225000")
        self.assertEqual(budget_minor("0"), "0")
        self.assertEqual(budget_minor("12,34"), "1234")
        self.assertEqual(budget_minor("12.3"), "1230")

    def test_ambiguous_or_non_budget_values_fail_closed(self):
        for raw in ("", "-1", "1e3", "1.234", "1 000", "01"):
            with self.subTest(raw=raw), self.assertRaisesRegex(ValueError, "SOURCE_BUDGET_INVALID"):
                budget_minor(raw)


if __name__ == "__main__":
    unittest.main()
