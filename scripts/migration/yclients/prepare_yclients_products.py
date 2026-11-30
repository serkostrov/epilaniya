#!/usr/bin/env python3
"""Prepare private, offline WF-27 retail-item packets from the supplied YCLIENTS XLS.

This command reads a pinned source export and a read-only CRM snapshot. It never
uploads attachments, invokes a workflow, or creates inventory/financial facts.
Each packet is a JSON array suitable for the ``records`` field of a later WF-27
preview; the source XLS and that exact packet must be attached at execution time.
"""
from __future__ import annotations

import argparse
from decimal import Decimal, InvalidOperation
import hashlib
import json
import os
from pathlib import Path
import re
import stat
from typing import Any


SOURCE_SYSTEM = "yclients"
SOURCE_TENANT = "710247"
NETWORK_ID = "515236727552475137"
SOURCE_SHA256 = "81d1228322826c1939d53c332e06a9d37cc57ab91923e3d027e54c3c008e2e19"
SOURCE_ROWS = 340
SOURCE_PINS = {
    "641454": ("79e33a4b00a12cb8d60715d850c5a43a913a47b84f54fa4c0e0da5ff8c1654a6", 376),
    "705004": ("5f1d748778bef760a763903e63840b40ae94de6d019cbcd814054d0cc222747e", 340),
    SOURCE_TENANT: (SOURCE_SHA256, SOURCE_ROWS),
    "1039752": ("191b510b170385f3185f124163670912980d6f5bbe0fdceb92dcbe7e9e591a07", 340),
}
SNAPSHOT_FORMAT = "epilaniya.amocrm-reconciliation-snapshot.v1"
PACKET_FORMAT = "epilaniya.yclients-products-wf27-packets.v1"
MAPPING_VERSION = "yclients-products-710247-20260926-v1"
MAX_PACKET_ROWS = 250
MAX_PACKET_BYTES = 900_000  # Native WF-27's packet attachment limit is 1 MiB.
MAX_SAFE_SOURCE_ID = 2**53 - 1
MAX_INT64_MINOR = 2**63 - 1

