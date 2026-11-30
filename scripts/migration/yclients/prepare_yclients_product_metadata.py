#!/usr/bin/env python3
"""Prepare reviewed, inert YCLIENTS retail metadata; never an action payload.

All four XLS inputs are checked against the existing byte/row/header pins. The
private output deliberately contains no cost, price, stock, comment or active
value. A later native command must reprove source rows and live target revisions
before applying anything to retail_items.
"""
from __future__ import annotations

import argparse
from decimal import Decimal, InvalidOperation
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
from typing import Any

if __package__:
    from . import prepare_yclients_products as products
else:
    import sys
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
    from scripts.migration.yclients import prepare_yclients_products as products


FORMAT = "epilaniya.yclients-retail-metadata-review.v1"
TENANTS = ("641454", "705004", "710247", "1039752")
METADATA_FIELDS = (
    "source_category_tenant", "source_category_id", "source_category_name",
    "receipt_name", "sku", "barcode", "sale_unit", "writeoff_unit",
    "writeoff_per_sale_unit", "net_mass_g",
)


def _integer(value: Any, cell_type: int, *, positive: bool, field: str) -> str:
    if cell_type != 2 or type(value) not in (int, float):
        raise ValueError(f"{field}_TYPE_INVALID")
    try:
        number = Decimal(str(value))
    except InvalidOperation as exc:
        raise ValueError(f"{field}_INVALID") from exc
    if (not number.is_finite() or number != number.to_integral_value() or
            number < (1 if positive else 0) or
            number > products.MAX_SAFE_SOURCE_ID):
        raise ValueError(f"{field}_INVALID")
    return str(int(number))


def _text(value: Any, cell_type: int, *, required: bool, field: str) -> str | None:
    if value == "" and not required:
        return None
    if cell_type != 1 or not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field}_INVALID")
    return value  # Preserve exact XLS text, including intentional whitespace.


def project_row(source_tenant: str, source_sha256: str,
                source_row: dict[str, Any]) -> dict[str, Any]:
    """Project only allowlisted cells; source file SHA and row pin provenance."""
    expected_sha256, _ = products.source_pin(source_tenant)
    if source_sha256 != expected_sha256:
        raise ValueError("SOURCE_SHA256_MISMATCH")
    values, types = source_row["values"], source_row["cellTypes"]
    if len(values) != len(products.HEADERS) or len(types) != len(products.HEADERS):
        raise ValueError("PRODUCT_COLUMN_COUNT_CHANGED")
    excel_row = source_row["excelRow"]
    if type(excel_row) is not int or excel_row < 2:
        raise ValueError("PRODUCT_ROW_INVALID")
    metadata = {
        "source_category_tenant": source_tenant,
        "source_category_id": _integer(values[0], types[0], positive=True,
                                       field="CATEGORY_ID"),
        "source_category_name": _text(values[1], types[1], required=True,
                                      field="CATEGORY_NAME"),
        "sale_unit": _text(values[9], types[9], required=True, field="SALE_UNIT"),
        "writeoff_unit": _text(values[10], types[10], required=True,
                               field="WRITEOFF_UNIT"),
        "writeoff_per_sale_unit": _integer(values[11], types[11], positive=True,
                                           field="WRITEOFF_RATIO"),
        "net_mass_g": _integer(values[12], types[12], positive=False,
                               field="NET_MASS"),
    }
    for key, index in (("receipt_name", 4), ("sku", 5)):
        value = _text(values[index], types[index], required=False,
                      field=key.upper())
        if value is not None:
            metadata[key] = value
    if values[6] != "":
        # The XLS cell is numeric (format @), so original leading zeros cannot
        # be recovered. This is source numeric text, not a normalized GTIN.
        metadata["barcode"] = _integer(values[6], types[6], positive=True,
                                        field="BARCODE")
    return {
        "sourceTenant": source_tenant,
        "sourceFileSha256": source_sha256,
        "sourceExcelRow": excel_row,
        "sourceProductId": products._source_id(values[2], types[2], excel_row),
        "metadataSha256": products.sha256(products.json_bytes(metadata)),
        "metadata": metadata,
    }


