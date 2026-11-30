#!/usr/bin/env python3
"""Stage the supplied YCLIENTS BIFF/XLS reports without creating CRM facts.

The private JSONL output preserves every source visit/finance row and its file/row
provenance. A synthetic key is stable only for an *identical file*, not an alleged
YCLIENTS record ID. No client, employee, payment or warehouse link is inferred.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import tempfile
from collections import Counter
from datetime import datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Iterable


VISIT_HEADER = {0: "Сотрудник", 2: "Клиент", 5: "Время визита", 13: "Услуги"}
FINANCE_HEADER = {0: "Дата", 1: "№ документа", 7: "Сумма, ₽"}
CLIENT_HEADER = {0: "Имя", 1: "Отчество", 2: "Фамилия", 3: "Телефон"}
VISIT_FIELDS = ("employee_name", "specialization", "client_name", "phone", "email",
                "starts_at_local", "created_by", "created_at_local", "status", "source",
                "information_status", "information_name", "information_date",
                "service_category", "service_name", "base_price_rub", "final_price_rub",
                "paid_fully_label", "comment", "client_category")
FINANCE_FIELDS = ("occurred_at_local", "document_number", "counterparty", "purpose",
                  "cashbox", "comment", "author", "amount_rub", "cash_balance_rub",
                  "service_or_product")
CLIENT_FIELDS = ("first_name", "middle_name", "last_name", "phone", "email",
                 "categories", "birth_date", "spent_total_rub", "paid_total_rub",
                 "gender", "card", "discount", "last_visit_local", "first_visit_local",
                 "tips_total_rub", "visit_count", "comment", "additional_phone",
                 "marketing_consent_label", "data_processing_consent_label")


def canonical(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, (int, float, bool)):
        return value
    return str(value)


def digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode("utf-8")).hexdigest()


def nonempty(value: Any) -> bool:
    return value is not None and str(value).strip() != ""


def source_key(kind: str, file_sha256: str, start_excel_row: int, branch: str | None) -> str:
    return digest(["yclients-xls-v1", kind, branch, file_sha256, start_excel_row])


def money_minor(value: Any) -> int:
    normalized = canonical(value)
    raw = str("" if normalized is None else normalized).strip().lstrip("'").replace("−", "-")
    raw = re.sub(r"[\s\u00a0\u202f₽]", "", raw).replace(",", ".")
    try:
        number = Decimal(raw)
    except InvalidOperation as exc:
        raise ValueError("AMOUNT_INVALID") from exc
    minor = number * 100
    if not number.is_finite() or minor != minor.to_integral_value():
        raise ValueError("AMOUNT_PRECISION_INVALID")
    return int(minor)


def local_timestamp(value: Any) -> str:
    if not isinstance(value, str):
        raise ValueError("LOCAL_TIMESTAMP_NOT_TEXT")
    try:
        return datetime.strptime(value.strip(), "%Y-%m-%d %H:%M:%S").isoformat()
    except ValueError as exc:
        raise ValueError("LOCAL_TIMESTAMP_INVALID") from exc


def _fields(row: list[Any], names: tuple[str, ...]) -> dict[str, Any]:
    if len(row) != len(names):
        raise ValueError("COLUMN_COUNT_CHANGED")
    return dict(zip(names, map(canonical, row)))


def parse_visits(rows: Iterable[list[Any]], file_sha256: str, branch: str) -> list[dict[str, Any]]:
    if not branch or not branch.isdigit():
        raise ValueError("VISIT_SOURCE_BRANCH_REQUIRED")
    visits: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    for excel_row, row in enumerate(rows, start=3):
        fields = _fields(row, VISIT_FIELDS)
        if nonempty(row[5]):
            local_timestamp(str(row[5]))
            # Anonymous visits occur in the actual report; preserve them for
            # review instead of inventing a client or dropping the visit.
            if not nonempty(row[0]):
                raise ValueError(f"VISIT_ROW_{excel_row}_EMPLOYEE_MISSING")
            current = {
                "sourceKind": "yclients_visit_report", "sourceIdKind": "synthetic_file_row",
                "sourceKey": source_key("visit", file_sha256, excel_row, branch),
                "sourceFileSha256": file_sha256, "sourceBranchYclientsId": branch,
                "excelRowStart": excel_row, "excelRowEnd": excel_row,
                "visit": {key: fields[key] for key in VISIT_FIELDS if key not in
                          {"service_category", "service_name", "base_price_rub", "final_price_rub"}},
                "services": [],
            }
            visits.append(current)
        else:
            if current is None or any(nonempty(row[i]) for i in range(13)) or any(
                nonempty(row[i]) for i in range(17, len(row))
            ):
                raise ValueError(f"VISIT_ROW_{excel_row}_UNEXPECTED_CONTINUATION")
            current["excelRowEnd"] = excel_row
        if current is None:
            raise ValueError(f"VISIT_ROW_{excel_row}_NO_HEADER")
        if any(nonempty(row[i]) for i in (13, 14, 15, 16)):
            if not nonempty(row[14]):
                raise ValueError(f"VISIT_ROW_{excel_row}_SERVICE_NAME_MISSING")
            current["services"].append({
                "excelRow": excel_row,
                **{key: fields[key] for key in
                   ("service_category", "service_name", "base_price_rub", "final_price_rub")},
            })
    occurrences: Counter[str] = Counter()
    for visit in visits:
        content = [visit["visit"], [{key: value for key, value in service.items()
                                       if key != "excelRow"} for service in visit["services"]]]
        visit["contentHash"] = digest(content)
        occurrences[visit["contentHash"]] += 1
        visit["contentOccurrence"] = occurrences[visit["contentHash"]]
        # Candidate identity across another export of this same branch. It is
        # not sufficient to auto-insert or auto-merge changed source rows.
        visit["logicalCandidateKey"] = digest(["yclients-visit-candidate-v1", branch,
                                                visit["contentHash"],
                                                visit["contentOccurrence"]])
    return visits


def parse_finance(rows: Iterable[list[Any]], file_sha256: str) -> tuple[list[dict[str, Any]], int]:
    operations: list[dict[str, Any]] = []
    reported_total: int | None = None
    for excel_row, row in enumerate(rows, start=2):
        fields = _fields(row, FINANCE_FIELDS)
        if not nonempty(row[0]):
            if reported_total is not None or any(nonempty(row[i]) for i in range(10) if i != 7):
                raise ValueError(f"FINANCE_ROW_{excel_row}_UNEXPECTED_TOTAL")
            reported_total = money_minor(row[7])
            continue
        local_timestamp(str(row[0]))
        # The document number is absent on some legitimate source rows. It is
        # retained as null and never treated as a unique operation identifier.
        amount = money_minor(row[7])
        operation = {
            "sourceKind": "yclients_finance_report", "sourceIdKind": "synthetic_file_row",
            "sourceKey": source_key("finance", file_sha256, excel_row, None),
            "sourceFileSha256": file_sha256, "sourceBranchYclientsId": None,
            "excelRow": excel_row, "amountMinor": amount, "fields": fields,
        }
        operation["contentHash"] = digest(fields)
        operation["overlapCandidateHash"] = digest({
            key: value for key, value in fields.items() if key != "cash_balance_rub"
        })
        operations.append(operation)
    if reported_total is None:
        raise ValueError("FINANCE_TOTAL_MISSING")
    if sum(row["amountMinor"] for row in operations) != reported_total:
        raise ValueError("FINANCE_TOTAL_MISMATCH")
    return operations, reported_total


def parse_clients(rows: Iterable[list[Any]], file_sha256: str, branch: str) -> list[dict[str, Any]]:
    if not branch or not branch.isdigit():
        raise ValueError("CLIENT_SOURCE_BRANCH_REQUIRED")
    clients = []
    for excel_row, row in enumerate(rows, start=2):
        fields = _fields(row, CLIENT_FIELDS)
        if not any(nonempty(row[i]) for i in (0, 1, 2, 3, 4)):
            raise ValueError(f"CLIENT_ROW_{excel_row}_IDENTITY_MISSING")
        record = {
            "sourceKind": "yclients_client_report", "sourceIdKind": "synthetic_file_row",
            "sourceKey": source_key("client", file_sha256, excel_row, branch),
            "sourceFileSha256": file_sha256, "sourceBranchYclientsId": branch,
            "excelRow": excel_row, "fields": fields,
        }
        record["contentHash"] = digest(fields)
        clients.append(record)
    return clients


def _load_sheet(path: Path, kind: str) -> list[list[Any]]:
    try:
        import xlrd  # type: ignore[import-not-found]
    except ImportError as exc:
        raise ValueError("XLS_REQUIRES_XLRD_2_0_2") from exc
    book = xlrd.open_workbook(str(path), ignore_workbook_corruption=True)
    if book.nsheets != 1:
        raise ValueError("XLS_EXPECTED_ONE_SHEET")
    sheet = book.sheet_by_index(0)
    expected = {"visits": VISIT_HEADER, "clients": CLIENT_HEADER,
                "finance": FINANCE_HEADER}[kind]
    for col, label in expected.items():
        if str(sheet.cell_value(0, col)).strip() != label:
            raise ValueError(f"XLS_HEADER_CHANGED_{col}")
    expected_cols = {"visits": len(VISIT_FIELDS), "clients": len(CLIENT_FIELDS),
                     "finance": len(FINANCE_FIELDS)}[kind]
    if sheet.ncols != expected_cols:
        raise ValueError("XLS_COLUMN_COUNT_CHANGED")
    start = 2 if kind == "visits" else 1
    return [sheet.row_values(i) for i in range(start, sheet.nrows)]


def _write_private(path: Path, content: str) -> None:
    if path.is_symlink():
        raise ValueError("OUTPUT_SYMLINK_FORBIDDEN")
    fd, temporary = tempfile.mkstemp(prefix=".stage-", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(content)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def stage_files(visit_paths: list[Path], finance_paths: list[Path], branch: str,
                output_dir: Path | None = None, client_paths: list[Path] | None = None) -> dict[str, Any]:
    client_paths = client_paths or []
    if not visit_paths and not finance_paths and not client_paths:
        raise ValueError("INPUT_FILES_REQUIRED")
    seen: dict[str, str] = {}
    manifest: dict[str, Any] = {"format": "epilaniya.legacy-xls-stage.v1", "files": [],
                                "duplicatesByFileSha256": [], "visitSourceBranchYclientsId": branch}
    finance_candidates: list[Counter[str]] = []
    if output_dir:
        output_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        if output_dir.is_symlink() or output_dir.stat().st_mode & 0o077:
            raise ValueError("OUTPUT_DIRECTORY_NOT_PRIVATE")
    for kind, paths in (("visits", visit_paths), ("clients", client_paths),
                        ("finance", finance_paths)):
        for path in paths:
            if path.suffix.lower() != ".xls" or path.stat().st_size > 32 * 1024 * 1024:
                raise ValueError("INPUT_NOT_SUPPORTED_XLS")
            file_sha = hashlib.sha256(path.read_bytes()).hexdigest()
            if file_sha in seen:
                if seen[file_sha] != kind:
                    raise ValueError("SAME_FILE_USED_FOR_DIFFERENT_KINDS")
                manifest["duplicatesByFileSha256"].append({"sha256": file_sha, "kind": kind})
                continue
            seen[file_sha] = kind
            sheet_rows = _load_sheet(path, kind)
            if kind == "visits":
                records = parse_visits(sheet_rows, file_sha, branch)
                summary = {"visitCount": len(records),
                           "serviceLineCount": sum(len(r["services"]) for r in records),
                           "visitsWithoutServices": sum(not r["services"] for r in records),
                           "duplicateContentGroups": sum(n > 1 for n in Counter(
                               r["contentHash"] for r in records).values())}
            elif kind == "clients":
                records = parse_clients(sheet_rows, file_sha, branch)
                summary = {"clientRows": len(records), "duplicateContentGroups": sum(
                    n > 1 for n in Counter(r["contentHash"] for r in records).values())}
            else:
                records, total = parse_finance(sheet_rows, file_sha)
                finance_candidates.append(Counter(r["overlapCandidateHash"] for r in records))
                summary = {"operationCount": len(records), "amountTotalMinor": total,
                           "duplicateContentGroups": sum(n > 1 for n in Counter(
                               r["contentHash"] for r in records).values())}
            entry = {"kind": kind, "sha256": file_sha, "sizeBytes": path.stat().st_size,
                     "sourceName": path.name, "summary": summary,
                     "jsonlName": f"{kind}-{file_sha}.jsonl"}
            manifest["files"].append(entry)
            if output_dir:
                _write_private(output_dir / entry["jsonlName"], "".join(
                    json.dumps(record, ensure_ascii=False, sort_keys=True) + "\n" for record in records))
    if len(finance_candidates) == 2:
        manifest["financeCrossFileOverlapCandidates"] = sum(
            (finance_candidates[0] & finance_candidates[1]).values())
    if output_dir:
        _write_private(output_dir / "manifest.json", json.dumps(
            manifest, ensure_ascii=False, indent=2) + "\n")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--visit-xls", action="append", type=Path, default=[])
    parser.add_argument("--client-xls", action="append", type=Path, default=[])
    parser.add_argument("--finance-xls", action="append", type=Path, default=[])
    parser.add_argument("--visit-branch-yclients-id", help="Explicitly confirmed source branch ID")
    parser.add_argument("--output-dir", type=Path, help="Private JSONL staging directory; omitted = dry run")
    args = parser.parse_args()
    result = stage_files(args.visit_xls, args.finance_xls,
                         args.visit_branch_yclients_id or "", args.output_dir,
                         args.client_xls)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
