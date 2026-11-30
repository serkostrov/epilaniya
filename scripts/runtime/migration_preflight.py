#!/usr/bin/env python3
"""Local, read-only source preflight for WF-27 and employee WF-29 drafts.

Never submits an action. All source-derived output stays in the ignored,
owner-only .runtime/migration-preflight directory.
"""

import argparse
import csv
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile


ROOT = Path(__file__).resolve().parents[2]
PRIVATE_ROOT = ROOT / ".runtime" / "migration-preflight"
SUPPORTED = {"cities", "branches", "clients", "channels", "source_aliases", "services", "service_offers", "retail_items"}
REQUIRED = {
    "cities": {"code", "name", "timezone", "active"},
    "branches": {"code", "name", "city_id", "address", "timezone", "opening_hours_json", "active"},
    "clients": {"active"},
    "channels": {"code", "name", "is_direct", "is_unknown", "active"},
    "source_aliases": {"source_system", "raw_key", "normalized_key", "channel_id", "active"},
    "services": {"code", "name", "base_price_minor", "duration_minutes", "requires_resource", "is_promotion", "for_new_clients", "active"},
    "service_offers": {"service_id", "branch_id", "online_available", "active"},
    "retail_items": {"code", "name", "price_minor", "active"},
}
ALLOWED = {
    "cities": {"code", "name", "timezone", "active"},
    "branches": {"code", "name", "city_id", "address", "timezone", "opening_hours_json", "active", "sort_order"},
    "clients": {"full_name", "birth_date", "personal_discount_bps", "first_source_id", "first_touchpoint_id", "first_source_known_at", "responsible_employee_id", "bonus_balance_minor", "files", "note", "merged_into_id", "active"},
    "channels": {"code", "name", "group_name", "is_direct", "is_unknown", "active"},
    "source_aliases": {"source_system", "raw_key", "normalized_key", "channel_id", "active"},
    "services": {"code", "name", "category", "base_price_minor", "duration_minutes", "resource_type_ids", "requires_resource", "is_promotion", "for_new_clients", "active"},
    "service_offers": {"service_id", "branch_id", "price_minor", "duration_minutes", "online_available", "active"},
    "retail_items": {"code", "name", "price_minor", "branch_ids", "active"},
}
BOOL_FIELDS = {"active", "is_direct", "is_unknown", "requires_resource", "is_promotion", "for_new_clients", "online_available"}
MONEY_FIELDS = {"bonus_balance_minor", "base_price_minor", "price_minor"}
REF_FIELDS = {"first_source_id": "channels", "first_touchpoint_id": "touchpoints", "responsible_employee_id": "employees", "channel_id": "channels", "city_id": "cities", "service_id": "services", "branch_id": "branches"}
FINANCIAL_KINDS = {"visit", "lead", "sale", "payment", "payment_allocation", "refund", "expense", "receivable", "product_balance", "cash_opening"}
AMOUNT_KINDS = {"sale", "payment", "payment_allocation", "refund", "expense", "receivable", "product_balance", "cash_opening"}
CHANNEL_KINDS = {"lead", "sale", "expense"}
CLIENT_KINDS = {"visit", "sale", "payment", "refund", "receivable", "product_balance"}


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)


def digest_file(path):
    hash_value = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            hash_value.update(chunk)
    return hash_value.hexdigest()


def cell(value):
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    return "" if value is None else str(value).strip()