HEADERS = (
    "ID категории", "Категория", "ID", "Название", "Название в чеке",
    "Артикул", "Штрихкод", "Цена продажи, ₽", "Себестоимость, ₽",
    "Единицы измерения для продажи", "Единицы измерения для списания",
    "Сколько единиц списания в единице продажи", "Масса Нетто, гр.",
    "Масса Брутто, гр.", "Критический остаток", "Желаемый остаток",
    "Комментарий",
)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def json_bytes(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"), allow_nan=False).encode("utf-8")


def source_pin(source_tenant: str) -> tuple[str, int]:
    if type(source_tenant) is not str or source_tenant not in SOURCE_PINS:
        raise ValueError("SOURCE_TENANT_INVALID")
    return SOURCE_PINS[source_tenant]


def load_xls(path: Path, expected_sha256: str = SOURCE_SHA256,
             expected_rows: int = SOURCE_ROWS) -> tuple[list[dict[str, Any]], str]:
    """Pin the exact input bytes before parsing; retain each parsed cell type."""
    if not re.fullmatch(r"[a-f0-9]{64}", expected_sha256):
        raise ValueError("EXPECTED_SOURCE_SHA256_INVALID")
    source = path.read_bytes()
    actual_sha256 = sha256(source)
    if actual_sha256 != expected_sha256:
        raise ValueError("SOURCE_SHA256_MISMATCH")
    try:
        import xlrd  # type: ignore[import-not-found]
    except ImportError as exc:
        raise ValueError("XLS_REQUIRES_XLRD_2_0_2") from exc
    book = xlrd.open_workbook(file_contents=source, ignore_workbook_corruption=True)
    if book.nsheets != 1:
        raise ValueError("XLS_EXPECTED_ONE_SHEET")
    sheet = book.sheet_by_index(0)
    if sheet.ncols != len(HEADERS):
        raise ValueError("XLS_COLUMN_COUNT_CHANGED")
    if tuple(sheet.row_values(0)) != HEADERS or any(
            cell.ctype != xlrd.XL_CELL_TEXT for cell in sheet.row(0)):
        raise ValueError("XLS_HEADERS_CHANGED")
    if sheet.nrows - 1 != expected_rows:
        raise ValueError("XLS_ROW_COUNT_CHANGED")
    return ([{"excelRow": i + 1, "values": sheet.row_values(i),
              "cellTypes": [cell.ctype for cell in sheet.row(i)]}
             for i in range(1, sheet.nrows)], actual_sha256)


def _source_id(value: Any, cell_type: int, excel_row: int) -> str:
    if cell_type != 2 or type(value) not in (int, float):
        raise ValueError(f"PRODUCT_ID_TYPE_INVALID_ROW_{excel_row}")
    try:
        number = Decimal(str(value))
    except InvalidOperation as exc:
        raise ValueError(f"PRODUCT_ID_INVALID_ROW_{excel_row}") from exc
    if (not number.is_finite() or number != number.to_integral_value() or
            number <= 0 or number > MAX_SAFE_SOURCE_ID):
        raise ValueError(f"PRODUCT_ID_INVALID_ROW_{excel_row}")
    return str(int(number))


def _price_minor(value: Any, cell_type: int, excel_row: int) -> int:
    if cell_type != 2 or type(value) not in (int, float):
        raise ValueError(f"PRODUCT_PRICE_TYPE_INVALID_ROW_{excel_row}")
    try:
        amount = Decimal(str(value))
    except InvalidOperation as exc:
        raise ValueError(f"PRODUCT_PRICE_INVALID_ROW_{excel_row}") from exc
    minor = amount * 100
    if (not amount.is_finite() or amount < 0 or
            minor != minor.to_integral_value() or minor > MAX_INT64_MINOR):
        raise ValueError(f"PRODUCT_PRICE_PRECISION_INVALID_ROW_{excel_row}")
    return int(minor)


def snapshot_branch(path: Path, source_tenant: str = SOURCE_TENANT) -> tuple[str, str]:
    """Resolve, never invent, the active CRM ID of a pinned YCLIENTS branch."""
    source_pin(source_tenant)
    raw = path.read_bytes()
    snapshot = json.loads(raw)
    if (not isinstance(snapshot, dict) or snapshot.get("format") != SNAPSHOT_FORMAT or
            snapshot.get("networkId") != NETWORK_ID or
            not isinstance(snapshot.get("branches"), list)):
        raise ValueError("CRM_SNAPSHOT_CONTEXT_INVALID")
    branches = snapshot["branches"]
    matches = [row for row in branches if isinstance(row, dict) and
               row.get("code") == f"YC-{source_tenant}"]
    if len(matches) != 1 or matches[0].get("active") is not True:
        raise ValueError("CRM_BRANCH_MAPPING_INVALID")
    branch_id = matches[0].get("id")
    if (not isinstance(branch_id, str) or not re.fullmatch(r"[1-9][0-9]*", branch_id) or
            sum(isinstance(row, dict) and row.get("id") == branch_id
                for row in branches) != 1):
        raise ValueError("CRM_BRANCH_ID_INVALID")
    return branch_id, sha256(raw)


def transform_rows(source_rows: list[dict[str, Any]], source_sha256: str,
                   branch_id: str, source_tenant: str = SOURCE_TENANT
                   ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int]:
    """Transform only retail catalog fields; preserve all 17 source fields apart."""
    source_pin(source_tenant)
    records: list[dict[str, Any]] = []
    provenance: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    seen_codes: set[str] = set()
    total_minor = 0
    for source_row in source_rows:
        excel_row = source_row["excelRow"]
        values, cell_types = source_row["values"], source_row["cellTypes"]
        if len(values) != len(HEADERS) or len(cell_types) != len(HEADERS):
            raise ValueError(f"PRODUCT_COLUMN_COUNT_CHANGED_ROW_{excel_row}")
        product_id = _source_id(values[2], cell_types[2], excel_row)
        if product_id in seen_ids:
            raise ValueError(f"PRODUCT_ID_DUPLICATE_ROW_{excel_row}")
        seen_ids.add(product_id)
        name = values[3]
        if cell_types[3] != 1 or not isinstance(name, str) or not name.strip():
            raise ValueError(f"PRODUCT_NAME_INVALID_ROW_{excel_row}")
        price_minor = _price_minor(values[7], cell_types[7], excel_row)
        code = f"YC-{source_tenant}-PRODUCT-{product_id}"
        if code in seen_codes:
            raise ValueError(f"PRODUCT_CODE_DUPLICATE_ROW_{excel_row}")
        seen_codes.add(code)
        records.append({"module": "retail_items", "externalId": product_id,
                        "data": {"code": code, "name": name,
                                 "price_minor": str(price_minor),
                                 "branch_ids": [branch_id], "active": False}})
        provenance.append({"excelRow": excel_row, "sourceFileSha256": source_sha256,
                           "sourceProductId": product_id,
                           "sourceRowSha256": sha256(json_bytes({"values": values,
                                                                 "cellTypes": cell_types})),
                           "fields": dict(zip(HEADERS, values)),
                           "cellTypes": cell_types})
        total_minor += price_minor
    if not records:
        raise ValueError("PRODUCT_ROWS_EMPTY")
    return records, provenance, total_minor


def packet_batches(records: list[dict[str, Any]]) -> list[bytes]:
    batches: list[bytes] = []
    current: list[dict[str, Any]] = []
    for record in records:
        trial = current + [record]
        payload = json_bytes(trial)
        if current and (len(trial) > MAX_PACKET_ROWS or len(payload) > MAX_PACKET_BYTES):
            batches.append(json_bytes(current))
            current = [record]
            payload = json_bytes(current)
        else:
            current = trial
        if len(payload) > MAX_PACKET_BYTES:
            raise ValueError("PRODUCT_EXCEEDS_PACKET_LIMIT")
    if current:
        batches.append(json_bytes(current))
    for payload in batches:
        rows = json.loads(payload)
        codes = [row["data"]["code"] for row in rows]
        if len(codes) != len(set(codes)):
            raise ValueError("PRODUCT_PACKET_CODE_COLLISION")
    return batches


def _write_private(path: Path, data: bytes) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(path, flags, 0o600)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
    finally:
        # fdopen owns and closes the descriptor on the successful path.
        try:
            os.close(fd)
        except OSError:
            pass


def prepare(source_path: Path, snapshot_path: Path, output_dir: Path, *,
            expected_source_sha256: str | None = None,
            expected_source_rows: int | None = None,
            source_tenant: str = SOURCE_TENANT) -> dict[str, Any]:
    pinned_sha, pinned_rows = source_pin(source_tenant)
    # Keep the legacy 710247 programmatic override for synthetic/offline callers;
    # newly supplied branch exports may only use their reviewed source pins.
    if source_tenant != SOURCE_TENANT and (
            expected_source_sha256 not in (None, pinned_sha) or
            expected_source_rows not in (None, pinned_rows)):
        raise ValueError("SOURCE_PIN_OVERRIDE_FORBIDDEN")
    rows, source_sha = load_xls(
        source_path,
        pinned_sha if expected_source_sha256 is None else expected_source_sha256,
        pinned_rows if expected_source_rows is None else expected_source_rows)
    branch_id, snapshot_sha = snapshot_branch(snapshot_path, source_tenant)
    records, provenance, source_total = transform_rows(
        rows, source_sha, branch_id, source_tenant)
    packets = packet_batches(records)
    decoded = [item for batch in packets for item in json.loads(batch)]
    if (decoded != records or len(records) != len(provenance) or
            sum(int(item["data"]["price_minor"]) for item in decoded) != source_total):
        raise ValueError("PRODUCT_PACKET_RECONCILIATION_FAILED")
    row_manifest = b"".join(json_bytes(row) + b"\n" for row in provenance)
    packet_manifest = []
    for index, payload in enumerate(packets, 1):
        packet_rows = json.loads(payload)
        packet_manifest.append({"name": f"products-{index:03}.json",
                                "sha256": sha256(payload + b"\n"),
                                "bytes": len(payload) + 1,
                                "rows": len(packet_rows),
                                "priceTotalMinor": str(sum(int(row["data"]["price_minor"])
                                                           for row in packet_rows))})
    manifest = {"format": PACKET_FORMAT, "mode": "offline_review_only",
                "sourceSystem": SOURCE_SYSTEM, "sourceTenant": source_tenant,
                "sourceFileSha256": source_sha, "snapshotSha256": snapshot_sha,
                "networkId": NETWORK_ID, "targetBranchId": branch_id,
                "mappingVersion": f"yclients-products-{source_tenant}-20260926-v1",
                "sourceRowCount": len(rows),
                "priceTotalMinor": str(source_total),
                "rowManifest": {"name": "row-manifest.jsonl", "sha256": sha256(row_manifest),
                                "rows": len(provenance), "sourceHeaders": list(HEADERS)},
                "packets": packet_manifest}
    summary = {"sourceRows": len(rows), "packetCount": len(packets),
               "priceTotalMinor": str(source_total), "sourceFileSha256": source_sha,
               "networkId": NETWORK_ID, "targetBranchId": branch_id,
               "mode": "offline_review_only"}
    # Creation is deliberately one-shot: an existing directory may contain a
    # different source/snapshot context and must not be silently overwritten.
    output_dir.mkdir(mode=0o700)
    if stat.S_IMODE(output_dir.stat().st_mode) != 0o700:
        raise ValueError("OUTPUT_DIRECTORY_NOT_PRIVATE")
    for entry, payload in zip(packet_manifest, packets):
        _write_private(output_dir / entry["name"], payload + b"\n")
    _write_private(output_dir / "row-manifest.jsonl", row_manifest)
    _write_private(output_dir / "manifest.json", json_bytes(manifest) + b"\n")
    _write_private(output_dir / "summary.json", json_bytes(summary) + b"\n")
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-xls", required=True, type=Path)
    parser.add_argument("--snapshot", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path,
                        help="new private directory; existing paths are refused")
    parser.add_argument("--source-tenant", choices=tuple(SOURCE_PINS),
                        default=SOURCE_TENANT,
                        help="pinned YCLIENTS branch ID; defaults to 710247")
    args = parser.parse_args()
    print(json.dumps(prepare(args.source_xls, args.snapshot, args.output_dir,
                             source_tenant=args.source_tenant),
                     ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
