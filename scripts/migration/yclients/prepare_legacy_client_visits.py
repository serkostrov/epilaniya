#!/usr/bin/env python3
"""Prepare private WF-27 client and incremental visit packets from staged XLS.

Source-row hashes remain provenance IDs. Normalized phone is primary; email is
used only without a valid phone. A shared key needs a unique full-name match;
no contact key merges two source people. Three people
present only in the visit report get separately marked visit-only source keys.
No CRM mutations occur here.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
from typing import Any

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.build_legacy_visit_packets import import_rows, packets
from scripts.migration.yclients.resolve_legacy_visits import email, name_tokens, phone, read_jsonl, resolve
from scripts.migration.yclients.stage_legacy_xls import _write_private, digest


def full_name(fields: dict[str, Any]) -> str:
    return " ".join(str(fields.get(key) or "").strip() for key in
                    ("last_name", "first_name", "middle_name") if fields.get(key)).strip()


def save_packets(rows: list[dict[str, Any]], folder: Path, label: str,
                 source_hash: str, tenant: str, branch_id: str) -> dict[str, Any]:
    folder.mkdir(parents=True, mode=0o700, exist_ok=True)
    if folder.is_symlink() or folder.stat().st_mode & 0o077:
        raise ValueError("OUTPUT_DIRECTORY_NOT_PRIVATE")
    manifest = {"format": "epilaniya.legacy-wf27-packets.v1", "kind": label,
                "sourceSystem": "yclients", "sourceTenant": tenant,
                "targetBranchId": branch_id, "sourceFileSha256": source_hash,
                "rowCount": len(rows), "packets": []}
    for index, payload in enumerate(packets(rows), 1):
        name = f"{label}-{index:03}.json"
        body = payload + b"\n"
        _write_private(folder / name, body.decode())
        manifest["packets"].append({"name": name, "count": len(json.loads(payload)),
                                    "bytes": len(body), "sha256": hashlib.sha256(body).hexdigest()})
    _write_private(folder / "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    return manifest


def prepare(old_visits: list[dict[str, Any]], new_visits: list[dict[str, Any]],
            clients: list[dict[str, Any]], branch_id: str, tenant: str,
            output: Path) -> dict[str, Any]:
    if not clients or not new_visits or not old_visits:
        raise ValueError("SOURCE_ROWS_REQUIRED")
    if {v["sourceBranchYclientsId"] for v in old_visits + new_visits} != {tenant} or \
            {c["sourceBranchYclientsId"] for c in clients} != {tenant}:
        raise ValueError("SOURCE_BRANCH_MISMATCH")
    old_candidates = {row["logicalCandidateKey"] for row in old_visits}
    distinct = [row for row in new_visits if row["logicalCandidateKey"] not in old_candidates]
    future = [row for row in distinct if row["visit"]["starts_at_local"][:10] >= "2026-09-26"]
    changed_past = [row for row in distinct if row not in future]
    # A new source file has no durable record IDs. Never add changed historical
    # snapshots as another visit solely because their content hash differs.
    if len(future) + len(changed_past) != len(distinct):
        raise ValueError("SOURCE_PARTITION_MISMATCH")
    resolved, reasons = resolve(future, clients)
    phones = Counter(phone(row["fields"].get("phone")) for row in clients)
    emails = Counter(email(row["fields"].get("email")) for row in clients)
    seen_phone: set[str] = set()
    client_rows: list[dict[str, Any]] = []
    contact_plan: list[dict[str, Any]] = []
    for row in clients:
        source_key = row["sourceKey"]
        name = full_name(row["fields"])
        if not name:
            raise ValueError("CLIENT_NAME_MISSING")
        client_rows.append({"module": "clients", "externalId": source_key,
                            "data": {"full_name": name, "active": True}})
        p = phone(row["fields"].get("phone"))
        e = email(row["fields"].get("email"))
        contacts = []
        if p and phones[p] == 1:
            contacts.append({"kind": "phone", "value": "+" + p, "primary": True})
            seen_phone.add(p)
        if e and emails[e] == 1:
            contacts.append({"kind": "email", "value": e, "primary": not contacts})
        if contacts:
            contact_plan.append({"clientSourceKey": source_key, "contacts": contacts})
    unknown = [r for r in resolved if r["reason"] == "PHONE_NOT_IN_CLIENT_REPORT"]
    by_visit = {row["sourceKey"]: row for row in future}
    for candidate in unknown:
        visit = by_visit[candidate["visitSourceKey"]]
        number = phone(visit["visit"].get("phone"))
        address = email(visit["visit"].get("email"))
        name = str(visit["visit"].get("client_name") or "").strip()
        # A valid phone must not silently fall back to email; nevertheless an
        # email already present on another source client is a duplicate warning,
        # not permission to create a second card with a new phone.
        if (not number or not name_tokens(name) or number in seen_phone or
                phones[number] or (address and emails[address])):
            raise ValueError("VISIT_ONLY_CLIENT_COLLISION")
        seen_phone.add(number)
        source_key = digest(["yclients-visit-only-client-v1", tenant, visit["sourceKey"]])
        client_rows.append({"module": "clients", "externalId": source_key,
                            "data": {"full_name": name, "active": True}})
        contact_plan.append({"clientSourceKey": source_key,
                             "contacts": [{"kind": "phone", "value": "+" + number,
                                           "primary": True}]})
        candidate.update(status="candidate", reason="VISIT_ONLY_PHONE_AND_NAME",
                         clientSourceKey=source_key)
    if any(row["status"] != "candidate" for row in resolved):
        raise ValueError("UNRESOLVED_FUTURE_VISIT")
    visit_rows = import_rows(future, resolved, branch_id, tenant)
    for row in visit_rows:
        if row["data"]["review_state"] != "client_candidate":
            raise ValueError("FUTURE_VISIT_LINK_MISSING")
    output.mkdir(parents=True, mode=0o700, exist_ok=True)
    if output.is_symlink() or output.stat().st_mode & 0o077:
        raise ValueError("OUTPUT_DIRECTORY_NOT_PRIVATE")
    client_manifest = save_packets(client_rows, output / "clients", "clients",
                                   clients[0]["sourceFileSha256"], tenant, branch_id)
    visit_manifest = save_packets(visit_rows, output / "visits", "legacy_visits",
                                  new_visits[0]["sourceFileSha256"], tenant, branch_id)
    _write_private(output / "contacts.jsonl", "".join(
        json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n" for row in contact_plan))
    _write_private(output / "changed-past-review.jsonl", "".join(
        json.dumps({"visitSourceKey": row["sourceKey"],
                    "logicalCandidateKey": row["logicalCandidateKey"],
                    "sourceFileSha256": row["sourceFileSha256"],
                    "excelRowStart": row["excelRowStart"]}, sort_keys=True) + "\n"
        for row in changed_past))
    summary = {"sourceClientRows": len(clients), "visitOnlyClientRows": len(unknown),
               "clientPackets": len(client_manifest["packets"]),
               "futureVisits": len(future), "futureVisitPackets": len(visit_manifest["packets"]),
               "changedPastNeedsReview": len(changed_past),
               "contactPlans": len(contact_plan), "sharedPhones": sum(count > 1 for key, count
                                                                        in phones.items() if key),
               "sharedEmails": sum(count > 1 for key, count in emails.items() if key),
               "resolverReasons": reasons}
    _write_private(output / "summary.json", json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--old-visits", required=True, type=Path)
    parser.add_argument("--new-visits", required=True, type=Path)
    parser.add_argument("--clients", required=True, type=Path)
    parser.add_argument("--target-branch-id", required=True)
    parser.add_argument("--source-tenant", required=True)
    parser.add_argument("--output-dir", required=True, type=Path)
    args = parser.parse_args()
    print(json.dumps(prepare(read_jsonl(args.old_visits), read_jsonl(args.new_visits),
                             read_jsonl(args.clients), args.target_branch_id,
                             args.source_tenant, args.output_dir), ensure_ascii=False))


if __name__ == "__main__":
    main()