def rows_from_file(path, source):
    header_row = source.get("headerRow", 1)
    if not isinstance(header_row, int) or header_row < 1:
        raise ValueError(f"Invalid headerRow: {path.name}")
    if path.suffix.lower() == ".csv":
        if source.get("sheet"):
            raise ValueError("CSV source cannot specify sheet")
        with path.open("r", encoding="utf-8-sig", newline="") as stream:
            reader = csv.reader(stream, strict=True)
            all_rows = list(reader)
        sheet = "CSV"
    elif path.suffix.lower() == ".xlsx":
        try:
            from openpyxl import load_workbook
        except ImportError as error:
            raise RuntimeError("XLSX analysis requires the bundled Python runtime with openpyxl") from error
        book = load_workbook(path, read_only=True, data_only=True)
        try:
            sheet = source.get("sheet")
            if not sheet:
                if len(book.sheetnames) != 1:
                    raise ValueError(f"Specify sheet for multi-sheet workbook: {path.name}")
                sheet = book.sheetnames[0]
            if sheet not in book:
                raise ValueError(f"Sheet not found: {sheet}")
            all_rows = [list(row) for row in book[sheet].iter_rows(values_only=True)]
        finally:
            book.close()
    else:
        raise ValueError(f"Only CSV/XLSX sources are supported: {path.name}")
    if len(all_rows) < header_row:
        raise ValueError(f"Missing header row: {path.name}")
    headers = [cell(item) for item in all_rows[header_row - 1]]
    if not all(headers) or len(set(headers)) != len(headers):
        raise ValueError(f"Empty or duplicate column headers: {path.name}")
    result = []
    for row_number, values in enumerate(all_rows[header_row:], header_row + 1):
        if not any(cell(value) for value in values):
            continue
        if len(values) != len(headers):
            raise ValueError(f"Column count mismatch at {path.name}:{row_number}: expected {len(headers)}, got {len(values)}")
        result.append((row_number, dict(zip(headers, map(cell, values)))))
    return sheet, headers, result


def issue(issues, code, source, row=None, field=None, detail=None):
    entry = {"code": code, "source": str(source)}
    if row is not None:
        entry["row"] = row
    if field is not None:
        entry["field"] = field
    if detail is not None:
        entry["detail"] = detail
    issues.append(entry)


def phone(value):
    digits = re.sub(r"\D", "", value)
    if len(digits) == 11 and digits[0] in "78":
        return "+7" + digits[1:]
    if 10 <= len(digits) <= 15 and value.strip().startswith("+"):
        return "+" + digits
    return None


def money_minor(value, unit):
    clean = value.replace("\u00a0", "").replace(" ", "").replace(",", ".")
    if not clean or not re.fullmatch(r"-?\d+(?:\.\d{1,2})?", clean):
        raise ValueError("Invalid monetary value")
    try:
        amount = Decimal(clean)
        minor = amount if unit == "minor" else amount * 100 if unit == "rub" else None
    except InvalidOperation as error:
        raise ValueError("Invalid monetary value") from error
    if minor is None or minor != minor.to_integral_value():
        raise ValueError("Money must resolve to whole minor units")
    return int(minor)


def mapped_value(spec, row):
    if isinstance(spec, str):
        return row[spec]
    if not isinstance(spec, dict) or ("column" in spec) == ("value" in spec):
        raise ValueError("Each column map needs exactly one column or literal value")
    value = row[spec["column"]] if "column" in spec else spec["value"]
    if "map" in spec:
        key = cell(value)
        if key not in spec["map"]:
            raise KeyError(f"Unmapped source value: {key}")
        value = spec["map"][key]
    transform = spec.get("transform")
    if transform == "rub_to_minor":
        return str(money_minor(cell(value), "rub"))
    if transform == "minor":
        return str(money_minor(cell(value), "minor"))
    if transform == "bool":
        if isinstance(value, bool):
            return value
        text = cell(value).casefold()
        if text in {"true", "1", "yes", "да"}:
            return True
        if text in {"false", "0", "no", "нет"}:
            return False
        raise ValueError("Invalid boolean")
    if transform not in (None, "trim"):
        raise ValueError(f"Unsupported transform: {transform}")
    return cell(value) if isinstance(value, str) else value


def required_columns(source, headers):
    columns = [source.get("externalIdColumn"), source.get("phoneColumn"), source.get("sourceColumn"), source.get("branchColumn")]
    columns += [spec if isinstance(spec, str) else spec.get("column") for spec in source.get("columns", {}).values()]
    columns += [item.get("column") for item in source.get("moneyColumns", [])]
    financial = source.get("financial") or {}
    if not isinstance(financial, dict):
        raise ValueError("financial mapping must be an object")
    columns += [financial.get(key) for key in ("dateColumn", "amountColumn", "currencyColumn", "clientExternalIdColumn", "relatedExternalIdColumn", "paymentExternalIdColumn", "receivableExternalIdColumn")]
    missing = [name for name in columns if name and name not in headers]
    if missing:
        raise ValueError(f"Missing mapped column(s): {', '.join(missing)}")


