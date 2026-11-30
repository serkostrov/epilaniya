#!/usr/bin/env python3
"""Parse pinned YCLIENTS deposit XLS exports without creating CRM transactions.

The synthetic file/row key identifies a row only within these exact XLS bytes.
Phone aggregates do not identify an individual account when phones repeat.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import datetime
from decimal import Decimal, InvalidOperation
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from typing import Any


OPERATIONS_SHA256 = "02abdd6fd0a2d501e5af3569c2bf0a7e73e56474f0b74ba1bb6cd6ba1bd8eeb0"
ACCOUNTS_SHA256 = "0aeb890a36d57c8bbdb3ba64dcb9e10deb1a4180088e0bf571b30b8b403c0e4d"
OPERATIONS_HEADER = ("Дата операции", "Тип операции", "Адрес операции", "Сумма, ₽",
                     "ФИО владельца счета", "Телефон владельца счета",
                     "Email владельца счета", "Тип счета", "Сотрудник", "Автор")
ACCOUNTS_HEADER = ("Имя владельца счета", "Телефон владельца счета", "Email владельца счета",
                   "Тип счета", "Баланс", "Сумма пополнений, ₽", "Сумма списаний, ₽")
BRANCH_IDS = {
    "Epilaniya Дзержинский": "1039752",
    "Epilaniya Ворошиловский": "641454",
    "Epilaniya Кировский": "705004",
    "Epilaniya Красноармейский": "710247",
}
OPERATION_TYPES = frozenset(("Открытие", "Пополнение", "Списание"))
MAX_MINOR = 2**53 - 1
MAX_ROWS = 100_000


def _text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def normalize_phone(value: Any) -> str:
    digits = re.sub(r"\D", "", _text(value))
    if len(digits) == 11 and digits.startswith("8"):
        digits = "7" + digits[1:]
    elif len(digits) == 10:
        digits = "7" + digits
    if len(digits) != 11 or not digits.startswith("7"):
        raise ValueError("DEPOSIT_PHONE_INVALID")
    return digits


def _minor(value: Any) -> int:
    raw = _text(value).lstrip("'").replace("−", "-")
    raw = re.sub(r"[\s\u00a0\u202f₽]", "", raw).replace(",", ".")
    try:
        amount = Decimal(raw)
        minor = amount * 100
    except InvalidOperation as exc:
        raise ValueError("DEPOSIT_AMOUNT_INVALID") from exc
    if (not amount.is_finite() or minor != minor.to_integral_value()
            or abs(minor) > MAX_MINOR):
        raise ValueError("DEPOSIT_AMOUNT_INVALID")
    return int(minor)


def _timestamp(value: Any) -> str:
    raw = _text(value)
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}", raw):
        raise ValueError("DEPOSIT_TIME_INVALID")
    try:
        return datetime.strptime(raw, "%Y-%m-%d %H:%M:%S").isoformat(timespec="seconds")
    except ValueError as exc:
        raise ValueError("DEPOSIT_TIME_INVALID") from exc


def _digest(parts: Any) -> str:
    encoded = json.dumps(parts, ensure_ascii=False, sort_keys=True,
                         separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _source_key(kind: str, file_sha: str, excel_row: int) -> str:
    return _digest(["yclients-deposit-file-row-v1", kind, file_sha, excel_row])


def _sheet_rows(rows: list[list[Any]], header: tuple[str, ...], kind: str) -> tuple[list[list[Any]], list[Any]]:
    if not 3 <= len(rows) <= MAX_ROWS + 2 or tuple(rows[0]) != header:
        raise ValueError(f"DEPOSIT_{kind}_STRUCTURE_INVALID")
    if any(len(row) != len(header) for row in rows):
        raise ValueError(f"DEPOSIT_{kind}_STRUCTURE_INVALID")
    return rows[1:-1], rows[-1]


def parse_sheets(operations_rows: list[list[Any]], accounts_rows: list[list[Any]],
                 operations_sha: str, accounts_sha: str) -> dict[str, Any]:
    """Return source rows and phone aggregates after complete two-file reconciliation.

    The input lists include header and final total rows. No name, email, employee
    or author appears in the returned records, but all source fields contribute
    to the full-row fingerprint. Callers must protect phone-bearing output.
    """
    if not all(re.fullmatch(r"[0-9a-f]{64}", sha) for sha in (operations_sha, accounts_sha)):
        raise ValueError("DEPOSIT_SHA_INVALID")
    operation_data, operation_total = _sheet_rows(operations_rows, OPERATIONS_HEADER, "OPERATIONS")
    account_data, account_total = _sheet_rows(accounts_rows, ACCOUNTS_HEADER, "ACCOUNTS")
    if (_text(operation_total[0]) != "Всего:"
            or _text(operation_total[2]) != "Пополнения:"
            or _text(operation_total[4]) != "Списания:"
            or any(_text(cell) for cell in operation_total[6:])
            or _text(account_total[0]) != "Всего"
            or any(_text(cell) for cell in account_total[1:4])):
        raise ValueError("DEPOSIT_TOTAL_STRUCTURE_INVALID")

    operations: list[dict[str, Any]] = []
    accounts: list[dict[str, Any]] = []
    operation_fingerprints: set[str] = set()
    account_fingerprints: set[str] = set()
    operation_counts = Counter()
    operation_sums = Counter()
    by_phone: dict[str, dict[str, int]] = defaultdict(lambda: {
        "openingCount": 0, "operationCount": 0, "accountCount": 0,
        "topupMinor": 0, "debitMinor": 0, "balanceMinor": 0,
        "accountTopupMinor": 0, "accountDebitMinor": 0,
    })

    for excel_row, row in enumerate(operation_data, start=2):
        occurred = _timestamp(row[0])
        kind = _text(row[1])
        address = _text(row[2])
        account_type = _text(row[7])
        if kind not in OPERATION_TYPES or address not in BRANCH_IDS or account_type != "Депозит":
            raise ValueError("DEPOSIT_OPERATION_TYPE_OR_BRANCH_INVALID")
        amount = _minor(row[3])
        if ((kind == "Открытие" and amount != 0)
                or (kind == "Пополнение" and amount <= 0)
                or (kind == "Списание" and amount >= 0)):
            raise ValueError("DEPOSIT_OPERATION_SIGN_INVALID")
        phone = normalize_phone(row[5])
        # A complete canonical source row, including otherwise unused identity
        # and operator columns, catches exact duplicate records within this XLS.
        fingerprint = _digest([occurred, kind, address, amount, _text(row[4]),
                               phone, _text(row[6]), account_type,
                               _text(row[8]), _text(row[9])])
        if fingerprint in operation_fingerprints:
            raise ValueError("DEPOSIT_OPERATION_DUPLICATE_FINGERPRINT")
        operation_fingerprints.add(fingerprint)
        operations.append({"sourceIdKind": "synthetic_file_row", "sourceKind": "yclients_deposit_operation",
                           "sourceKey": _source_key("operation", operations_sha, excel_row),
                           "sourceFileSha256": operations_sha, "excelRow": excel_row,
                           "canonicalFingerprint": fingerprint, "phoneNormalized": phone,
                           "operationType": kind, "occurredAtLocal": occurred,
                           "sourceAddress": address, "sourceBranchYclientsId": BRANCH_IDS[address],
                           "amountMinor": amount})
        operation_counts[kind] += 1
        operation_sums[kind] += amount
        aggregate = by_phone[phone]
        aggregate["operationCount"] += 1
        if kind == "Открытие":
            aggregate["openingCount"] += 1
        elif kind == "Пополнение":
            aggregate["topupMinor"] += amount
        else:
            aggregate["debitMinor"] += -amount

    for excel_row, row in enumerate(account_data, start=2):
        phone = normalize_phone(row[1])
        if _text(row[3]) != "Депозит":
            raise ValueError("DEPOSIT_ACCOUNT_TYPE_INVALID")
        balance, topup, debit = (_minor(row[index]) for index in (4, 5, 6))
        if min(balance, topup, debit) < 0 or topup - debit != balance:
            raise ValueError("DEPOSIT_ACCOUNT_ARITHMETIC_INVALID")
        fingerprint = _digest([_text(row[0]), phone, _text(row[2]), "Депозит",
                               balance, topup, debit])
        if fingerprint in account_fingerprints:
            raise ValueError("DEPOSIT_ACCOUNT_DUPLICATE_FINGERPRINT")
        account_fingerprints.add(fingerprint)
        accounts.append({"sourceIdKind": "synthetic_file_row", "sourceKind": "yclients_deposit_account",
                         "sourceKey": _source_key("account", accounts_sha, excel_row),
                         "sourceFileSha256": accounts_sha, "excelRow": excel_row,
                         "canonicalFingerprint": fingerprint, "phoneNormalized": phone,
                         "accountType": "Депозит", "balanceMinor": balance,
                         "topupMinor": topup, "debitMinor": debit})
        aggregate = by_phone[phone]
        aggregate["accountCount"] += 1
        aggregate["balanceMinor"] += balance
        aggregate["accountTopupMinor"] += topup
        aggregate["accountDebitMinor"] += debit

    topup = operation_sums["Пополнение"]
    debit = -operation_sums["Списание"]
    balance = topup - debit
    if (operation_counts["Открытие"] != len(accounts)
            or _minor(operation_total[1]) != balance
            or _minor(operation_total[3]) != topup
            or _minor(operation_total[5]) != debit
            or _minor(account_total[4]) != balance
            or _minor(account_total[5]) != topup
            or _minor(account_total[6]) != debit
            or sum(row["balanceMinor"] for row in accounts) != balance
            or sum(row["topupMinor"] for row in accounts) != topup
            or sum(row["debitMinor"] for row in accounts) != debit):
        raise ValueError("DEPOSIT_TOTAL_MISMATCH")

    for aggregate in by_phone.values():
        if (aggregate["openingCount"] != aggregate["accountCount"]
                or aggregate["topupMinor"] != aggregate["accountTopupMinor"]
                or aggregate["debitMinor"] != aggregate["accountDebitMinor"]
                or aggregate["topupMinor"] - aggregate["debitMinor"] != aggregate["balanceMinor"]):
            raise ValueError("DEPOSIT_PHONE_TOTAL_MISMATCH")
    duplicate_phone_count = sum(a["accountCount"] > 1 for a in by_phone.values())
    for account in accounts:
        account["multipleSourceAccounts"] = by_phone[account["phoneNormalized"]]["accountCount"] > 1
    phone_aggregates = {
        phone: {**aggregate, "multipleSourceAccounts": aggregate["accountCount"] > 1}
        for phone, aggregate in sorted(by_phone.items())
    }
    return {"operationRecords": operations, "accountRecords": accounts,
            "phoneAggregates": phone_aggregates,
            "summary": {"operationFileSha256": operations_sha,
                        "accountFileSha256": accounts_sha,
                        "operationCount": len(operations), "accountCount": len(accounts),
                        "phoneCount": len(phone_aggregates),
                        "openingCount": operation_counts["Открытие"],
                        "topupCount": operation_counts["Пополнение"],
                        "debitCount": operation_counts["Списание"],
                        "topupMinor": topup, "debitMinor": debit, "balanceMinor": balance,
                        "multipleSourceAccountPhones": duplicate_phone_count}}


def _load_xls(path: Path, expected_sha: str, header: tuple[str, ...]) -> list[list[Any]]:
    if not path.is_file() or path.suffix.lower() != ".xls" or not 0 < path.stat().st_size <= 32 * 1024 * 1024:
        raise ValueError("DEPOSIT_FILE_INVALID")
    source_bytes = path.read_bytes()
    if not 0 < len(source_bytes) <= 32 * 1024 * 1024:
        raise ValueError("DEPOSIT_FILE_INVALID")
    if hashlib.sha256(source_bytes).hexdigest() != expected_sha:
        raise ValueError("DEPOSIT_FILE_SHA_MISMATCH")
    try:
        import xlrd  # type: ignore[import-not-found]
    except ImportError as exc:
        raise ValueError("DEPOSIT_XLRD_REQUIRED") from exc
    with open(os.devnull, "w", encoding="utf-8") as log:
        book = xlrd.open_workbook(file_contents=source_bytes,
                                  ignore_workbook_corruption=True, logfile=log)
    if book.nsheets != 1:
        raise ValueError("DEPOSIT_SHEET_COUNT_INVALID")
    sheet = book.sheet_by_index(0)
    if sheet.ncols != len(header) or not 3 <= sheet.nrows <= MAX_ROWS + 2:
        raise ValueError("DEPOSIT_SHEET_SHAPE_INVALID")
    return [sheet.row_values(index) for index in range(sheet.nrows)]


def parse_files(operations_xls: Path, accounts_xls: Path,
                operations_sha: str = OPERATIONS_SHA256,
                accounts_sha: str = ACCOUNTS_SHA256) -> dict[str, Any]:
    return parse_sheets(_load_xls(operations_xls, operations_sha, OPERATIONS_HEADER),
                        _load_xls(accounts_xls, accounts_sha, ACCOUNTS_HEADER),
                        operations_sha, accounts_sha)


def select_proof(parsed: dict[str, Any], requested_keys: list[str]) -> dict[str, Any]:
    """Select events and all source account snapshots for their phones.

    The summary and phone totals come from the already reconciled full files.
    A snapshot is intentionally not assigned to one event when phones repeat.
    """
    if (not isinstance(requested_keys, list) or not 1 <= len(requested_keys) <= 100
            or any(not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{64}", key)
                   for key in requested_keys)
            or len(set(requested_keys)) != len(requested_keys)):
        raise ValueError("DEPOSIT_PROOF_REQUEST_INVALID")
    by_key = {event["sourceKey"]: event for event in parsed["operationRecords"]}
    if any(key not in by_key for key in requested_keys):
        raise ValueError("DEPOSIT_PROOF_SOURCE_KEY_MISSING")
    events = [by_key[key] for key in requested_keys]
    phones = {event["phoneNormalized"] for event in events}
    return {"events": events,
            "snapshots": [account for account in parsed["accountRecords"]
                          if account["phoneNormalized"] in phones],
            "perPhone": {phone: parsed["phoneAggregates"][phone] for phone in sorted(phones)},
            "summary": parsed["summary"]}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--operations-xls", "--operations", type=Path, required=True)
    parser.add_argument("--accounts-xls", "--accounts", type=Path, required=True)
    parser.add_argument("--private-output", type=Path,
                        help="Create a 0600 JSON file with phone-bearing parsed records")
    args = parser.parse_args(argv)
    try:
        result = parse_files(args.operations_xls, args.accounts_xls)
        raw_request = sys.stdin.buffer.read(16 * 1024 + 1) if not sys.stdin.isatty() else b""
        if len(raw_request) > 16 * 1024:
            raise ValueError("DEPOSIT_PROOF_REQUEST_LIMIT")
        if raw_request.strip():
            request = json.loads(raw_request)
            if not isinstance(request, dict) or set(request) != {"sourceKeys"}:
                raise ValueError("DEPOSIT_PROOF_REQUEST_INVALID")
            output_value = select_proof(result, request["sourceKeys"])
        else:
            output_value = {"ok": True, **result["summary"]}
        if args.private_output is not None:
            fd = os.open(args.private_output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as output:
                json.dump(output_value, output, ensure_ascii=False, separators=(",", ":"))
                output.write("\n")
        else:
            print(json.dumps(output_value, ensure_ascii=False, sort_keys=True))
        return 0
    except Exception:
        # Source cells and paths may contain personal data: never echo an exception.
        print('{"ok":false,"error":"DEPOSIT_SOURCE_PARSE_FAILED"}', file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
