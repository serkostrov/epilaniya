#!/usr/bin/env python3
"""Validate and privately normalize a user-provided YCLIENTS export offline.

This tool only reads local CSV, JSON, or XLSX files. It does not access YCLIENTS
or import data into the CRM. Dry-run is the default; --write emits normalized
JSONL with owner-only permissions.
"""
from __future__ import annotations

import argparse
import csv
import json
import re
import sys
from collections import Counter
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

BRANCH_IDS = {"641454", "705004", "710247", "1039752"}
BRANCH_NAMES = {
    "641454": "ворошиловский",
    "705004": "кировский",
    "710247": "красноармейский",
    "1039752": "дзержинский",
}
ENTITY_ID_ALIASES = {
    "clients": ("id клиента", "клиент id", "client id", "client_id", "код клиента", "id"),
    "visits": ("id визита", "номер визита", "id записи", "номер записи", "visit id", "record id", "id"),
    "finance": ("id операции", "номер операции", "id транзакции", "id платежа", "номер чека", "transaction id", "payment id", "id"),
}
ALIASES = {
    "client_id": ("id клиента", "клиент id", "client id", "client_id", "id посетителя", "код клиента"),
    "name": ("имя", "фио", "ф.и.о.", "клиент", "имя клиента", "фамилия имя", "name", "full name"),
    "date": ("дата", "дата визита", "дата записи", "дата операции", "дата платежа", "дата создания", "начало", "время начала", "created at", "date", "visit date"),
    "amount": ("сумма", "сумма оплаты", "сумма платежа", "сумма операции", "оплачено", "стоимость", "amount", "total"),
    "branch_id": ("id филиала", "филиал id", "branch id", "branch_id", "ид филиала", "филиал"),
}
REQUIRED = {
    "clients": {"id", "name"},
    "visits": {"id", "client_id", "date"},
    "finance": {"id", "date", "amount"},
}


def norm_header(value: Any) -> str:
    text = str(value or "").replace("ё", "е").strip().lower()
    return re.sub(r"[\s_]+", " ", text)


def _read_csv(path: Path) -> list[dict[str, Any]]:
    raw = path.read_bytes()
    decoded = None
    for encoding in ("utf-8-sig", "cp1251"):
        try:
            decoded = raw.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    if decoded is None:
        raise ValueError("CSV_ENCODING_UNSUPPORTED")
    sample = decoded[:8192]
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=";,\t,")
    except csv.Error:
        dialect = csv.excel
        dialect.delimiter = ";" if sample.count(";") > sample.count(",") else ","
    reader = csv.reader(decoded.splitlines(), dialect=dialect)
    headers = next(reader, None)
    if not headers:
        raise ValueError("CSV_HEADER_MISSING")
    rows = []
    for record_number, values in enumerate(reader, start=2):
        if not values:
            continue
        if len(values) != len(headers):
            raise ValueError(f"CSV_ROW_{record_number}_COLUMN_COUNT_MISMATCH")
        rows.append(dict(zip(headers, values)))
    return rows


def _read_json(path: Path) -> list[dict[str, Any]]:
    value = json.loads(path.read_text(encoding="utf-8-sig"))
    if isinstance(value, dict):
        for key in ("data", "items", "records", "clients", "visits", "payments"):
            if isinstance(value.get(key), list):
                value = value[key]
                break
    if not isinstance(value, list) or any(not isinstance(row, dict) for row in value):
        raise ValueError("JSON_EXPECTED_ARRAY_OF_OBJECTS")
    return value


def _read_xlsx(path: Path) -> list[dict[str, Any]]:
    try:
        import openpyxl
    except ImportError as exc:
        raise ValueError("XLSX_REQUIRES_OPENPYXL") from exc
    book = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        sheet = book.active
        iterator = sheet.iter_rows(values_only=True)
        headers = next(iterator, None)
        if not headers or not any(value is not None for value in headers):
            raise ValueError("XLSX_HEADER_MISSING")
        names = [str(value).strip() if value is not None else "" for value in headers]
        return [dict(zip(names, row)) for row in iterator if any(value is not None for value in row)]
    finally:
        book.close()


def read_rows(path: Path) -> list[dict[str, Any]]:
    suffix = path.suffix.lower()
    if suffix == ".csv":
        return _read_csv(path)
    if suffix == ".json":
        return _read_json(path)
    if suffix == ".xlsx":
        return _read_xlsx(path)
    raise ValueError("INPUT_FORMAT_UNSUPPORTED_USE_CSV_JSON_OR_XLSX")


def alias_map(row: dict[str, Any], entity: str) -> dict[str, Any]:
    normalized = {norm_header(key): value for key, value in row.items() if key is not None}
    mapped: dict[str, Any] = {}
    for alias in ENTITY_ID_ALIASES[entity]:
        key = norm_header(alias)
        if key in normalized and normalized[key] not in (None, ""):
            mapped["id"] = normalized[key]
            break
    for field, aliases in ALIASES.items():
        for alias in aliases:
            key = norm_header(alias)
            if key in normalized and normalized[key] not in (None, ""):
                mapped[field] = normalized[key]
                break
    return mapped


def parse_date(value: Any) -> str:
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return datetime.combine(value, datetime.min.time()).isoformat()
    text = str(value or "").strip()
    if not text:
        raise ValueError("DATE_REQUIRED")
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00")).isoformat()
    except ValueError:
        pass
    for pattern in ("%d.%m.%Y %H:%M:%S", "%d.%m.%Y %H:%M", "%d.%m.%Y", "%d/%m/%Y", "%Y/%m/%d"):
        try:
            return datetime.strptime(text, pattern).isoformat()
        except ValueError:
            continue
    raise ValueError("DATE_INVALID")