def assess_data(module, data, manifest, issues, path, row_number):
    for field in sorted(data.keys() - ALLOWED[module]):
        issue(issues, "WF27_FIELD_UNSUPPORTED", path, row_number, field)
    for field in sorted(REQUIRED[module] - data.keys()):
        issue(issues, "REQUIRED_FIELD_MISSING", path, row_number, field)
    if module == "clients" and not data.get("full_name"):
        issue(issues, "CLIENT_NAME_MISSING", path, row_number, "full_name")
    for field, value in data.items():
        if field in REQUIRED[module] and value in (None, ""):
            issue(issues, "REQUIRED_FIELD_EMPTY", path, row_number, field)
        if field in BOOL_FIELDS and not isinstance(value, bool):
            issue(issues, "INVALID_BOOLEAN", path, row_number, field)
        if field in MONEY_FIELDS and (not isinstance(value, str) or not re.fullmatch(r"(?:0|[1-9]\d{0,14})", value)):
            issue(issues, "INVALID_MINOR_MONEY", path, row_number, field)
        if field in REF_FIELDS and value not in (None, ""):
            target = REF_FIELDS[field]
            known = {str(item) for item in manifest.get("knownReferences", {}).get(target, [])}
            if not re.fullmatch(r"\d+", str(value)) or str(value) not in known:
                issue(issues, "REFERENCE_NOT_VERIFIED", path, row_number, field)
        if field == "duration_minutes" and (not isinstance(value, str) or not re.fullmatch(r"[1-9]\d*", value)):
            issue(issues, "INVALID_DURATION", path, row_number, field)


