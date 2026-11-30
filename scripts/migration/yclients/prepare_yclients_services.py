#!/usr/bin/env python3
"""Prepare a fail-closed CRM catalog draft from four YCLIENTS service CSV exports.

CSV is produced by LibreOffice from the original branch-specific XLS export.
This command never writes to CRM and never asserts online booking availability.
"""

import argparse
import csv
import hashlib
import json
from collections import defaultdict
from pathlib import Path


BRANCH_IDS = ("641454", "705004", "710247", "1039752")
REQUIRED = {"Категория", "ID", "Название", "Название для онлайн-записи", "Цена от", "Цена до", "ID мастеров", "Длительность"}


def amount(value):
    value = value.strip().replace(" ", "").replace(",", ".")
    if not value:
        return None
    from decimal import Decimal, InvalidOperation
    try:
        minor = Decimal(value) * 100
    except InvalidOperation as exc:
        raise ValueError(f"invalid price: {value!r}") from exc
    if minor != minor.to_integral_value() or minor < 0:
        raise ValueError(f"invalid price: {value!r}")
    return int(minor)


def duration(value):
    seconds = int(value.strip() or "0")
    if seconds < 0 or seconds % 60:
        raise ValueError(f"invalid duration seconds: {value!r}")
    return seconds // 60


def read_branch(branch_id, file_path):
    data = Path(file_path).read_bytes()
    with Path(file_path).open("r", encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream)
        if not reader.fieldnames or not REQUIRED.issubset(reader.fieldnames):
            raise ValueError(f"{branch_id}: required YCLIENTS columns missing")
        rows = []
        for line, row in enumerate(reader, 2):
            if not row["ID"].isdigit() or not row["Название"].strip():
                raise ValueError(f"{branch_id}: invalid service on line {line}")
            staff = tuple(sorted(set(v for v in row["ID мастеров"].split("##") if v.isdigit())))
            rows.append({
                "id": row["ID"],
                "name": row["Название"].strip(),
                "onlineName": row["Название для онлайн-записи"].strip(),
                "category": row["Категория"].strip(),
                "priceFromMinor": amount(row["Цена от"]),
                "priceToMinor": amount(row["Цена до"]),
                "durationMinutes": duration(row["Длительность"]),
                "staffIds": staff,
            })
    if not rows:
        raise ValueError(f"{branch_id}: empty export")
    return rows, hashlib.sha256(data).hexdigest()


def build_catalog(sources):
    if set(sources) != set(BRANCH_IDS):
        raise ValueError("exactly four expected branch IDs are required")
    all_rows = defaultdict(list)
    provenance = {}
    for branch_id in BRANCH_IDS:
        rows, sha = read_branch(branch_id, sources[branch_id])
        provenance[branch_id] = {"file": str(Path(sources[branch_id]).resolve()), "sha256": sha, "rows": len(rows)}
        for row in rows:
            all_rows[(branch_id, row["id"])].append(row)

    offers = []
    services = defaultdict(list)
    review = defaultdict(int)
    for (branch_id, service_id), rows in sorted(all_rows.items()):
        names = sorted(set(r["name"] for r in rows))
        online_names = sorted(set(r["onlineName"] for r in rows if r["onlineName"]))
        categories = sorted(set(r["category"] for r in rows))
        prices = sorted(set((r["priceFromMinor"], r["priceToMinor"]) for r in rows))
        durations = sorted(set(r["durationMinutes"] for r in rows))
        staff_ids = sorted(set(s for row in rows for s in row["staffIds"]))
        flags = []
        if len(names) > 1 or len(categories) > 1:
            flags.append("inconsistent_labels")
        if len(prices) > 1 or any(lo != hi for lo, hi in prices) or any(lo is None or hi is None for lo, hi in prices):
            flags.append("price_review")
        if len(durations) > 1 or 0 in durations:
            flags.append("duration_review")
        if not staff_ids:
            flags.append("staff_mapping_required")
        for flag in flags:
            review[flag] += 1
        offer = {
            "sourceBranchId": branch_id,
            "sourceServiceId": service_id,
            "priceCandidatesMinor": [{"from": lo, "to": hi} for lo, hi in prices],
            "durationCandidatesMinutes": durations,
            "sourceStaffIds": staff_ids,
            "review": flags,
            "active": False,
            "onlineAvailable": False,
        }
        offers.append(offer)
        services[service_id].append({"branchId": branch_id, "names": names, "onlineNames": online_names, "categories": categories})
    service_drafts = []
    for service_id, variants in sorted(services.items()):
        labels = sorted(set(v for row in variants for v in row["names"]))
        service_drafts.append({
            "sourceServiceId": service_id,
            "nameCandidates": labels,
            "categoryCandidates": sorted(set(v for row in variants for v in row["categories"])),
            "active": False,
            "review": ["cross_branch_label_review"] if len(labels) > 1 else [],
        })
    return {
        "format": "epilaniya.yclients.services.draft.v1",
        "readOnlyDraft": True,
        "provenance": provenance,
        "summary": {"sourceRows": sum(v["rows"] for v in provenance.values()), "uniqueServices": len(service_drafts), "branchOffers": len(offers), "reviewCounts": dict(sorted(review.items()))},
        "services": service_drafts,
        "offers": offers,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for branch_id in BRANCH_IDS:
        parser.add_argument(f"--branch-{branch_id}", required=True, metavar="CSV")
    parser.add_argument("--output", type=Path, help="write deterministic JSON draft; default: summary only")
    args = parser.parse_args()
    sources = {bid: getattr(args, f"branch_{bid}") for bid in BRANCH_IDS}
    draft = build_catalog(sources)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(draft, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(draft["summary"], ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