def project_tenant(source_tenant: str, source_path: Path) -> tuple[list[dict], dict]:
    expected_sha256, expected_rows = products.source_pin(source_tenant)
    rows, actual_sha256 = products.load_xls(source_path, expected_sha256,
                                            expected_rows)
    if actual_sha256 != expected_sha256 or [row["excelRow"] for row in rows] != list(
            range(2, expected_rows + 2)):
        raise ValueError("SOURCE_ROW_PROVENANCE_INVALID")
    projected = [project_row(source_tenant, actual_sha256, row) for row in rows]
    ids = [row["sourceProductId"] for row in projected]
    if len(ids) != len(set(ids)):
        raise ValueError("PRODUCT_ID_DUPLICATE")
    categories: dict[str, str] = {}
    for row in projected:
        metadata = row["metadata"]
        category_id = metadata["source_category_id"]
        name = metadata["source_category_name"]
        if category_id in categories and categories[category_id] != name:
            raise ValueError("SOURCE_CATEGORY_NAME_CONFLICT")
        categories[category_id] = name
    counts = {
        "rows": len(projected),
        "categories": len(categories),
        "receiptNames": sum("receipt_name" in row["metadata"] for row in projected),
        "skus": sum("sku" in row["metadata"] for row in projected),
        "barcodes": sum("barcode" in row["metadata"] for row in projected),
        "nonUnitCoefficients": sum(row["metadata"]["writeoff_per_sale_unit"] != "1"
                                   for row in projected),
        "positiveNetMasses": sum(row["metadata"]["net_mass_g"] != "0"
                                 for row in projected),
    }
    return projected, counts


def _write_private(path: Path, body: bytes) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                 getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(body)
            stream.flush()
            os.fsync(stream.fileno())
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def prepare(sources: dict[str, Path], output_dir: Path) -> dict[str, Any]:
    if set(sources) != set(TENANTS):
        raise ValueError("ALL_PINNED_PRODUCT_TENANTS_REQUIRED")
    if output_dir.exists() or output_dir.is_symlink():
        raise ValueError("OUTPUT_ALREADY_EXISTS")
    output_dir.parent.mkdir(parents=True, exist_ok=True)
    staged = Path(tempfile.mkdtemp(prefix=f".{output_dir.name}.",
                                   dir=output_dir.parent))
    try:
        os.chmod(staged, 0o700)
        entries = []
        for tenant in TENANTS:
            rows, counts = project_tenant(tenant, sources[tenant])
            body = b"".join(products.json_bytes(row) + b"\n" for row in rows)
            name = f"{tenant}.jsonl"
            _write_private(staged / name, body)
            entries.append({"sourceTenant": tenant, "sourceFileSha256":
                            products.source_pin(tenant)[0], "file": name,
                            "sha256": hashlib.sha256(body).hexdigest(),
                            "counts": counts})
        manifest = {"format": FORMAT, "liveApplyAuthorized": False,
                    "actionPayload": False, "metadataFields": list(METADATA_FIELDS),
                    "tenants": entries, "totalRows": sum(entry["counts"]["rows"]
                                                       for entry in entries)}
        manifest_body = products.json_bytes(manifest) + b"\n"
        _write_private(staged / "manifest.json", manifest_body)
        directory = os.open(staged, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        os.rename(staged, output_dir)
        parent = os.open(output_dir.parent, os.O_RDONLY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
        return {"rows": manifest["totalRows"],
                "manifestSha256": hashlib.sha256(manifest_body).hexdigest(),
                "counts": {entry["sourceTenant"]: entry["counts"]
                           for entry in entries}}
    except Exception:
        if staged.exists():
            shutil.rmtree(staged)
        raise


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", action="append", required=True,
                        help="Repeat tenant=/private/pinned/source.xls for all four tenants")
    parser.add_argument("--output-dir", required=True, type=Path)
    args = parser.parse_args()
    sources: dict[str, Path] = {}
    for item in args.source:
        tenant, separator, path = item.partition("=")
        if not separator or not path or tenant in sources:
            raise ValueError("PRODUCT_SOURCE_ARGUMENT_INVALID")
        sources[tenant] = Path(path)
    result = prepare(sources, args.output_dir)
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
