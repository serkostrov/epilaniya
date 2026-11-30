#!/usr/bin/env python3
"""Convert a private YCLIENTS rule catalogue into non-executable CRM drafts.

The output deliberately contains no employee assignments, CRM record IDs,
network IDs, publication state changes, or data usable as a payroll run.
"""

import argparse
import json
from pathlib import Path


def rub_percent_to_bps(value: float) -> str:
    scaled = float(value) * 100
    if not scaled.is_integer():
        raise ValueError(f"Percent cannot be represented in basis points: {value}")
    if not 0 <= scaled <= 10_000:
        raise ValueError(f"Percent outside supported range: {value}")
    return str(int(scaled))


def is_category_wide(exception: dict, kind: str) -> bool:
    return exception.get("item") == f"Все {'услуги' if kind == 'service' else 'товары'} категории"


def map_rule(rule: dict) -> dict:
    gaps = []
    service_exceptions = rule.get("service_exceptions", [])
    category_wide = all(is_category_wide(item, "service") for item in service_exceptions)
    has_service_rate = bool(rule.get("service_default_percent")) or any(
        item.get("rate_percent") for item in service_exceptions
    )

    service_candidate = None
    if has_service_rate and category_wide:
        service_candidate = {
            "basis": "recognized_revenue",
            "calculation": "percentage",
            "rate_bps": rub_percent_to_bps(rule["service_default_percent"]),
            "eligibility_json": {
                "proration": "none",
                "attended_service_only": True,
                "service_category_rates_bps": {
                    item["category"]: rub_percent_to_bps(item["rate_percent"])
                    for item in service_exceptions
                },
            },
            "credit_employee_rule_json": {"role": "performer"},
        }
        gaps.extend([
            "confirm_yclients_commission_base_matches_active_recognized_revenue_policy",
            "crosswalk_each_yclients_service_category_to_exact_crm_service_category",
            "confirm_yclients_and_crm_attendance_state_and_refund_treatment",
        ])
    elif has_service_rate:
        gaps.append("item_level_service_exceptions_are_not_supported_by_crm_component_schema")

    if rule.get("fixed_salary_rub"):
        gaps.append(
            "fixed_salary_requires_confirming_yclients_worked_time_equals_approved_crm_attendance"
            if rule.get("fixed_salary_unit") == "hour"
            else "daily_fixed_salary_is_not_equivalent_to_current_period_level_crm_component"
        )
    if rule.get("guaranteed_minimum_rub"):
        gaps.append("daily_guaranteed_minimum_combined_with_other_components_is_not_supported")
    if rule.get("branch_turnover_percent"):
        gaps.append("branch_turnover_or_profit_component_is_not_supported")
    if rule.get("product_default_percent") or rule.get("product_exceptions"):
        gaps.append("product_category_and_item_commissions_are_not_supported_by_crm_payroll_components")

    return {
        "source": {
            "branch_yclients_id": rule["branch_yclients_id"],
            "name": rule["name"],
            "url": rule["source_url"],
            "review_state": rule.get("review_state"),
        },
        "service_component_candidate": service_candidate,
        "candidate_status": "blocked_pending_reference_and_basis_crosswalk" if service_candidate else "no_proven_component_mapping",
        "mapping_gaps": sorted(set(gaps)),
        "unmapped_source_values": {
            "fixed_salary_rub": rule.get("fixed_salary_rub", 0),
            "fixed_salary_unit": rule.get("fixed_salary_unit"),
            "guaranteed_minimum_rub": rule.get("guaranteed_minimum_rub", 0),
            "branch_turnover_percent": rule.get("branch_turnover_percent", 0),
            "product_default_percent": rule.get("product_default_percent", 0),
            "product_exceptions": rule.get("product_exceptions", []),
            "service_item_exceptions": [
                item for item in service_exceptions if not is_category_wide(item, "service")
            ],
        },
    }


def build_drafts(catalogue: dict) -> dict:
    rules = catalogue.get("rules", [])
    if len(rules) != 28:
        raise ValueError(f"Expected 28 normalized YCLIENTS rules, got {len(rules)}")
    source_keys = [(rule["branch_yclients_id"], rule["source_url"]) for rule in rules]
    if len(set(source_keys)) != len(source_keys):
        raise ValueError("Duplicate normalized source rule")
    mapped = [map_rule(rule) for rule in rules]
    return {
        "format": "epilaniya.yclients-payroll-drafts.v1",
        "captured_at": catalogue.get("captured_at"),
        "source_status": catalogue.get("status"),
        "state": "private_review_draft_only",
        "native_writes_performed": False,
        "executable": False,
        "assignments": [],
        "crm_record_ids": [],
        "network_ids": [],
        "rules": mapped,
        "summary": {
            "normalized_rules": len(mapped),
            "service_component_candidates": sum(bool(rule["service_component_candidate"]) for rule in mapped),
            "fully_importable_rules": 0,
            "blocking_gaps": [
                "CRM employee assignments and branch-record crosswalk are not part of this fixture",
                "YCLIENTS commission base and matching accounting recognition policy need confirmation",
                "YCLIENTS service categories need exact mapping to imported CRM service categories",
                "normalized catalogue omits groups, booking rewards, discount deductions, and option selections",
            ],
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("catalogue", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    catalogue = json.loads(args.catalogue.read_text(encoding="utf-8"))
    draft = build_drafts(catalogue)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(draft, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    args.output.chmod(0o600)
    print(
        f"rules={draft['summary']['normalized_rules']} "
        f"service_candidates={draft['summary']['service_component_candidates']} "
        "fully_importable=0 assignments=0 published=0"
    )


if __name__ == "__main__":
    main()
