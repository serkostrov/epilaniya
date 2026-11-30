#!/usr/bin/env python3
"""Reparse a pinned YCLIENTS product XLS for a WF-36 metadata command.

Input: JSON on stdin. Output: allowlisted metadata and immutable catalog
identity only. Cost and stock-bearing source cells never leave this process.
The domain verifies the Compose attachment, owner, private path and file hash.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.prepare_yclients_product_metadata import project_row
from scripts.migration.yclients.prepare_yclients_products import _price_minor, load_xls, source_pin


ID = re.compile(r"^[1-9][0-9]{0,18}$")
HASH = re.compile(r"^[a-f0-9]{64}$")


def verify(source_xls: Path, request: dict) -> dict:
    tenant = request.get("sourceTenant")
    file_sha = request.get("sourceFileSha256")
    updates = request.get("metadataUpdates")
    expected_sha, expected_rows = source_pin(tenant)
    if (file_sha != expected_sha or not isinstance(updates, list)
            or not 1 <= len(updates) <= 100):
        raise ValueError("RETAIL_METADATA_SOURCE_REQUEST_INVALID")
    source_rows, actual_sha = load_xls(source_xls, expected_sha, expected_rows)
    if actual_sha != file_sha:
        raise ValueError("RETAIL_METADATA_SOURCE_FILE_MISMATCH")
    verified = []
    seen_ids: set[str] = set()
    seen_ordinals: set[int] = set()
    for update in updates:
        if not isinstance(update, dict):
            raise ValueError("RETAIL_METADATA_SOURCE_REQUEST_INVALID")
        product_id = update.get("sourceProductId")
        ordinal = update.get("sourceExcelRow")
        metadata_sha = update.get("metadataSha256")
        if (not isinstance(product_id, str) or not ID.fullmatch(product_id)
                or type(ordinal) is not int or not 2 <= ordinal <= expected_rows + 1
                or not isinstance(metadata_sha, str) or not HASH.fullmatch(metadata_sha)
                or product_id in seen_ids or ordinal in seen_ordinals):
            raise ValueError("RETAIL_METADATA_SOURCE_REQUEST_INVALID")
        seen_ids.add(product_id)
        seen_ordinals.add(ordinal)
        source_row = source_rows[ordinal - 2]
        projected = project_row(tenant, actual_sha, source_row)
        if (projected["sourceProductId"] != product_id
                or projected["metadataSha256"] != metadata_sha
                or projected["sourceExcelRow"] != ordinal):
            raise ValueError("RETAIL_METADATA_SOURCE_ROW_MISMATCH")
        source_name = source_row["values"][3]
        if (source_row["cellTypes"][3] != 1 or not isinstance(source_name, str)
                or not source_name.strip()):
            raise ValueError("RETAIL_METADATA_SOURCE_NAME_INVALID")
        verified.append({
            "sourceProductId": product_id,
            "sourceExcelRow": ordinal,
            "metadataSha256": metadata_sha,
            "metadata": projected["metadata"],
            "code": f"YC-{tenant}-PRODUCT-{product_id}",
            "name": source_name,
            "priceMinor": str(_price_minor(source_row["values"][7],
                                             source_row["cellTypes"][7], ordinal)),
        })
    return {"sourceTenant": tenant, "sourceFileSha256": actual_sha,
            "verified": verified}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-xls", required=True, type=Path)
    args = parser.parse_args()
    try:
        result = verify(args.source_xls, json.load(sys.stdin))
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        code = str(error)
        if not re.fullmatch(r"[A-Z0-9_]+", code):
            code = "RETAIL_METADATA_SOURCE_INVALID"
        print(json.dumps({"ok": False, "code": code}))
        return 1
    print(json.dumps({"ok": True, **result}, ensure_ascii=False,
                     sort_keys=True, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
