#!/usr/bin/env python3
"""WF-38: reparse pinned XLS bytes, emit selected rows and a private cash ledger.

The domain verifies attachment ownership/storage, then passes a private snapshot.
Run with Python 3 + xlrd 2.0.2; EPILANIYA_MIGRATION_PYTHON chooses the executable
in the domain, and its inherited PYTHONPATH may locate a private xlrd install.
stdout is an internal bounded protocol, never a public command response.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.stage_legacy_xls import _load_sheet, money_minor, parse_finance

SOURCE_ALLOWED = {
    "710247": "6c8b30815cea9fff54d0cba2f9323eeecd8d8db24b209b89224e65995f864386",
    "641454": "76acbcb0432d7664b187214c182190e84095d6e85b55fec8212346f613cdd511",
    "705004": "69029ae53256e467c2d73a481019fb21df207059430657042ffc1ec3f9df78eb",
    "1039752": "abb29596a20deadd661670fcf6e25eecf8c839e1426b2611a0ec3d77a811b8fe",
}
MAX_MINOR = 2**53 - 1
HASH = re.compile(r"^[a-f0-9]{64}$")
MAX_ROWS = 100000


def verify(source_xls: Path, request: dict) -> dict:
    tenant = request.get("sourceTenant")
    sha = request.get("sourceFileSha256")
    requested = request.get("rows")
    if (not isinstance(tenant, str) or tenant not in SOURCE_ALLOWED
            or sha != SOURCE_ALLOWED[tenant] or not isinstance(requested, list)
            or not 1 <= len(requested) <= 100):
        raise ValueError("FINANCE_SOURCE_REQUEST_INVALID")
    keys = []
    for entry in requested:
        if (not isinstance(entry, dict) or set(entry) != {"sourceKey"}
                or not isinstance(entry["sourceKey"], str)
                or not HASH.fullmatch(entry["sourceKey"])):
            raise ValueError("FINANCE_SOURCE_REQUEST_INVALID")
        keys.append(entry["sourceKey"])
    if len(set(keys)) != len(keys):
        raise ValueError("FINANCE_SOURCE_DUPLICATE_REQUEST")
    if (source_xls.suffix.lower() != ".xls" or not source_xls.is_file()
            or not 0 < source_xls.stat().st_size <= 32 * 1024 * 1024):
        raise ValueError("FINANCE_SOURCE_FILE_INVALID")
    if hashlib.sha256(source_xls.read_bytes()).hexdigest() != sha:
        raise ValueError("FINANCE_SOURCE_HASH_MISMATCH")
    rows, total = parse_finance(_load_sheet(source_xls, "finance"), sha)
    if not 1 <= len(rows) <= MAX_ROWS or abs(total) > MAX_MINOR:
        raise ValueError("FINANCE_SOURCE_LIMIT")
    by_key = {}
    ledger = []
    for row in rows:
        fields = row["fields"]
        amount = row["amountMinor"]
        balance = money_minor(fields["cash_balance_rub"])
        if (not amount or abs(amount) > MAX_MINOR or abs(balance) > MAX_MINOR
                or not isinstance(fields["cashbox"], str) or not fields["cashbox"]
                or not isinstance(fields["purpose"], str) or not fields["purpose"]
                or row["sourceKey"] in by_key):
            raise ValueError("FINANCE_SOURCE_ROW_INVALID")
        by_key[row["sourceKey"]] = row
        # No counterparty, author, document number or comment in the full ledger.
        ledger.append({"sourceKey": row["sourceKey"], "excelRow": row["excelRow"],
                       "amountMinor": amount, "contentHash": row["contentHash"],
                       "fields": {key: fields[key] for key in (
                           "occurred_at_local", "cashbox", "purpose",
                           "amount_rub", "cash_balance_rub")}})
    if any(key not in by_key for key in keys):
        raise ValueError("FINANCE_SOURCE_ROW_MISSING")
    return {"ok": True, "sourceTenant": tenant, "sourceFileSha256": sha,
            "rowCount": len(rows), "signedTotalMinor": str(total),
            "verified": [by_key[key] for key in keys], "ledgerRows": ledger}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source-xls", type=Path, required=True)
    args = parser.parse_args()
    try:
        raw = sys.stdin.buffer.read(64 * 1024 + 1)
        if len(raw) > 64 * 1024:
            raise ValueError("FINANCE_SOURCE_REQUEST_LIMIT")
        request = json.loads(raw)
        if not isinstance(request, dict):
            raise ValueError("FINANCE_SOURCE_REQUEST_INVALID")
        result = verify(args.source_xls, request)
        output = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
        if len(output.encode("utf-8")) > 32 * 1024 * 1024:
            raise ValueError("FINANCE_SOURCE_OUTPUT_LIMIT")
        print(output)
        return 0
    except Exception:
        # Parser errors may contain source cells; expose only a fixed code.
        print(json.dumps({"ok": False, "error": "FINANCE_SOURCE_VERIFICATION_FAILED"}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
