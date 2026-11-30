import importlib.util
import unittest
from pathlib import Path


SCRIPT = Path(__file__).parents[2] / "scripts/migration/yclients/map_yclients_payroll_drafts.py"
SPEC = importlib.util.spec_from_file_location("yclients_payroll_drafts", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def rule(**overrides):
    value = {
        "branch_yclients_id": 123,
        "name": "test",
        "source_url": "https://yclients.ru/salary_params/edit/123/456",
        "review_state": "observed_from_ui_not_published",
        "fixed_salary_rub": 0,
        "fixed_salary_unit": "day",
        "guaranteed_minimum_rub": 0,
        "branch_turnover_percent": 0,
        "service_default_percent": 12,
        "service_exceptions": [{
            "category": "Категория A",
            "item": "Все услуги категории",
            "rate_percent": 20,
        }],
        "product_default_percent": 0,
        "product_exceptions": [],
    }
    return {**value, **overrides}


class YclientsPayrollDraftsTest(unittest.TestCase):
    def test_category_wide_service_rates_make_blocked_candidate_without_publication(self):
        mapped = MODULE.map_rule(rule())
        self.assertEqual(mapped["service_component_candidate"]["rate_bps"], "1200")
        self.assertEqual(
            mapped["service_component_candidate"]["eligibility_json"]["service_category_rates_bps"],
            {"Категория A": "2000"},
        )
        self.assertEqual(mapped["candidate_status"], "blocked_pending_reference_and_basis_crosswalk")

    def test_item_override_is_not_silently_collapsed_into_category_rate(self):
        mapped = MODULE.map_rule(rule(service_exceptions=[{
            "category": "Категория A", "item": "Одна услуга", "rate_percent": 20,
        }]))
        self.assertIsNone(mapped["service_component_candidate"])
        self.assertIn(
            "item_level_service_exceptions_are_not_supported_by_crm_component_schema",
            mapped["mapping_gaps"],
        )

    def test_private_draft_has_no_assignments_or_publishable_native_ids(self):
        draft = MODULE.build_drafts({"rules": [rule(branch_yclients_id=i) for i in range(28)]})
        self.assertFalse(draft["executable"])
        self.assertEqual(draft["assignments"], [])
        self.assertEqual(draft["crm_record_ids"], [])
        self.assertEqual(draft["network_ids"], [])
        self.assertEqual(draft["summary"]["fully_importable_rules"], 0)

    def test_duplicate_source_rule_is_rejected(self):
        catalogue = {"rules": [rule() for _ in range(28)]}
        with self.assertRaisesRegex(ValueError, "Duplicate normalized source rule"):
            MODULE.build_drafts(catalogue)


if __name__ == "__main__":
    unittest.main()