def parse_amount_minor(value: Any) -> int:
    if isinstance(value, (int, float, Decimal)) and not isinstance(value, bool):
        amount = Decimal(str(value))
    else:
        text = str(value or "").strip().replace("−", "-")
        negative = text.startswith("(") and text.endswith(")")
        text = text.strip("() ").replace(" ", "").replace(" ", "")
        text = re.sub(r"руб(?:лей|ля|ль)?\.?|₽", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s+", "", text)
        if "," in text and "." in text:
            decimal_mark = "," if text.rfind(",") > text.rfind(".") else "."
            grouping_mark = "." if decimal_mark == "," else ","
            text = text.replace(grouping_mark, "").replace(decimal_mark, ".")
        elif "," in text:
            text = text.replace(",", ".")
        try:
            amount = Decimal(text)
        except InvalidOperation as exc:
            raise ValueError("AMOUNT_INVALID") from exc
        if negative:
            amount = -amount
    if not amount.is_finite() or amount.as_tuple().exponent < -2:
        raise ValueError("AMOUNT_PRECISION_INVALID")
    minor = amount * 100
    if minor != minor.to_integral_value():
        raise ValueError("AMOUNT_PRECISION_INVALID")
    return int(minor)


def normalize_rows(rows: list[dict[str, Any]], entity: str, branch_id: str) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    if branch_id not in BRANCH_IDS:
        raise ValueError("BRANCH_ID_UNKNOWN")
    if entity not in REQUIRED:
        raise ValueError("ENTITY_UNSUPPORTED")
    output: dict[str, dict[str, Any]] = {}
    duplicate_count = 0
    dates: list[str] = []
    amount_total = 0
    for row_number, raw in enumerate(rows, start=2):
        mapped = alias_map(raw, entity)
        missing = REQUIRED[entity] - mapped.keys()
        if missing:
            raise ValueError(f"ROW_{row_number}_SCHEMA_MISSING_{'_'.join(sorted(missing)).upper()}")
        source_value = mapped["id"]
        if isinstance(source_value, float) and source_value.is_integer():
            source_value = int(source_value)
        source_id = str(source_value).strip()
        if not source_id or source_id.lower() in {"nan", "none"}:
            raise ValueError(f"ROW_{row_number}_SOURCE_ID_INVALID")
        branch_value = mapped.get("branch_id", branch_id)
        if isinstance(branch_value, float) and branch_value.is_integer():
            branch_value = int(branch_value)
        source_branch = str(branch_value).strip()
        if source_branch.isdigit() and source_branch != branch_id:
            raise ValueError(f"ROW_{row_number}_BRANCH_ID_MISMATCH")
        if not source_branch.isdigit() and norm_header(source_branch) != BRANCH_NAMES[branch_id]:
            raise ValueError(f"ROW_{row_number}_BRANCH_NAME_MISMATCH")
        record = {
            "entity": entity,
            "branch_yclients_id": branch_id,
            "source_id": source_id,
            "source_fields": {str(key).strip(): (value.isoformat() if isinstance(value, (date, datetime)) else value) for key, value in raw.items() if key is not None},
        }
        if "client_id" in mapped:
            record["client_source_id"] = str(mapped["client_id"]).strip()
        if "name" in mapped:
            record["name"] = str(mapped["name"]).strip()
        if "date" in mapped:
            record["occurred_at"] = parse_date(mapped["date"])
        if "amount" in mapped:
            record["amount_minor"] = parse_amount_minor(mapped["amount"])
        previous = output.get(source_id)
        if previous:
            duplicate_count += 1
            if previous != record:
                raise ValueError(f"ROW_{row_number}_DUPLICATE_ID_CONFLICT")
            continue
        output[source_id] = record
        if "occurred_at" in record:
            dates.append(record["occurred_at"])
        amount_total += record.get("amount_minor", 0)
    summary = {
        "entity": entity,
        "branch_yclients_id": branch_id,
        "input_rows": len(rows),
        "unique_source_ids": len(output),
        "identical_duplicates_removed": duplicate_count,
        "date_min": min(dates) if dates else None,
        "date_max": max(dates) if dates else None,
        "amount_total_minor": amount_total if entity == "finance" else None,
    }
    return list(output.values()), summary


def main() -> int:
    parser = argparse.ArgumentParser(description="Offline validate and normalize local YCLIENTS exports (no CRM import).")
    parser.add_argument("input", type=Path)
    parser.add_argument("--entity", required=True, choices=sorted(REQUIRED))
    parser.add_argument("--branch-id", required=True, help="YCLIENTS source ID: 641454, 705004, 710247, or 1039752")
    parser.add_argument("--write", action="store_true", help="Write normalized JSONL locally; default is dry-run only")
    parser.add_argument("--output", type=Path, help="Private JSONL output path; required with --write")
    args = parser.parse_args()
    try:
        rows = read_rows(args.input)
        records, summary = normalize_rows(rows, args.entity, args.branch_id)
        if args.write:
            if not args.output:
                raise ValueError("OUTPUT_REQUIRED_WITH_WRITE")
            if args.output.exists():
                raise ValueError("OUTPUT_ALREADY_EXISTS_CHOOSE_ANOTHER_PATH")
            args.output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            args.output.parent.chmod(0o700)
            with args.output.open("w", encoding="utf-8") as handle:
                for record in records:
                    handle.write(json.dumps(record, ensure_ascii=False, default=str) + "\n")
            args.output.chmod(0o600)
            summary["normalized_file_written"] = True
        else:
            summary["dry_run"] = True
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        return 0
    except (OSError, ValueError, csv.Error, json.JSONDecodeError) as error:
        # Error messages contain schema/row numbers only, never data values.
        message = str(error)
        print(json.dumps({"ok": False, "error": message}, ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