def analyze_sources(manifest, inventory, issues):
    records, provenance, phones, names, external_ids = [], [], {}, {}, set()
    existing_ids = {(item["module"], str(item["externalId"])) for item in manifest.get("existingExternalIds", [])}
    totals = {}
    sources = manifest.get("sources", [])
    for source in sources:
        path = Path(source["file"]).expanduser().resolve(strict=True)
        sheet, headers, rows = rows_from_file(path, source)
        required_columns(source, headers)
        checksum = digest_file(path)
        inventory.append({"file": str(path), "sha256": checksum, "bytes": path.stat().st_size, "sheet": sheet, "headers": headers, "rows": len(rows), "module": source["module"], "attachmentId": source.get("attachmentId")})
        if path.stat().st_size > 32 * 1024 * 1024:
            issue(issues, "WF27_FILE_TOO_LARGE", path)
        module = source["module"]
        if module in SUPPORTED and (not source.get("externalIdColumn") or not isinstance(source.get("columns"), dict)):
            raise ValueError(f"Explicit externalIdColumn and columns required: {path.name}")
        if module not in SUPPORTED:
            issue(issues, "WF27_MODULE_UNSUPPORTED", path, detail=module)
        if module == "clients" and source.get("phoneColumn"):
            issue(issues, "CLIENT_CONTACTS_NOT_IN_WF27", path)
        if module == "clients" and source.get("sourceColumn") and "first_source_id" not in source["columns"]:
            issue(issues, "SOURCE_NOT_MAPPED_IN_TARGET", path, field="first_source_id")
        for row_number, row in rows:
            context = {"file": str(path), "sha256": checksum, "sheet": sheet, "row": row_number, "rowSha256": hashlib.sha256(canonical(row).encode()).hexdigest()}
            if source.get("branchColumn"):
                raw = row[source["branchColumn"]]
                branch_id = source.get("branchMap", {}).get(raw)
                context["branchRaw"] = raw
                context["branchId"] = branch_id
                if not branch_id:
                    issue(issues, "BRANCH_UNMAPPED", path, row_number)
                elif str(branch_id) not in {str(item) for item in manifest.get("knownReferences", {}).get("branches", [])}:
                    issue(issues, "BRANCH_NOT_VERIFIED", path, row_number)
            if source.get("sourceColumn"):
                raw = row[source["sourceColumn"]]
                channel_id = source.get("sourceMap", {}).get(raw)
                context["sourceRaw"] = raw
                context["channelId"] = channel_id
                if not channel_id:
                    issue(issues, "SOURCE_UNMAPPED", path, row_number)
                elif str(channel_id) not in {str(item) for item in manifest.get("knownReferences", {}).get("channels", [])}:
                    issue(issues, "SOURCE_REFERENCE_NOT_VERIFIED", path, row_number)
            for money_col in source.get("moneyColumns", []):
                raw = row[money_col["column"]]
                if raw:
                    try:
                        amount = money_minor(raw, money_col["unit"])
                        key = f"{path}:{money_col['column']}"
                        totals[key] = totals.get(key, 0) + amount
                    except (ValueError, KeyError):
                        issue(issues, "SOURCE_MONEY_INVALID", path, row_number, money_col["column"])
            if module not in SUPPORTED:
                continue
            external_id = row[source["externalIdColumn"]]
            if not external_id:
                issue(issues, "EXTERNAL_ID_MISSING", path, row_number)
                continue
            identity = (module, external_id)
            if identity in external_ids:
                issue(issues, "EXTERNAL_ID_COLLISION", path, row_number)
            external_ids.add(identity)
            if identity in existing_ids:
                issue(issues, "EXTERNAL_ID_ALREADY_MAPPED", path, row_number)
            data = {}
            for field, spec in source["columns"].items():
                try:
                    data[field] = mapped_value(spec, row)
                except (ValueError, KeyError) as error:
                    issue(issues, "COLUMN_MAPPING_FAILED", path, row_number, field, str(error))
            assess_data(module, data, manifest, issues, path, row_number)
            if module == "clients" and data.get("full_name"):
                normalized_name = " ".join(str(data["full_name"]).casefold().split())
                names.setdefault(normalized_name, []).append({"file": str(path), "row": row_number, "externalId": external_id})
            if source.get("phoneColumn"):
                normalized = phone(row[source["phoneColumn"]])
                context["normalizedPhone"] = normalized
                if row[source["phoneColumn"]] and not normalized:
                    issue(issues, "PHONE_INVALID", path, row_number, source["phoneColumn"])
                if normalized:
                    phones.setdefault(normalized, []).append({"file": str(path), "row": row_number, "externalId": external_id})
            records.append({"module": module, "externalId": external_id, "data": data})
            provenance.append(context)
    duplicates = [{"kind": "phone", "normalizedPhone": key, "candidates": refs} for key, refs in sorted(phones.items()) if len(refs) > 1]
    duplicates += [{"kind": "exact_name", "normalizedName": key, "candidates": refs} for key, refs in sorted(names.items()) if len(refs) > 1]
    if duplicates:
        issue(issues, "DUPLICATE_PHONE_CANDIDATES", "all sources", detail=len(duplicates))
    return records, provenance, duplicates, totals


def financial_date(value, date_format):
    if not value:
        raise ValueError("Financial date is empty")
    try:
        parsed = datetime.strptime(value, date_format) if date_format else datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        raise ValueError("Financial date requires ISO or explicit dateFormat") from error
    return parsed.date().isoformat()


