#!/usr/bin/env python3
"""Find exact visit-to-client source-row candidates in private staged JSONL.

This does not create CRM records. A candidate requires one client row matching
both normalized phone and the complete set of name tokens; phone alone is never
sufficient. Output retains only synthetic source keys, not contact information.
"""
from __future__ import annotations

import argparse
import json
import re
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.stage_legacy_xls import _write_private


def phone(value: Any) -> str | None:
    digits = re.sub(r"\D", "", str(value or ""))
    if len(digits) != 11 or digits[0] not in "78":
        return None
    return "7" + digits[1:]


def name_tokens(value: Any) -> tuple[str, ...]:
    tokens = re.findall(r"[а-яa-z]+", str(value or "").lower().replace("ё", "е"))
    return tuple(sorted(tokens))


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    with path.open(encoding="utf-8") as stream:
        return [json.loads(line) for line in stream if line.strip()]


def resolve(visits: list[dict[str, Any]], clients: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, int]]:
    by_phone: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for client in clients:
        if client.get("sourceKind") != "yclients_client_report":
            raise ValueError("CLIENT_STAGE_KIND_INVALID")
        number = phone(client["fields"].get("phone"))
        if number:
            by_phone[number].append(client)
    results: list[dict[str, Any]] = []
    counts: Counter[str] = Counter()
    seen = set()
    for visit in visits:
        if visit.get("sourceKind") != "yclients_visit_report":
            raise ValueError("VISIT_STAGE_KIND_INVALID")
        source_key = visit["sourceKey"]
        if source_key in seen:
            raise ValueError("DUPLICATE_VISIT_SOURCE_KEY")
        seen.add(source_key)
        number = phone(visit["visit"].get("phone"))
        tokens = name_tokens(visit["visit"].get("client_name"))
        candidates = by_phone.get(number, []) if number else []
        exact = [candidate for candidate in candidates if name_tokens(" ".join(
            str(candidate["fields"].get(key) or "") for key in
            ("first_name", "middle_name", "last_name"))) == tokens]
        if not number or not tokens:
            reason = "MISSING_PHONE_OR_NAME"
        elif len(exact) == 1:
            reason = "EXACT_PHONE_AND_NAME"
        elif len(exact) > 1:
            reason = "MULTIPLE_EXACT_CLIENT_ROWS"
        elif candidates:
            reason = "PHONE_NAME_CONFLICT"
        else:
            reason = "PHONE_NOT_IN_CLIENT_REPORT"
        row = {"visitSourceKey": source_key, "sourceBranchYclientsId":
               visit["sourceBranchYclientsId"], "status": "candidate" if len(exact) == 1 else "review",
               "reason": reason, "clientSourceKey": exact[0]["sourceKey"] if len(exact) == 1 else None}
        if len(exact) == 1 and exact[0]["sourceBranchYclientsId"] != visit["sourceBranchYclientsId"]:
            row.update(status="review", reason="SOURCE_BRANCH_MISMATCH", clientSourceKey=None)
        counts[row["reason"]] += 1
        results.append(row)
    return results, dict(counts)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--visits-jsonl", type=Path, required=True)
    parser.add_argument("--clients-jsonl", type=Path, required=True)
    parser.add_argument("--output", type=Path, help="Private candidate/review JSONL; omitted = counts only")
    args = parser.parse_args()
    rows, counts = resolve(read_jsonl(args.visits_jsonl), read_jsonl(args.clients_jsonl))
    if args.output:
        args.output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if args.output.parent.is_symlink() or args.output.parent.stat().st_mode & 0o077:
            raise ValueError("OUTPUT_DIRECTORY_NOT_PRIVATE")
        _write_private(args.output, "".join(json.dumps(row, ensure_ascii=False,
                                                sort_keys=True) + "\n" for row in rows))
    print(json.dumps({"visits": len(rows), "candidateMatches": sum(r["status"] == "candidate"
                      for r in rows), "reviewRequired": sum(r["status"] == "review" for r in rows),
                      "reasons": counts}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
