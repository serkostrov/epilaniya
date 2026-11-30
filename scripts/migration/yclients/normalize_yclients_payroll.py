#!/usr/bin/env python3
"""Turn a private YCLIENTS UI capture into a reviewable payroll rule catalogue.

This command reads only local files. It never publishes or assigns payroll rules.
"""

import argparse
import json
import re
from pathlib import Path


SECTION_END = {
    "services": ("  - generic: Услуги\n", "  - generic: Настройки для групповых событий\n"),
    "products": ("  - generic: Товары\n", "  - generic: Дополнительные вычеты\n"),
}


def section(form: str, start: str, end: str) -> str:
    return form.split(start, 1)[1].split(end, 1)[0] if start in form else ""


def value_after(form: str, label: str) -> int:
    part = form.split(f"  - generic: {label}\n", 1)
    if len(part) != 2:
        raise ValueError(f"Missing field: {label}")
    match = re.search(r'^  - textbox "0"(?:: "(\d+)")?$', part[1], re.M)
    if not match:
        raise ValueError(f"Missing numeric value: {label}")
    return int(match.group(1) or 0)


def rows(form: str, kind: str) -> list[dict]:
    start, end = SECTION_END[kind]
    source = section(form, start, end)
    result = []
    for match in re.finditer(r'^      - row "(.+)":$', source, re.M):
        if match.group(1).startswith("Категория "):
            continue
        row = source[match.end():].split('      - row "', 1)[0]
        cells = re.findall(r'^        - cell "(.+)":$', row, re.M)
        values = re.findall(r'^          - textbox "0"(?:: "(\d+)")?$', row, re.M)
        if len(cells) < 3 or len(values) != 1:
            raise ValueError(f"Cannot parse {kind} exception: {match.group(1)}")
        result.append({"category": cells[0], "item": cells[1], "rate_percent": int(values[0] or 0)})
    return result


def normalize_rule(raw: dict) -> dict:
    form = raw["formSnapshot"]
    fixed = section(form, "  - generic: Фиксированный оклад\n", "  - generic: Гарантированный минимум\n")
    fixed_match = re.search(r'^  - textbox "0"(?:: "(\d+)")?\n  - textbox: (В час|В день)$', fixed, re.M)
    if not fixed_match:
        raise ValueError(f"Cannot parse fixed salary: {raw['branch']} {raw['name']}")
    services = section(form, *SECTION_END["services"])
    products = section(form, *SECTION_END["products"])
    return {
        "branch_yclients_id": raw["branch"],
        "name": raw["name"],
        "source_url": raw["url"],
        "fixed_salary_rub": int(fixed_match.group(1) or 0),
        "fixed_salary_unit": "hour" if fixed_match.group(2) == "В час" else "day",
        "guaranteed_minimum_rub": value_after(form, "Гарантированный минимум"),
        "branch_turnover_percent": value_after(form, "Процент от оборота или прибыли"),
        "service_default_percent": value_after(services, "Общее вознаграждение"),
        "service_exceptions": rows(form, "services"),
        "product_default_percent": value_after(products, "Общее вознаграждение"),
        "product_exceptions": rows(form, "products"),
        "review_state": "observed_from_ui_not_published",
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("capture", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with args.capture.open(encoding="utf-8") as handle:
        capture = json.load(handle)
    rules = [normalize_rule(rule) for rule in capture["rules"]]
    if len(rules) != 27:
        raise ValueError(f"Expected 27 saved full rule forms, got {len(rules)}")
    rules.append({
        "branch_yclients_id": 705004,
        "name": "Зарплата сотрудники",
        "source_url": "https://yclients.ru/salary_params/edit/705004/195332",
        "fixed_salary_rub": 0,
        "fixed_salary_unit": "day",
        "guaranteed_minimum_rub": 0,
        "branch_turnover_percent": 0,
        "service_default_percent": 12,
        "service_exceptions": [{"category": "Косметология эстетическая", "item": "Все услуги категории", "rate_percent": 20}],
        "product_default_percent": 0,
        "product_exceptions": [
            {"category": "Абонементы Сеть Салон красоты", "item": "Все товары категории", "rate_percent": 3},
            {"category": "BAHARNATUR", "item": "Все товары категории", "rate_percent": 15},
        ],
        "review_state": "observed_from_ui_not_published",
    })
    if len({(r["branch_yclients_id"], r["source_url"]) for r in rules}) != 28:
        raise ValueError("Duplicate or missing rule")
    output = {"captured_at": capture["capturedAt"], "source": "YCLIENTS admin UI", "rules": rules,
              "assignment_capture": capture["assignments"], "status": "draft_reference_only"}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    args.output.chmod(0o600)
    print(f"rules={len(rules)} branches={len({r['branch_yclients_id'] for r in rules})} assignments_captured={len(capture['assignments'])}")


if __name__ == "__main__":
    main()