def analyze_financial_sources(manifest, inventory, client_records, issues):
    """Inventory historical facts without creating financial CRM records.

    Aggregates are deliberately separate by fact kind; sale, payment and debt
    totals are not interchangeable and no opening balance is inferred.
    """
    facts, aggregate = [], {}
    inventory_keys = {(item["file"], item["sheet"]): item["sha256"] for item in inventory}
    client_ids = {record["externalId"] for record in client_records if record["module"] == "clients"}
    client_ids.update(str(item["externalId"]) for item in manifest.get("existingExternalIds", []) if item.get("module") == "clients")
    known_branches = {str(item) for item in manifest.get("knownReferences", {}).get("branches", [])}
    known_channels = {str(item) for item in manifest.get("knownReferences", {}).get("channels", [])}
    seen_ids = set()
    for source in manifest.get("sources", []):
        financial = source.get("financial")
        if financial is None:
            continue
        if not isinstance(financial, dict) or financial.get("kind") not in FINANCIAL_KINDS:
            raise ValueError("financial.kind must name a supported historical fact category")
        kind = financial["kind"]
        path = Path(source["file"]).expanduser().resolve(strict=True)
        sheet, headers, rows = rows_from_file(path, source)
        required_columns(source, headers)
        if digest_file(path) != inventory_keys.get((str(path), sheet)):
            raise ValueError(f"Source changed during preflight: {path.name}")
        if not source.get("externalIdColumn"):
            issue(issues, "FINANCIAL_EXTERNAL_ID_COLUMN_REQUIRED", path)
        if not source.get("branchColumn"):
            issue(issues, "FINANCIAL_BRANCH_COLUMN_REQUIRED", path)
        if not financial.get("dateColumn"):
            issue(issues, "FINANCIAL_DATE_COLUMN_REQUIRED", path)
        if kind in AMOUNT_KINDS and (not financial.get("amountColumn") or financial.get("amountUnit") not in {"rub", "minor"}):
            issue(issues, "FINANCIAL_AMOUNT_MAPPING_REQUIRED", path)
        if kind in CLIENT_KINDS and not financial.get("clientExternalIdColumn"):
            issue(issues, "FINANCIAL_CLIENT_LINK_REQUIRED", path)
        if kind in CHANNEL_KINDS and not source.get("sourceColumn"):
            issue(issues, "ANALYTICS_CHANNEL_MAPPING_REQUIRED", path)
        if kind in {"payment", "refund", "receivable", "product_balance"} and not financial.get("relatedExternalIdColumn"):
            issue(issues, "FINANCIAL_RELATED_LINK_REQUIRED", path)
        if kind == "payment_allocation" and (not financial.get("paymentExternalIdColumn") or not financial.get("receivableExternalIdColumn")):
            issue(issues, "PAYMENT_ALLOCATION_LINKS_REQUIRED", path)
        if not financial.get("currencyColumn") and not financial.get("currency") and kind in AMOUNT_KINDS:
            issue(issues, "FINANCIAL_CURRENCY_UNVERIFIED", path)
        for row_number, row in rows:
            row_issue_start = len(issues)
            external_id = row.get(source.get("externalIdColumn", ""), "")
            identity = (kind, external_id)
            if not external_id:
                issue(issues, "FINANCIAL_EXTERNAL_ID_MISSING", path, row_number)
            elif identity in seen_ids:
                issue(issues, "FINANCIAL_EXTERNAL_ID_COLLISION", path, row_number)
            else:
                seen_ids.add(identity)
            branch_raw = row.get(source.get("branchColumn", ""), "")
            branch_id = source.get("branchMap", {}).get(branch_raw)
            if not branch_id:
                issue(issues, "FINANCIAL_BRANCH_UNMAPPED", path, row_number)
            elif str(branch_id) not in known_branches:
                issue(issues, "FINANCIAL_BRANCH_NOT_VERIFIED", path, row_number)
            channel_raw = row.get(source.get("sourceColumn", ""), "")
            channel_id = source.get("sourceMap", {}).get(channel_raw)
            if kind in CHANNEL_KINDS and not channel_id:
                issue(issues, "ANALYTICS_CHANNEL_UNMAPPED", path, row_number)
            elif channel_id and str(channel_id) not in known_channels:
                issue(issues, "ANALYTICS_CHANNEL_NOT_VERIFIED", path, row_number)
            amount = None
            if financial.get("amountColumn"):
                raw = row[financial["amountColumn"]]
                try:
                    amount = money_minor(raw, financial.get("amountUnit"))
                except ValueError:
                    issue(issues, "FINANCIAL_AMOUNT_INVALID", path, row_number, financial["amountColumn"])
            currency = row[financial["currencyColumn"]] if financial.get("currencyColumn") else financial.get("currency")
            if kind in AMOUNT_KINDS and currency != "RUB":
                issue(issues, "FINANCIAL_CURRENCY_MISMATCH", path, row_number)
            occurred_on = None
            if financial.get("dateColumn"):
                raw_date = row[financial["dateColumn"]]
                try:
                    occurred_on = financial_date(raw_date, financial.get("dateFormat"))
                    if ":" in raw_date and not re.search(r"(?:Z|[+-]\d{2}:\d{2})$", raw_date) and not financial.get("sourceTimeZone"):
                        issue(issues, "FINANCIAL_TIMEZONE_UNVERIFIED", path, row_number)
                except ValueError:
                    issue(issues, "FINANCIAL_DATE_INVALID", path, row_number, financial["dateColumn"])
            client_id = row.get(financial.get("clientExternalIdColumn", ""), "")
            if kind in CLIENT_KINDS and financial.get("clientExternalIdColumn"):
                if not client_id:
                    issue(issues, "FINANCIAL_CLIENT_LINK_MISSING", path, row_number)
                elif not client_ids:
                    issue(issues, "FINANCIAL_CLIENT_REFERENCE_UNVERIFIED", path, row_number)
                elif client_id not in client_ids:
                    issue(issues, "FINANCIAL_CLIENT_NOT_IN_EXPORT", path, row_number)
            related_id = row.get(financial.get("relatedExternalIdColumn", ""), "")
            if kind in {"payment", "refund", "receivable", "product_balance"} and financial.get("relatedExternalIdColumn") and not related_id:
                issue(issues, "FINANCIAL_RELATED_LINK_MISSING", path, row_number)
            payment_id = row.get(financial.get("paymentExternalIdColumn", ""), "")
            receivable_id = row.get(financial.get("receivableExternalIdColumn", ""), "")
            if kind == "payment_allocation" and financial.get("paymentExternalIdColumn") and not payment_id:
                issue(issues, "PAYMENT_ALLOCATION_PAYMENT_MISSING", path, row_number)
            if kind == "payment_allocation" and financial.get("receivableExternalIdColumn") and not receivable_id:
                issue(issues, "PAYMENT_ALLOCATION_RECEIVABLE_MISSING", path, row_number)
            fact = {"kind": kind, "externalId": external_id, "sourceFile": str(path), "sourceSha256": inventory_keys[(str(path), sheet)], "sheet": sheet, "row": row_number, "branchId": branch_id, "branchRaw": branch_raw, "channelId": channel_id, "channelRaw": channel_raw, "clientExternalId": client_id, "relatedExternalId": related_id, "paymentExternalId": payment_id, "receivableExternalId": receivable_id, "occurredOn": occurred_on, "amountMinor": str(amount) if amount is not None else None, "currency": currency}
            facts.append(fact)
            key = (kind, str(branch_id or "unmapped"), str(channel_id or "unmapped"))
            group = aggregate.setdefault(key, {"kind": kind, "branchId": branch_id, "channelId": channel_id, "rows": 0, "rowsWithIssues": 0, "validAmountRows": 0, "amountMinor": 0})
            group["rows"] += 1
            if len(issues) > row_issue_start:
                group["rowsWithIssues"] += 1
            if amount is not None and currency == "RUB" and len(issues) == row_issue_start:
                group["validAmountRows"] += 1
                group["amountMinor"] += amount
    groups = [{**value, "amountMinor": str(value["amountMinor"]) if value["validAmountRows"] else None} for _, value in sorted(aggregate.items())]
    kinds = {fact["kind"] for fact in facts}
    required_kinds = manifest.get("requiredFinancialKinds", [])
    if not isinstance(required_kinds, list) or any(kind not in FINANCIAL_KINDS for kind in required_kinds):
        raise ValueError("requiredFinancialKinds must contain supported fact categories")
    expected_branches = manifest.get("expectedBranchIds", [])
    if not isinstance(expected_branches, list) or any(str(item) not in known_branches for item in expected_branches):
        raise ValueError("expectedBranchIds must be a list of verified branch IDs")
    coverage = {"presentKinds": sorted(kinds), "requiredButMissingKinds": sorted(set(required_kinds) - kinds), "expectedBranchIds": expected_branches, "groups": groups, "sourceOnly": True, "notPostedToCRM": True, "businessReconciliation": "pending source exports, approved mapping and target readback"}
    return facts, coverage


