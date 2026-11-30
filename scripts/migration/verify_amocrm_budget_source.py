#!/usr/bin/env python3
"""Verify WF-35 budget updates against the attached, unchanged amoCRM CSV.

Input is one JSON request on stdin. Output contains counts only; no source PII.
The domain separately checks attachment ownership and its private storage path.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys

from audit_amocrm_leads import digest, read_csv
from plan_amocrm_lead_budgets import budget_minor

HASH = re.compile(r"^[a-f0-9]{64}$")
ID = re.compile(r"^[1-9][0-9]*$")


def verify(path: Path, request: dict) -> dict:
    rows_to_check = request.get("budgetUpdates")
    expected_sha = request.get("sourceFileSha256")
    if not HASH.fullmatch(expected_sha or "") or not isinstance(rows_to_check, list) or not 1 <= len(rows_to_check) <= 100:
        raise ValueError("BUDGET_SOURCE_REQUEST_INVALID")
    header, rows, actual_sha = read_csv(path)
    if actual_sha != expected_sha:
        raise ValueError("BUDGET_SOURCE_FILE_MISMATCH")
    id_column = header.index("ID")
    amount_column = header.index("Бюджет ₽")
    seen_leads = set()
    seen_ids = set()
    seen_ordinals = set()
    for update in rows_to_check:
        if not isinstance(update, dict):
            raise ValueError("BUDGET_SOURCE_REQUEST_INVALID")
        lead_id = update.get("leadId")
        source_id = update.get("sourceRecordId")
        ordinal = update.get("sourceCsvRecordOrdinal")
        row_sha = update.get("sourceRowSha256")
        amount = update.get("budgetMinor")
        if (not all(isinstance(value, str) for value in (lead_id, source_id, ordinal, row_sha, amount))
                or not ID.fullmatch(lead_id) or not ID.fullmatch(source_id)
                or not ID.fullmatch(ordinal) or not HASH.fullmatch(row_sha)
                or lead_id in seen_leads or source_id in seen_ids or ordinal in seen_ordinals):
            raise ValueError("BUDGET_SOURCE_REQUEST_INVALID")
        seen_leads.add(lead_id)
        seen_ids.add(source_id)
        seen_ordinals.add(ordinal)
        index = int(ordinal) - 2
        if index < 0 or index >= len(rows):
            raise ValueError("BUDGET_SOURCE_ROW_MISMATCH")
        row = rows[index]
        if (row[id_column].strip() != source_id or digest(row) != row_sha
                or budget_minor(row[amount_column]) != amount):
            raise ValueError("BUDGET_SOURCE_ROW_MISMATCH")
    return {"verified": len(rows_to_check), "sourceFileSha256": actual_sha}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-csv", required=True, type=Path)
    args = parser.parse_args()
    try:
        request = json.load(sys.stdin)
        result = verify(args.source_csv, request)
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        code = str(error)
        if not re.fullmatch(r"[A-Z0-9_]+", code):
            code = "BUDGET_SOURCE_INVALID"
        print(json.dumps({"ok": False, "code": code}))
        return 1
    print(json.dumps({"ok": True, **result}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
