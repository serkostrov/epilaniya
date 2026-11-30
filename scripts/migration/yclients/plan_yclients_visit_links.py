#!/usr/bin/env python3
"""Build a private WF-34 plan or source-only offline preflight.

The owner approved normalized phone as the primary matching key and email only
when a visit has no valid phone. The plan never merges client cards. Shared
contact keys need one exact full-name match; anonymous visits remain unlinked.
The offline preflight has no native IDs and cannot be applied. A WF-34 plan
requires mapped CRM clients and imported visits in live snapshots; the command
runner rechecks their current identities before every possible POST.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import hashlib
import json
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.resolve_legacy_visits import name_tokens, phone, read_jsonl, resolve


FORMAT = "epilaniya.yclients-phone-link-plan.v1"
OFFLINE_FORMAT = "epilaniya.yclients-visit-link-offline-preflight.v1"
NETWORK_ID = "515236727552475137"
SOURCE_BRANCH = "710247"
BRANCH_IDS = {
    "1039752": "8000000000000001344",
    "641454": "8000000000000001335",
    "705004": "8000000000000001338",
    "710247": "8000000000000001341",
}
HASH = re.compile(r"[a-f0-9]{64}\Z")
ID = re.compile(r"[0-9]+\Z")


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def unique_map(rows: list[dict], key_name: str, value_name: str) -> dict[str, str]:
    result: dict[str, str] = {}
    for row in rows:
        key, value = row[key_name], row[value_name]
        if key in result:
            raise ValueError(f"DUPLICATE_{key_name.upper()}")
        result[key] = value
    return result


def pinned_branch(crm: dict, source_tenant: str) -> str:
    if not isinstance(source_tenant, str) or source_tenant not in BRANCH_IDS:
        raise ValueError("SOURCE_TENANT_INVALID")
    if crm.get("format") != "epilaniya.amocrm-reconciliation-snapshot.v1" or \
            crm.get("networkId") != NETWORK_ID:
        raise ValueError("CRM_SNAPSHOT_CONTEXT_INVALID")
    branches = [row for row in crm["branches"] if row["code"] == f"YC-{source_tenant}"]
    if (len(branches) != 1 or branches[0]["active"] is not True or
            branches[0]["id"] != BRANCH_IDS[source_tenant]):
        raise ValueError("SOURCE_BRANCH_NOT_PINNED_ACTIVE")
    return BRANCH_IDS[source_tenant]


def build_plan(clients: list[dict], staged_visits: list[dict],
               crm: dict, live: dict, source_hashes: dict[str, str],
               source_tenant: str = SOURCE_BRANCH) -> dict:
    if crm.get("networkId") != NETWORK_ID or live.get("networkId") != NETWORK_ID:
        raise ValueError("NETWORK_MISMATCH")
    if live.get("format") != "epilaniya.yclients-visit-link-snapshot.v1":
        raise ValueError("SNAPSHOT_FORMAT_INVALID")
    target_branch_id = pinned_branch(crm, source_tenant)
    if (len(clients) != len({row["sourceKey"] for row in clients}) or
            any(row["sourceBranchYclientsId"] != source_tenant for row in clients)):
        raise ValueError("CLIENT_STAGE_INVALID")
    staged = unique_map(staged_visits, "sourceKey", "sourceKey")
    del staged
    if any(row.get("sourceBranchYclientsId") != source_tenant for row in staged_visits):
        raise ValueError("VISIT_STAGE_SOURCE_TENANT_INVALID")
    by_source = {row["sourceKey"]: row for row in staged_visits}
    live_rows = live["visits"]
    if len(live_rows) != live["count"] or len({row["sourceKey"] for row in live_rows}) != len(live_rows):
        raise ValueError("LIVE_VISIT_SET_INVALID")
    if any(row["sourceKey"] not in by_source for row in live_rows):
        raise ValueError("LIVE_VISIT_SOURCE_NOT_STAGED")
    selected = [by_source[row["sourceKey"]] for row in live_rows]
    resolutions, _ = resolve(selected, clients)
    by_resolution = {row["visitSourceKey"]: row for row in resolutions}
    crm_clients = {row["id"]: row for row in crm["clients"]}
    if len(crm_clients) != len(crm["clients"]):
        raise ValueError("DUPLICATE_CRM_CLIENT")
    external_rows = [row for row in crm["clientExternalIds"]
                     if row["sourceSystem"] == "yclients" and
                     row["sourceTenant"] == source_tenant and
                     row["entityKind"] == "clients" and
                     row["targetModule"] == "clients"]
    client_targets = unique_map(external_rows, "externalId", "targetRecordId")
    contacts: dict[str, set[str]] = defaultdict(set)
    for row in crm["clientContacts"]:
        if row["kind"] == "phone" and row["active"] in (True, "1", "true"):
            number = phone(row["normalizedValue"])
            if number:
                contacts[number].add(row["clientId"])
    source_clients = {row["sourceKey"]: row for row in clients}
    plan_rows = []
    skipped = Counter()
    for visit in live_rows:
        source_key = visit["sourceKey"]
        staged_visit = by_source[source_key]
        match = by_resolution[source_key]
        if (not HASH.fullmatch(source_key) or
                visit["branchId"] != target_branch_id or
                staged_visit["sourceBranchYclientsId"] != source_tenant or
                not ID.fullmatch(str(visit["id"])) or
                not isinstance(visit["revision"], int) or visit["revision"] < 1):
            raise ValueError("VISIT_SCOPE_OR_IDENTITY_INVALID")
        source_client_key = match["clientSourceKey"]
        evidence = match["reason"]
        number = phone(staged_visit["visit"].get("phone"))
        if match["status"] == "review" and evidence == "PHONE_NOT_IN_CLIENT_REPORT":
            # The first import created three distinct cards directly from
            # visit-only phones. Their existing source link plus a unique live
            # phone contact is stronger evidence than creating another card.
            existing_key = visit["clientSourceKey"]
            target = client_targets.get(existing_key)
            if (source_tenant == SOURCE_BRANCH and number and
                    existing_key not in source_clients and target and
                    contacts.get(number) == {target} and
                    visit["reviewState"] == "client_candidate"):
                source_client_key = existing_key
                evidence = "VISIT_ONLY_UNIQUE_PHONE"
        if source_client_key is None:
            if (visit["clientSourceKey"] is not None or
                    visit["reviewState"] != "needs_review" or
                    visit["correctedClientId"] is not None):
                raise ValueError("UNRESOLVED_VISIT_STATE_CHANGED")
            skipped[evidence] += 1
            continue
        target = client_targets.get(source_client_key)
        if not target:
            # A source-row candidate is not a CRM identity. The client import
            # intentionally leaves ambiguous client rows unmapped; their
            # visits remain visible but cannot enter a WF-34 apply plan.
            if (visit["clientSourceKey"] != source_client_key or
                    visit["reviewState"] != "client_candidate" or
                    visit["correctedClientId"] is not None):
                raise ValueError("CLIENT_LINK_OR_VISIT_STATE_CHANGED")
            skipped["source_client_unmapped"] += 1
            continue
        client = crm_clients.get(target)
        if (not client or client["active"] not in (True, "1", "true") or
                client["mergedIntoId"] is not None or
                visit["clientSourceKey"] != source_client_key or
                visit["reviewState"] != "client_candidate" or
                visit["correctedClientId"] not in (None, target)):
            raise ValueError("CLIENT_LINK_OR_VISIT_STATE_CHANGED")
        if evidence in ("UNIQUE_PHONE", "VISIT_ONLY_UNIQUE_PHONE"):
            if not number or contacts.get(number) != {target}:
                raise ValueError("PHONE_CONTACT_PROOF_FAILED")
        elif evidence == "EXACT_PHONE_AND_NAME":
            if not number or source_client_key not in source_clients or phone(
                    source_clients[source_client_key]["fields"].get("phone")) != number:
                raise ValueError("SHARED_PHONE_SOURCE_PROOF_FAILED")
            tokens = name_tokens(staged_visit["visit"].get("client_name"))
            if (len(tokens) < 2 or tokens != name_tokens(client.get("fullName"))):
                raise ValueError("SHARED_PHONE_CRM_NAME_PROOF_FAILED")
        elif evidence in ("UNIQUE_EMAIL", "EXACT_EMAIL_AND_NAME"):
            if number:
                raise ValueError("EMAIL_FALLBACK_WITH_PHONE")
            skipped["EMAIL_PROOF_UNSUPPORTED"] += 1
            continue
        else:
            raise ValueError("UNEXPECTED_MATCH_EVIDENCE")
        if visit["correctedClientId"] == target:
            skipped["already_linked"] += 1
            continue
        plan_rows.append({"visitId": visit["id"], "sourceKey": source_key,
                          "clientId": target, "clientSourceKey": source_client_key,
                          "expectedRevision": visit["revision"],
                          "branchId": target_branch_id, "evidence": evidence,
                          "matchPhone": number,
                          "matchNameTokens": list(name_tokens(
                              staged_visit["visit"].get("client_name")))
                          if evidence == "EXACT_PHONE_AND_NAME" else []})
    plan_rows.sort(key=lambda row: int(row["visitId"]))
    if len({row["visitId"] for row in plan_rows}) != len(plan_rows):
        raise ValueError("DUPLICATE_PLAN_VISIT")
    stage_hash_keys = (("clients", "stagedVisits") if "stagedVisits" in source_hashes
                       else ("clients", "oldVisits", "newVisits"))
    if any(not isinstance(source_hashes.get(key), str) or
           not HASH.fullmatch(source_hashes[key]) for key in
           (*stage_hash_keys, "crm", "visits")):
        raise ValueError("PLAN_SOURCE_HASH_INVALID")
    return {"format": FORMAT, "networkId": NETWORK_ID,
            "sourceSnapshotSha256": source_hashes["crm"],
            "visitSnapshotSha256": source_hashes["visits"],
            "stagedSourceSha256": {key: source_hashes[key] for key in stage_hash_keys},
            "sourceBranchYclientsId": source_tenant,
            "targetBranchId": target_branch_id,
            "summary": {"liveVisits": len(live_rows), "linkActions": len(plan_rows),
                        "skipped": dict(sorted(skipped.items())),
                        "evidence": dict(sorted(Counter(row["evidence"] for row in plan_rows).items()))},
            "rows": plan_rows}


def build_offline_preflight(clients: list[dict], visits: list[dict],
                            resolutions: list[dict], crm: dict,
                            source_hashes: dict[str, str],
                            source_tenant: str) -> dict:
    """Pin source-row candidates, never CRM client or visit identities."""
    branch_id = pinned_branch(crm, source_tenant)
    if any(not isinstance(source_hashes.get(key), str) or
           not HASH.fullmatch(source_hashes[key]) for key in
           ("clients", "visits", "resolutions", "crm")):
        raise ValueError("OFFLINE_SOURCE_HASH_INVALID")
    if (len(clients) != len({row.get("sourceKey") for row in clients}) or
            len(visits) != len({row.get("sourceKey") for row in visits}) or
            any(row.get("sourceKind") != "yclients_client_report" or
                row.get("sourceBranchYclientsId") != source_tenant or
                not HASH.fullmatch(row.get("sourceKey") or "") for row in clients) or
            any(row.get("sourceKind") != "yclients_visit_report" or
                row.get("sourceBranchYclientsId") != source_tenant or
                not HASH.fullmatch(row.get("sourceKey") or "") for row in visits)):
        raise ValueError("OFFLINE_STAGE_IDENTITY_INVALID")
    expected, _ = resolve(visits, clients)
    if resolutions != expected:
        raise ValueError("OFFLINE_RESOLUTION_DRIFT")
    by_client = {row["sourceKey"]: row for row in clients}
    by_visit = {row["sourceKey"]: row for row in visits}
    candidate_rows = []
    skipped = Counter()
    for match in resolutions:
        if match["status"] != "candidate":
            skipped[match["reason"]] += 1
            continue
        reason = match["reason"]
        if reason in ("UNIQUE_EMAIL", "EXACT_EMAIL_AND_NAME"):
            if phone(by_visit[match["visitSourceKey"]]["visit"].get("phone")):
                raise ValueError("OFFLINE_EMAIL_WITH_VALID_PHONE")
            skipped["EMAIL_PROOF_UNSUPPORTED"] += 1
            continue
        if reason not in ("UNIQUE_PHONE", "EXACT_PHONE_AND_NAME"):
            raise ValueError("OFFLINE_EVIDENCE_UNSUPPORTED")
        visit = by_visit[match["visitSourceKey"]]
        client = by_client.get(match["clientSourceKey"])
        number = phone(visit["visit"].get("phone"))
        if not client or not number or phone(client["fields"].get("phone")) != number:
            raise ValueError("OFFLINE_PHONE_PROOF_DRIFT")
        if reason == "EXACT_PHONE_AND_NAME" and (
                len(name_tokens(visit["visit"].get("client_name"))) < 2 or
                name_tokens(visit["visit"].get("client_name")) !=
                name_tokens(" ".join(str(client["fields"].get(key) or "") for key in
                                     ("first_name", "middle_name", "last_name")))):
            raise ValueError("OFFLINE_SHARED_NAME_DRIFT")
        candidate_rows.append({"visitSourceKey": match["visitSourceKey"],
                               "clientSourceKey": match["clientSourceKey"],
                               "evidence": reason})
    candidate_rows.sort(key=lambda row: row["visitSourceKey"])
    mapped = [row for row in crm["clientExternalIds"]
              if row.get("sourceSystem") == "yclients" and
              row.get("sourceTenant") == source_tenant and
              row.get("entityKind") == "clients" and
              row.get("targetModule") == "clients"]
    return {"format": OFFLINE_FORMAT, "networkId": NETWORK_ID,
            "sourceBranchYclientsId": source_tenant, "targetBranchId": branch_id,
            "sourceSha256": source_hashes, "readyForLive": False,
            "summary": {"sourceVisits": len(visits), "sourceClients": len(clients),
                        "sourceCandidates": len(candidate_rows),
                        "crmClientMappingsAtSnapshot": len(mapped),
                        "skipped": dict(sorted(skipped.items()))},
            "sourceCandidateRows": candidate_rows}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-tenant", choices=tuple(BRANCH_IDS), default=SOURCE_BRANCH)
    parser.add_argument("--offline-preflight", action="store_true",
                        help="Source-row candidates only; never a WF-34 apply plan")
    for flag in ("clients", "visits", "resolutions", "old-visits", "new-visits",
                 "crm-snapshot", "visit-snapshot", "output"):
        parser.add_argument("--" + flag, type=Path)
    args = parser.parse_args()
    if args.offline_preflight:
        paths = {"clients": args.clients, "visits": args.visits,
                 "resolutions": args.resolutions, "crm": args.crm_snapshot}
    else:
        if args.visits is not None and (args.old_visits is not None or
                                        args.new_visits is not None):
            parser.error("--visits cannot be combined with --old-visits/--new-visits")
        paths = ({"clients": args.clients, "stagedVisits": args.visits,
                  "crm": args.crm_snapshot, "visits": args.visit_snapshot}
                 if args.visits is not None else
                 {"clients": args.clients, "oldVisits": args.old_visits,
                  "newVisits": args.new_visits, "crm": args.crm_snapshot,
                  "visits": args.visit_snapshot})
    if args.output is None or any(path is None for path in paths.values()):
        parser.error("Required source paths and --output are missing for this mode")
    source_hashes = {key: sha(path) for key, path in paths.items()}
    crm = json.loads(args.crm_snapshot.read_text())
    if args.offline_preflight:
        plan = build_offline_preflight(read_jsonl(args.clients),
                                       read_jsonl(args.visits),
                                       read_jsonl(args.resolutions), crm,
                                       source_hashes, args.source_tenant)
    else:
        plan = build_plan(read_jsonl(args.clients),
                          (read_jsonl(args.visits) if args.visits is not None else
                           read_jsonl(args.old_visits) + read_jsonl(args.new_visits)),
                          crm, json.loads(args.visit_snapshot.read_text()),
                          source_hashes, args.source_tenant)
    output: Path = args.output
    output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if (output.exists() or output.is_symlink() or output.parent.is_symlink() or
            output.parent.stat().st_mode & 0o077):
        raise ValueError("OUTPUT_EXISTS_OR_NOT_PRIVATE")
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(plan, stream, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        stream.write("\n")
    print(json.dumps({"planSha256": sha(output), "format": plan["format"],
                      **plan["summary"]},
                     ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