def analyze_employees(paths, inventory, issues):
    versions = []
    for value in paths:
        path = Path(value).expanduser().resolve(strict=True)
        sheet, headers, rows = rows_from_file(path, {})
        expected = ["ФИО сотрудника", "Район", "Почта", "Номер телефона", "Должность"]
        if headers[:5] != expected:
            raise ValueError(f"Unexpected employee columns: {path.name}")
        checksum = digest_file(path)
        inventory.append({"file": str(path), "sha256": checksum, "bytes": path.stat().st_size, "sheet": sheet, "headers": headers, "rows": len(rows), "module": "employees (WF-29 draft only)"})
        drafts, signatures = [], set()
        for row_number, row in rows:
            raw_phone = row["Номер телефона"]
            normalized = phone(raw_phone)
            if raw_phone and not normalized:
                issue(issues, "PHONE_INVALID", path, row_number, "Номер телефона")
            draft = {"provenance": {"file": str(path), "sha256": checksum, "sheet": sheet, "row": row_number}, "employee": {"full_name": row["ФИО сотрудника"], "phone": normalized, "email": row["Почта"]}, "branchRaw": row["Район"], "positionRaw": row["Должность"], "requires": ["confirmed branch ID", "confirmed position ID", "status", "user/role mapping", "approval"]}
            drafts.append(draft)
            signatures.add(hashlib.sha256(canonical(row).encode()).hexdigest())
        versions.append({"file": str(path), "rows": len(rows), "drafts": drafts, "signatures": signatures})
    comparisons = []
    for first, second in zip(versions, versions[1:]):
        comparisons.append({"first": first["file"], "second": second["file"], "onlyFirst": len(first["signatures"] - second["signatures"]), "onlySecond": len(second["signatures"] - first["signatures"]), "same": len(first["signatures"] & second["signatures"])})
    return [{"file": item["file"], "rows": item["rows"], "drafts": item["drafts"]} for item in versions], comparisons


