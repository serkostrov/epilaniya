#!/usr/bin/env python3
"""Prepare private package-owner matches from immutable local source/CRM files.

Phone ownership is the primary key. Missing CRM phone matches may fall back to
exact email or complete unordered name tokens, always unique among active,
unmerged clients in the selected network. Conflicting/multiple owners are not
resolved by fallback. This script never creates clients, contacts or products.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import csv
import hashlib
import io
import json
from pathlib import Path
import re
import sys
import unicodedata

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.package_owner_aliases import exact_alias_proof, load_aliases
from scripts.migration.yclients.audit_package_owners import source_phone
from scripts.migration.yclients.stage_legacy_xls import _write_private

POLICY_VERSION = "package-owner-active-contact-exact-v1"
FORMAT = "epilaniya.package-owner-plan.v1"
WORKING_STATES = {"Выпущен", "Активирован", "Активирован (Заморожен)", "Заморожен"}


def normalize(value):
    return " ".join(unicodedata.normalize("NFKC", str(value or "")).casefold().replace("ё", "е").split())


def name_tokens(value):
    return tuple(sorted(re.findall(r"[а-яa-z]+", normalize(value))))


def complete_name(value):
    tokens = name_tokens(value)
    return len(tokens) >= 2 and all(len(t) > 1 for t in tokens) and not re.search(r"[.\u2026\d@]", str(value))


def normalized_email(value):
    text = str(value or "").strip().casefold()
    return text if re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", text) else None


def active(row):
    return row.get("active") is True or row.get("active") in ("true", "1", 1)


def crm_name(value):
    # Some native cards carry a display phone above their name. That phone
    # is presentation only; only client_contacts can prove contact ownership.
    lines = [line.strip() for line in str(value or "").splitlines() if line.strip()]
    return " ".join(line for line in lines if not source_phone(line) and not normalized_email(line)).strip()


def parse_owner(package):
    raw = package.get("raw", {})
    cells = raw.get("cells", [])
    if not isinstance(cells, list) or len(cells) < 6 or not isinstance(cells[5], str):
        raise ValueError("PACKAGE_OWNER_CELL_INVALID")
    attributes = raw.get("ownerAttributes", [])
    pairs = list(attributes.items()) if isinstance(attributes, dict) else attributes
    if not isinstance(pairs, list) or any(not isinstance(pair, (list, tuple)) or len(pair) != 2 for pair in pairs):
        raise ValueError("PACKAGE_OWNER_ATTRIBUTES_INVALID")
    attr_phones = [value for key, value in pairs if key == "data-client_phone"]
    lines = [line.strip() for line in cells[5].splitlines() if line.strip()]
    display_phone = source_phone(lines[0]) if lines else None
    phone_values = [package.get("ownerNormalizedPhone"), *attr_phones]
    if display_phone:
        phone_values.append(lines[0])
    numbers = sorted({number for value in phone_values if (number := source_phone(value))})
    name_lines = lines[1:] if display_phone else lines
    buyer = " ".join(name_lines).strip()
    if buyer.startswith("(") and buyer.endswith(")"):
        buyer = buyer[1:-1].strip()
    emails = [package.get("ownerNormalizedEmail"), package.get("ownerEmail"),
              *[value for key, value in pairs if key == "data-client_email"]]
    email_values = sorted({value for candidate in emails if (value := normalized_email(candidate))})
    explicit_phones = [value for value in phone_values if value not in (None, "")]
    return {"normalizedPhone": numbers[0] if len(numbers) == 1 else None,
            "normalizedEmail": email_values[0] if len(email_values) == 1 else None,
            "buyerDisplayName": buyer, "buyerNameTokens": list(name_tokens(buyer)),
            "buyerNameComplete": complete_name(buyer),
            "phoneIssue": "PHONE_SOURCE_CONFLICT" if len(numbers) > 1 else "PHONE_INVALID" if explicit_phones and not numbers else "PHONE_ABSENT" if not numbers else None,
            "emailIssue": "EMAIL_SOURCE_CONFLICT" if len(email_values) > 1 else "EMAIL_INVALID" if any(emails) and not email_values else None,
            "sourceNativeClientId": (package.get("ownerCandidate") or {}).get("sourceOwnerId"),
            "displayPhoneUsed": bool(display_phone and not package.get("ownerNormalizedPhone"))}


def crm_indexes(snapshot):
    network = str(snapshot.get("networkId", ""))
    if not re.fullmatch(r"[1-9][0-9]*", network):
        raise ValueError("CRM_NETWORK_INVALID")
    records = snapshot.get("records", {})
    if not isinstance(records.get("clients"), list) or not isinstance(records.get("client_contacts"), list):
        raise ValueError("CRM_RECORDS_INVALID")
    all_ids = [str(row.get("recordID", "")) for row in records["clients"]]
    if len(all_ids) != len(set(all_ids)) or any(not re.fullmatch(r"[1-9][0-9]*", value) for value in all_ids):
        raise ValueError("CRM_CLIENT_ID_INVALID_OR_DUPLICATE")
    clients = {str(row["recordID"]): row for row in records["clients"]
               if str(row.get("network_id")) == network and active(row) and not row.get("merged_into_id")
               and not row.get("deleted_at") and not row.get("deletedAt")}
    indexes = {"phone": defaultdict(set), "email": defaultdict(set), "full_name": defaultdict(set)}
    evidence = defaultdict(list)
    contact_ids = set()
    for row in records["client_contacts"]:
        contact_id = str(row.get("recordID", ""))
        if not re.fullmatch(r"[1-9][0-9]*", contact_id) or contact_id in contact_ids:
            raise ValueError("CRM_CONTACT_ID_INVALID_OR_DUPLICATE")
        contact_ids.add(contact_id)
        client_id = str(row.get("client_id"))
        if client_id not in clients or str(row.get("network_id")) != network or not active(row) or row.get("deleted_at") or row.get("deletedAt"):
            continue
        kind = row.get("kind")
        value = source_phone(row.get("normalized_value")) if kind == "phone" else normalized_email(row.get("normalized_value")) if kind == "email" else None
        if value:
            indexes[kind][value].add(client_id)
            evidence[(kind, value, client_id)].append({"contactId": contact_id, "contactRevision": row.get("revision"),
                "kind": kind, "normalizedValue": value, "active": True, "networkId": network, "clientId": client_id})
    for client_id, row in clients.items():
        name = crm_name(row.get("full_name"))
        if complete_name(name):
            indexes["full_name"][name_tokens(name)].add(client_id)
    return clients, indexes, evidence


def phone_name_conflict(owner, client):
    target_name = crm_name(client.get("full_name"))
    source_counts, target_counts = Counter(owner["buyerNameTokens"]), Counter(name_tokens(target_name))
    contained = all(target_counts[token] >= count for token, count in source_counts.items())
    return owner["buyerNameComplete"] and complete_name(target_name) and not contained


def match_package(package, snapshot, clients, indexes, contacts, metadata=None, owner_aliases=None):
    owner = parse_owner(package)
    notes = [owner["phoneIssue"]] if owner["phoneIssue"] else []
    row = {"sourceKey": package["sourceKey"], "sourceInstanceId": str(package["sourceInstanceId"]),
           "sourceTenant": str(package["sourceTenant"]), "sourceStatus": package["statusRaw"],
           "workingState": package["statusRaw"] in WORKING_STATES, "owner": owner,
           "targetClientId": None, "targetClientRevision": None, "status": "review", "reviewReason": None,
           "matchingPolicy": {"version": POLICY_VERSION, "method": None, "contactUnique": False},
           "evidence": {"networkId": str(snapshot["networkId"]), "snapshotCapturedAt": snapshot.get("capturedAt"),
               "sourceProvenance": package.get("provenance", {}), "inputFiles": metadata or {}, "contacts": [], "notes": notes}}
    candidates, method, key = set(), None, None
    if owner["phoneIssue"] == "PHONE_SOURCE_CONFLICT":
        row["reviewReason"] = "PHONE_SOURCE_CONFLICT"
        return row
    if owner["normalizedPhone"]:
        key = owner["normalizedPhone"]
        candidates = indexes["phone"].get(key, set())
        if len(candidates) > 1:
            row["reviewReason"] = "PHONE_MULTIPLE_CLIENTS"
            row["evidence"]["candidateClientIds"] = sorted(candidates)
            return row
        if candidates:
            method = "phone_unique_active"
        else:
            notes.append("PHONE_NOT_FOUND")
    if not candidates:
        if owner["emailIssue"]:
            row["reviewReason"] = owner["emailIssue"]
            return row
        if owner["normalizedEmail"]:
            key = owner["normalizedEmail"]
            candidates = indexes["email"].get(key, set())
            if len(candidates) > 1:
                row["reviewReason"] = "EMAIL_MULTIPLE_CLIENTS"
                row["evidence"]["candidateClientIds"] = sorted(candidates)
                return row
            if candidates:
                method = "email_unique_active"
            else:
                notes.append("EMAIL_NOT_FOUND")
    if not candidates:
        if owner["buyerNameComplete"]:
            key = tuple(owner["buyerNameTokens"])
            candidates = indexes["full_name"].get(key, set())
            if len(candidates) > 1:
                row["reviewReason"] = "FULL_NAME_MULTIPLE_CLIENTS"
                row["evidence"]["candidateClientIds"] = sorted(candidates)
                return row
            if candidates:
                method = "full_name_exact"
        if not candidates:
            if "PHONE_NOT_FOUND" in notes:
                row["reviewReason"] = "PHONE_NOT_FOUND"
            elif owner["phoneIssue"]:
                row["reviewReason"] = owner["phoneIssue"]
            elif "EMAIL_NOT_FOUND" in notes:
                row["reviewReason"] = "EMAIL_NOT_FOUND"
            else:
                row["reviewReason"] = "FULL_NAME_NOT_FOUND" if owner["buyerNameComplete"] else "FULL_NAME_INCOMPLETE"
            return row
    client_id = next(iter(candidates))
    client = clients[client_id]
    row["evidence"].update(candidateClientIds=[client_id], targetClientFullName=crm_name(client.get("full_name")),
                            clientRevision=client.get("revision"), clientActive=True, clientMergedIntoId=None)
    selected_contacts = contacts.get(("phone" if method == "phone_unique_active" else "email", key, client_id), []) if method != "full_name_exact" else []
    row["evidence"]["contacts"] = sorted(selected_contacts, key=lambda item: item["contactId"])
    if method in {"phone_unique_active", "email_unique_active"} and phone_name_conflict(owner, client):
        alias = exact_alias_proof(owner, client, owner_aliases) if method == "phone_unique_active" else None
        if not alias:
            row["reviewReason"] = "FULL_NAME_CONFLICT"
            return row
        row["evidence"]["aliasSource"] = alias
    if client.get("revision") is None or any(c["contactRevision"] is None for c in selected_contacts):
        row["reviewReason"] = "REVISION_EVIDENCE_MISSING"
        return row
    row.update(targetClientId=client_id, targetClientRevision=client["revision"], status="matched")
    row["matchingPolicy"].update(method=method, contactUnique=method != "full_name_exact", uniqueActiveClient=True)
    return row


def summarize(rows):
    def cohort(items):
        phones = {row["owner"]["normalizedPhone"] for row in items if row["owner"]["normalizedPhone"]}
        missing = {row["owner"]["normalizedPhone"] for row in items if "PHONE_NOT_FOUND" in row["evidence"]["notes"] and row["owner"]["normalizedPhone"]}
        missing_review = {row["owner"]["normalizedPhone"] for row in items if row["reviewReason"] == "PHONE_NOT_FOUND" and row["owner"]["normalizedPhone"]}
        conflicts = {row["owner"]["normalizedPhone"] for row in items if row["reviewReason"] in {"PHONE_MULTIPLE_CLIENTS", "FULL_NAME_CONFLICT", "PHONE_SOURCE_CONFLICT"} and row["owner"]["normalizedPhone"]}
        return {"packageCount": len(items), "matched": sum(row["status"] == "matched" for row in items),
                "review": sum(row["status"] == "review" for row in items), "uniquePhones": len(phones),
                "uniqueAbsentPhones": len(missing), "uniqueConflictPhones": len(conflicts),
                "uniqueAbsentPhoneReview": len(missing_review),
                "noValidPhonePackages": sum(not row["owner"]["normalizedPhone"] for row in items),
                "methodCounts": dict(sorted(Counter(row["matchingPolicy"]["method"] for row in items if row["status"] == "matched").items())),
                "reviewReasons": dict(sorted(Counter(row["reviewReason"] for row in items if row["status"] == "review").items()))}
    return {"all": cohort(rows), "workingStates": cohort([row for row in rows if row["workingState"]]),
            "workingStatesIncludeFrozen": True, "workingStateLabels": sorted(WORKING_STATES),
            "sourceEmailPackages": sum(bool(row["owner"]["normalizedEmail"]) for row in rows),
            "displayPhoneUsedPackages": sum(row["owner"]["displayPhoneUsed"] for row in rows)}


def prepare(packages, snapshot, metadata=None, owner_aliases=None):
    clients, indexes, contacts = crm_indexes(snapshot)
    seen, instances = set(), set()
    rows = []
    for package in packages:
        key = package.get("sourceKey")
        instance = str(package.get("sourceInstanceId", ""))
        if (key != "yclients:624783:package:" + instance or key in seen or instance in instances
            or not re.fullmatch(r"[1-9][0-9]*", instance) or package.get("sourceSystem") != "yclients"
            or str(package.get("sourceTenant")) != "624783"):
            raise ValueError("PACKAGE_SOURCE_IDENTITY_INVALID_OR_DUPLICATE")
        seen.add(key)
        instances.add(instance)
        rows.append(match_package(package, snapshot, clients, indexes, contacts, metadata, owner_aliases))
    rows.sort(key=lambda row: (row["sourceTenant"], row["sourceInstanceId"], row["sourceKey"]))
    return {"format": FORMAT, "matchingPolicyVersion": POLICY_VERSION, "networkId": str(snapshot["networkId"]),
            "crmSnapshotCapturedAt": snapshot.get("capturedAt"), "inputFiles": metadata or {},
            "readOnlyPlan": True, "importPerformed": False, "summary": summarize(rows), "rows": rows}


def reading_targets(rows):
    """One source instance per uncertain owner, without contact/name values."""
    grouped = defaultdict(list)
    for row in rows:
        owner = row["owner"]
        if "PHONE_NOT_FOUND" in row["evidence"]["notes"] and owner["normalizedPhone"]:
            group = ("PHONE_NOT_FOUND", owner["normalizedPhone"])
        elif row["reviewReason"] in {"PHONE_MULTIPLE_CLIENTS", "FULL_NAME_CONFLICT"}:
            group = (row["reviewReason"], owner["normalizedPhone"])
        elif owner["phoneIssue"] in {"PHONE_ABSENT", "PHONE_INVALID", "PHONE_SOURCE_CONFLICT"}:
            group = (owner["phoneIssue"], owner["normalizedEmail"], tuple(owner["buyerNameTokens"]))
        else:
            continue
        grouped[group].append(row)
    working, remaining = [], []
    order = {"Активирован": 0, "Выпущен": 1, "Активирован (Заморожен)": 2, "Заморожен": 3}
    for key, items in grouped.items():
        active_items = [row for row in items if row["workingState"]]
        choices = active_items or items
        choice = min(choices, key=lambda row: (order.get(row["sourceStatus"], 4), int(row["sourceInstanceId"])))
        target = {"sourceInstanceId": choice["sourceInstanceId"], "sourceKey": choice["sourceKey"], "reason": key[0],
                  "allPackageCount": len(items), "workingPackageCount": len(active_items),
                  "representativeStatus": choice["sourceStatus"], "representativeMatchStatus": choice["status"],
                  "representativeMatchMethod": choice["matchingPolicy"]["method"]}
        (working if active_items else remaining).append(target)
    key = lambda row: (row["reason"], int(row["sourceInstanceId"]))
    return sorted(working, key=key), sorted(remaining, key=key)


def write_outputs(output, plan):
    if output.is_symlink():
        raise ValueError("OUTPUT_SYMLINK_FORBIDDEN")
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    if output.stat().st_mode & 0o077:
        raise ValueError("OUTPUT_NOT_PRIVATE")
    _write_private(output / "owner-matches.jsonl", "".join(json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n" for row in plan["rows"]))
    summary = {key: value for key, value in plan.items() if key != "rows"}
    _write_private(output / "summary.json", json.dumps(summary, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
    groups = defaultdict(list)
    for row in plan["rows"]:
        if row["status"] == "review":
            owner = row["owner"]
            groups[(owner["normalizedPhone"], owner["normalizedEmail"], tuple(owner["buyerNameTokens"]), row["reviewReason"])].append(row)
    private_groups = [{"normalizedPhone": key[0], "normalizedEmail": key[1], "nameTokens": list(key[2]), "reason": key[3],
        "sourceDisplayNames": sorted({row["owner"]["buyerDisplayName"] for row in rows}),
        "packageCount": len(rows), "workingPackageCount": sum(row["workingState"] for row in rows),
        "sourceInstanceIds": [row["sourceInstanceId"] for row in rows],
        "candidateClientIds": sorted({cid for row in rows for cid in row["evidence"].get("candidateClientIds", [])})}
        for key, rows in groups.items()]
    private_groups.sort(key=lambda row: (-row["workingPackageCount"], row["reason"], row["normalizedPhone"] or "", str(row["nameTokens"])))
    _write_private(output / "owner-review.jsonl", "".join(json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n" for row in private_groups))
    csv_buffer = io.StringIO(newline="")
    writer = csv.writer(csv_buffer, delimiter=";", lineterminator="\n")
    writer.writerow(["phone", "email", "source_names", "reason", "all_packages", "working_packages", "candidate_client_ids", "source_instance_ids"])
    for row in private_groups:
        values = [row["normalizedPhone"] or "", row["normalizedEmail"] or "", " | ".join(row["sourceDisplayNames"]), row["reason"],
                  row["packageCount"], row["workingPackageCount"], " | ".join(row["candidateClientIds"]), " | ".join(row["sourceInstanceIds"])]
        writer.writerow(["'" + str(value) if str(value).lstrip().startswith(("=", "+", "-", "@")) else value for value in values])
    _write_private(output / "owner-review.csv", "\ufeff" + csv_buffer.getvalue())
    working_targets, remaining_targets = reading_targets(plan["rows"])
    _write_private(output / "owner-targets-working.json", json.dumps(working_targets, ensure_ascii=False, sort_keys=True, indent=2) + "\n")
    _write_private(output / "owner-targets-remaining.json", json.dumps(remaining_targets, ensure_ascii=False, sort_keys=True, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--packages", type=Path, required=True)
    parser.add_argument("--crm-snapshot", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path)
    parser.add_argument("--fresh-owner-profiles", type=Path)
    args = parser.parse_args()
    source_bytes = args.packages.read_bytes()
    crm_bytes = args.crm_snapshot.read_bytes()
    metadata = {"packagesSha256": hashlib.sha256(source_bytes).hexdigest(), "crmSnapshotSha256": hashlib.sha256(crm_bytes).hexdigest()}
    packages = [json.loads(line) for line in source_bytes.decode("utf-8").splitlines() if line.strip()]
    aliases = load_aliases(args.fresh_owner_profiles, packages) if args.fresh_owner_profiles else None
    plan = prepare(packages, json.loads(crm_bytes), metadata, aliases)
    if args.output_dir:
        write_outputs(args.output_dir, plan)
    print(json.dumps({"format": FORMAT, "matchingPolicyVersion": POLICY_VERSION, "summary": plan["summary"]}, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError) as error:
        code = str(error) if isinstance(error, ValueError) and re.fullmatch(r"[A-Z_]+", str(error)) else "OWNER_PLAN_SOURCE_INVALID"
        print(json.dumps({"ok": False, "error": code}), file=sys.stderr)
        raise SystemExit(2)