def write_private(directory, name, value):
    target = directory / name
    descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2, sort_keys=True)
        stream.write("\n")


def preflight(manifest=None, employee_workbooks=(), output_root=PRIVATE_ROOT):
    output_root = Path(output_root).resolve()
    if output_root != PRIVATE_ROOT.resolve() and PRIVATE_ROOT.resolve() not in output_root.parents:
        raise ValueError("Output must remain under ignored .runtime/migration-preflight")
    output_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory = Path(tempfile.mkdtemp(prefix="run-", dir=output_root))
    inventory, issues = [], []
    records, provenance, duplicates, totals = analyze_sources(manifest, inventory, issues) if manifest else ([], [], [], {})
    financial_facts, financial_coverage = analyze_financial_sources(manifest, inventory, records, issues) if manifest else ([], {"presentKinds": [], "requiredButMissingKinds": [], "expectedBranchIds": [], "groups": [], "sourceOnly": True, "notPostedToCRM": True})
    for kind in financial_coverage["requiredButMissingKinds"]:
        issue(issues, "FINANCIAL_SOURCE_KIND_MISSING", "manifest", detail=kind)
    for branch_id in financial_coverage["expectedBranchIds"]:
        if not any(str(fact["branchId"]) == str(branch_id) for fact in financial_facts):
            issue(issues, "FINANCIAL_BRANCH_NO_FACTS", "manifest", detail=str(branch_id))
    employees, comparisons = analyze_employees(employee_workbooks, inventory, issues)
    packets = []
    if manifest:
        source_files = [item for item in inventory if item["module"] in SUPPORTED]
        attachments = {}
        for item in source_files:
            attachment_id = str(item.get("attachmentId") or "")
            if attachment_id in attachments and attachments[attachment_id] != item["sha256"]:
                issue(issues, "ATTACHMENT_ID_COLLISION", item["file"])
            attachments[attachment_id] = item["sha256"]
        attachment_ids = list(attachments)
        attachments_ready = bool(source_files) and all(re.fullmatch(r"\d+", item) for item in attachment_ids) and not any(item["code"] == "ATTACHMENT_ID_COLLISION" for item in issues)
        if source_files and not attachments_ready:
            issue(issues, "CORTEZA_ATTACHMENT_IDS_REQUIRED", "all sources")
        if manifest.get("sourceSystem") not in {"yclients", "amocrm", "platrum", "test"} or not manifest.get("sourceTenant") or not manifest.get("mappingVersion") or not re.fullmatch(r"\d+", str(manifest.get("networkId", ""))):
            issue(issues, "WF27_CONTEXT_INCOMPLETE", "manifest")
        for start in range(0, len(records), 1000):
            chunk = records[start:start + 1000]
            request = {"networkId": str(manifest.get("networkId", "")), "mode": "preview", "sourceSystem": manifest.get("sourceSystem"), "sourceTenant": manifest.get("sourceTenant"), "sourceFileIds": attachment_ids if attachments_ready else [], "checksums": attachments if attachments_ready else {}, "mappingVersion": manifest.get("mappingVersion"), "records": chunk}
            operation_key = "migration-preview:" + hashlib.sha256(canonical(request).encode()).hexdigest()
            packet = {"operationKey": operation_key, "request": request, "provenance": provenance[start:start + 1000], "wf27RequestMetadataComplete": attachments_ready and not any(item["code"] == "WF27_CONTEXT_INCOMPLETE" for item in issues), "safeForApply": False, "serverChecksStillRequired": ["attachment ownership and SHA-256", "live external ID collisions", "native field validation", "operator scope"]}
            packets.append(packet)
            write_private(directory, f"packet-{len(packets):04d}.json", packet)
    reconciliation = {"sourceCounts": [{"file": item["file"], "module": item["module"], "rows": item["rows"]} for item in inventory], "candidateCounts": {module: sum(record["module"] == module for record in records) for module in sorted(SUPPORTED)}, "sourceMoneyTotalsMinor": {key: str(value) for key, value in sorted(totals.items())}, "financialSourceCoverage": financial_coverage, "requiredForFinancialAcceptance": ["historical visits and visit items by all four branches", "sales and sale items", "payments, allocations, refunds and cash balances", "active packages, certificates, installments, remaining units and debts", "expense and marketing-channel totals"], "actualFinancialReconciliation": "not run; WF-27 does not import historical finance or visit facts"}
    summary = {"files": len(inventory), "sourceRows": sum(item["rows"] for item in inventory if item["module"] != "employees (WF-29 draft only)"), "candidateRecords": len(records), "financialSourceFacts": len(financial_facts), "employeeDrafts": sum(item["rows"] for item in employees), "packetCount": len(packets), "issueCounts": {code: sum(item["code"] == code for item in issues) for code in sorted({item["code"] for item in issues})}, "noWritesToCRM": True, "applyPrepared": False, "liveExternalIdCheck": "required before any apply"}
    for name, value in [("inventory.json", inventory), ("issues.json", issues), ("duplicate-candidates.json", duplicates), ("employee-drafts.json", {"versions": employees, "comparisons": comparisons}), ("financial-facts.json", financial_facts), ("reconciliation.json", reconciliation), ("summary.json", summary)]:
        write_private(directory, name, value)
    return directory, summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, help="Explicit CSV/XLSX column map and WF-27 context JSON")
    parser.add_argument("--employee-workbook", action="append", default=[], help="Employee XLSX to compare and draft for WF-29; never apply")
    args = parser.parse_args()
    if not args.manifest and not args.employee_workbook:
        parser.error("Provide --manifest or --employee-workbook")
    manifest = json.loads(args.manifest.read_text(encoding="utf-8")) if args.manifest else None
    directory, summary = preflight(manifest, args.employee_workbook)
    print(canonical({"privateOutput": str(directory), "summary": summary}))


if __name__ == "__main__":
    main()
