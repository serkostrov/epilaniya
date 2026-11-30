#!/usr/bin/env python3
"""Read-only preflight for the YCLIENTS network bonus ledger.

The CLI prints aggregate counts only. Library results and optional candidate
files contain source record keys and must stay private. Candidate files omit
phones and person names.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.parse_yclients_deposits import _minor, normalize_phone


BRANCHES = ("641454", "705004", "710247", "1039752")
HEADERS = ("#", "Номер", "Тип", "Телефон", "Баланс", "Дата создания")
KINDS = {
    "2": ("credit", "accrual"),
    "3": ("debit", "redemption"),
    "5": ("credit", "manual_credit"),
    "6": ("debit", "manual_debit"),
    "7": ("expiry", "expiry"),
}
EXCLUDED_TYPES = {"8", "9", "10", "11"}
MONTHS = "января февраля марта апреля мая июня июля августа сентября октября ноября декабря".split()
REFERENCE_KEYS = {
    "program_id": "programId",
    "visit_id": "visitId",
    "item_id": "itemId",
    "item_type_id": "itemTypeId",
    "item_record_id": "itemRecordId",
    "goods_transaction_id": "goodsTransactionId",
    "services_transaction_id": "servicesTransactionId",
    "original_transaction_id": "originalOperationId",
}
SAFE_MINOR = 10**15 - 1


@dataclass(frozen=True, order=True)
class SourceClientKey:
    branch_id: str
    client_id: str


@dataclass(frozen=True)
class SourceCard:
    card_id: str
    card_type_id: str
    name: str
    number: str
    closing_minor: int
    created_local: str


@dataclass(frozen=True)
class SourceEntry:
    source_reference: str
    card_id: str
    source_type: str
    kind: str
    amount_minor: int
    effective_at: datetime
    status_id: str
    references: dict[str, str]
    is_discount: bool
    is_loyalty_withdraw: bool


@dataclass(frozen=True)
class ClientCardCapture:
    owner_key: SourceClientKey
    card_type_id: str
    balance_minor: int
    captured_at: datetime
    response_sha256: str
    card_number: str | None


@dataclass(frozen=True)
class BalanceAnchor:
    opening_minor: int
    opening_at: datetime
    closing_minor: int
    closing_at: datetime
    opening_evidence_sha256: str
    closing_evidence_sha256: str


@dataclass(frozen=True)
class CutoverCoverage:
    history_sha256: str
    complete_through: datetime


@dataclass(frozen=True)
class CardCheck:
    card: SourceCard | None
    entries: tuple[SourceEntry, ...]
    owner_keys: tuple[SourceClientKey, ...]
    visit_evidence: dict[SourceClientKey, tuple[str, ...]]
    anchor: BalanceAnchor | None
    balance_reconciled: bool
    blockers: tuple[str, ...]
    cutover: ClientCardCapture | None = None


@dataclass(frozen=True)
class Preflight:
    source_tenant: str
    cards: dict[str, CardCheck]
    summary: dict
    cutover_coverage: CutoverCoverage | None = None


def identifier(value, *, optional=False):
    if type(value) not in (int, str):
        raise ValueError("invalid_source_id")
    if value == 0 or value == "0":
        if optional:
            return None
    if re.fullmatch(r"[1-9][0-9]{0,18}", str(value)):
        return str(value)
    raise ValueError("invalid_source_id")


def timestamp(value):
    if not isinstance(value, str) or not re.fullmatch(
        r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})", value
    ):
        raise ValueError("invalid_source_timestamp")
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def format_timestamp(value):
    return value.isoformat(timespec="milliseconds" if value.microsecond else "seconds")


def local_creation(value):
    if not isinstance(value, str) or not (parts := re.fullmatch(
        r"(\d{1,2}) ([а-я]+) (\d{4}) в (\d{2}):(\d{2})", value
    )):
        raise ValueError("invalid_card_creation_date")
    day, month, year, hour, minute = parts.groups()
    return datetime(int(year), MONTHS.index(month) + 1, int(day),
                    int(hour), int(minute)).isoformat(timespec="minutes")


def phone(value):
    try:
        return normalize_phone(value)
    except ValueError:
        return None


def read_json(path):
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", encoding="utf-8") as stream:
        return json.load(stream, parse_float=Decimal)


def json_lines(path):
    with gzip.open(path, "rt", encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line, parse_float=Decimal)
            if not isinstance(row, dict):
                raise ValueError("invalid_source_row")
            yield row


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def evidence_file(index_path, filename, digest):
    if (not isinstance(filename, str) or not isinstance(digest, str)
            or not re.fullmatch(r"[a-f0-9]{64}", digest)):
        raise ValueError("invalid_evidence_reference")
    directory = index_path.resolve().parent
    path = (directory / filename).resolve()
    if Path(filename).is_absolute() or directory not in path.parents or sha256(path) != digest:
        raise ValueError("invalid_evidence_digest")
    return path


def read_card_types(source, tenant):
    directory = source / "data/network/loyalty-card-types"
    manifest = read_json(directory / "manifest.json")
    if manifest["state"] != "done" or manifest["route"] != f"chain/{tenant}/loyalty/card_types":
        raise ValueError("card_type_manifest_incomplete")
    types = {}
    for page in range(1, manifest["pages"] + 1):
        payload = read_json(directory / f"{page:06}.json.gz")
        if payload["success"] is not True:
            raise ValueError("card_types_not_successful")
        for row in payload["data"]:
            if identifier(row["salon_group_id"]) != tenant or row["title"] in types:
                raise ValueError("ambiguous_card_type")
            types[row["title"]] = identifier(row["id"])
    if len(types) != manifest["rows"]:
        raise ValueError("card_type_count_mismatch")
    return types


def read_cards(source, tenant, card_types, register_path):
    register = read_json(register_path)
    origin = urlparse(register["source"])
    if (tuple(register["headers"]) != HEADERS or origin.scheme != "https"
            or origin.netloc != "yclients.ru" or origin.path != f"/group_loyalty_cards/{tenant}"
            or len(register["rows"]) != register["total"]):
        raise ValueError("card_register_incomplete")
    if register_path == source / "loyalty-cards-register.json":
        normalized = list(json_lines(source / "tables/network/loyalty-cards.jsonl.gz"))
        if register["rows"] != normalized:
            raise ValueError("normalized_register_mismatch")
    cards, phones = {}, {}
    for row in register["rows"]:
        card_id, number, name, owner_phone, balance, created = row["values"]
        card_id = identifier(card_id)
        if (card_id in cards or name not in card_types
                or f"/group_loyalty_cards/show/{tenant}/{card_id}" not in row["links"]
                or not isinstance(number, str) or not re.fullmatch(r"[0-9]{1,80}", number)):
            raise ValueError("invalid_or_duplicate_card")
        closing = _minor(balance)
        if abs(closing) > SAFE_MINOR:
            raise ValueError("invalid_card_balance")
        cards[card_id] = SourceCard(card_id, card_types[name], name, number, closing, local_creation(created))
        phones[card_id] = phone(owner_phone)
    return cards, phones


def read_entries(source, tenant):
    manifest = read_json(source / "data/network/loyalty-transactions/manifest.json")
    if (manifest["state"] != "done" or
            manifest["route"] != f"chain/{tenant}/loyalty/transactions"):
        raise ValueError("history_manifest_incomplete")
    path = source / "tables/network/loyalty-transactions.jsonl.gz"
    coverage = read_json(source / "coverage.json")["network"]["loyalty-transactions"]
    if coverage["conflicting_duplicate_rows"] or coverage["recheck_errors"]:
        raise ValueError("history_coverage_conflict")
    lower = date.fromisoformat(manifest["query"]["created_after"])
    upper = date.fromisoformat(manifest["query"]["created_before"])
    entries, excluded, seen = {}, Counter(), set()
    for row in json_lines(path):
        source_id = identifier(row["id"])
        source_type = identifier(row["type_id"])
        if source_id in seen or identifier(row["salon_group_id"]) != tenant:
            raise ValueError("duplicate_or_foreign_operation")
        seen.add(source_id)
        if source_type in EXCLUDED_TYPES:
            excluded[source_type] += 1
            continue
        if source_type not in KINDS or identifier(row["type"]["id"]) != source_type:
            raise ValueError("unknown_bonus_operation_type")
        kind = KINDS[source_type][0]
        value = row["amount"]
        if isinstance(value, bool) or not isinstance(value, (int, Decimal)):
            raise ValueError("invalid_bonus_amount")
        amount = _minor(value)
        when = timestamp(row["created_date"])
        if (not 0 <= amount <= SAFE_MINOR or (amount == 0 and kind != "expiry")
                or type(row["is_discount"]) is not bool
                or type(row["is_loyalty_withdraw"]) is not bool
                or not lower <= when.date() <= upper):
            raise ValueError("inconsistent_bonus_operation")
        status = identifier(row["status_id"])
        refs = {}
        for key, label in REFERENCE_KEYS.items():
            if ref := identifier(row[key], optional=True):
                refs[label] = ref
        entries[source_id] = SourceEntry(
            source_id, identifier(row["card_id"]), source_type, kind,
            amount if kind == "credit" else -amount,
            when, status, refs, row["is_discount"], row["is_loyalty_withdraw"],
        )
    if len(seen) != coverage["rows"]:
        raise ValueError("history_count_mismatch")
    return entries, excluded, manifest, coverage, path


def read_owner_indexes(source, visits_of_interest, branches):
    client_phones, phone_clients, visit_clients = defaultdict(set), defaultdict(set), defaultdict(set)
    for branch in branches:
        directory = source / "tables" / branch
        for row in json_lines(directory / "client-register.jsonl.gz"):
            if normalized := phone(row.get("phone")):
                key = SourceClientKey(branch, identifier(row["id"]))
                client_phones[key].add(normalized)
                phone_clients[normalized].add(key)
        for row in json_lines(directory / "records.jsonl.gz"):
            visit_id = str(row["visit_id"])
            client = row.get("client")
            if visit_id not in visits_of_interest or not client or not client.get("id"):
                continue
            if identifier(row["company_id"]) != branch:
                raise ValueError("foreign_source_visit")
            key = SourceClientKey(branch, identifier(client["id"]))
            visit_clients[visit_id].add(key)
            if normalized := phone(client.get("phone")):
                client_phones[key].add(normalized)
    return client_phones, phone_clients, visit_clients


def read_anchors(path, tenant):
    """Read reviewed card snapshots with exact balances and offset timestamps.

    The index binds each card to two supplied evidence files; the person
    preparing it must verify that those files actually establish the snapshots.
    """
    packet = read_json(path)
    if packet["format"] != "yclients-bonus-balance-anchors-v1" or identifier(packet["sourceTenant"]) != tenant:
        raise ValueError("invalid_anchors_scope")
    result = {}
    for row in packet["cards"]:
        card_id = identifier(row["sourceCardId"])
        amounts = row["openingBalanceMinor"], row["closingBalanceMinor"]
        digests = row["openingEvidenceSha256"], row["closingEvidenceSha256"]
        opening, closing = timestamp(row["openingAt"]), timestamp(row["closingAt"])
        if (card_id in result or opening >= closing
                or any(type(n) is not int or abs(n) > SAFE_MINOR for n in amounts)
                or any(not isinstance(d, str) or not re.fullmatch(r"[a-f0-9]{64}", d) for d in digests)):
            raise ValueError("invalid_balance_anchors")
        evidence_file(path, row["openingEvidenceFile"], digests[0])
        evidence_file(path, row["closingEvidenceFile"], digests[1])
        result[card_id] = BalanceAnchor(amounts[0], opening, amounts[1], closing, *digests)
    return result


def read_client_card_captures(index_path, tenant, types, branches):
    """Read local proof files with exact route, branch-scoped client ID and body digest."""
    packet = read_json(index_path)
    if (packet["format"] != "yclients-client-card-captures-v1"
            or identifier(packet["sourceTenant"]) != tenant):
        raise ValueError("invalid_client_card_capture_scope")
    captures, counts, seen = defaultdict(list), Counter(), set()
    if not isinstance(packet["captures"], list) or len(packet["captures"]) > 100_000:
        raise ValueError("invalid_client_card_capture_count")
    for item in packet["captures"]:
        branch_id, client_id = identifier(item["branchSourceId"]), identifier(item["clientSourceId"])
        if (branch_id not in branches or
                item["route"] != f"/api/v1/loyalty/client_cards/{client_id}"):
            raise ValueError("invalid_client_card_capture_route")
        captured_at = timestamp(item["capturedAt"])
        digest = item["responseSha256"]
        path = evidence_file(index_path, item["responseFile"], digest)
        if (client_id, digest) in seen:
            raise ValueError("invalid_client_card_capture_digest")
        seen.add((client_id, digest))
        raw = read_json(path)
        if isinstance(raw, dict) and "success" in raw:
            if raw["success"] is not True:
                raise ValueError("invalid_client_card_capture_response")
            data = raw["data"]
        else:
            data = raw
        if isinstance(data, dict):
            data = [data]
        if not isinstance(data, list):
            raise ValueError("invalid_client_card_capture_data")
        card_ids = set()
        for row in data:
            if identifier(row["salon_group_id"]) != tenant:
                counts["other_network_cards"] += 1
                continue
            card_id, card_type = identifier(row["id"]), identifier(row["type_id"])
            if card_id in card_ids or card_type not in types.values():
                raise ValueError("invalid_client_card_capture_card")
            card_ids.add(card_id)
            balance = _minor(row["balance"])
            if abs(balance) > SAFE_MINOR:
                raise ValueError("invalid_client_card_capture_balance")
            number = str(row["number"]) if "number" in row else None
            if number is not None and not re.fullmatch(r"[0-9]{1,80}", number):
                raise ValueError("invalid_client_card_capture_number")
            captures[card_id].append(ClientCardCapture(
                SourceClientKey(branch_id, client_id), card_type, balance, captured_at, digest, number
            ))
            for program in row.get("programs", []):
                counts["program_rows"] += 1
                counts["program_rows_with_rules"] += bool(program.get("rules"))
        counts["responses"] += 1
    counts["cards"] = len(captures)
    return captures, counts


def read_cutover_coverage(path, tenant, history_hash, lower, upper):
    """A reviewed export statement binds the actual history bytes to a cutoff."""
    proof = read_json(path)
    through = timestamp(proof["completeThrough"])
    if (proof["format"] != "yclients-bonus-history-coverage-v1"
            or identifier(proof["sourceTenant"]) != tenant or proof["historySha256"] != history_hash
            or proof["complete"] is not True or not lower <= through.date() <= upper):
        raise ValueError("invalid_cutover_coverage")
    return CutoverCoverage(history_hash, through)


def check_cutover(card, card_phone, captures, visit_keys, phone_keys, history, coverage):
    if not captures:
        return None, "missing_direct_client_card_capture"
    latest_at = max(capture.captured_at for capture in captures)
    latest = [capture for capture in captures if capture.captured_at == latest_at]
    if any(capture.card_type_id != card.card_type_id for capture in latest):
        return None, "client_card_type_conflict"
    if any(capture.card_number is None or int(capture.card_number) != int(card.number)
           for capture in latest):
        return None, "client_card_number_conflict_or_absent"
    if len({capture.balance_minor for capture in latest}) != 1:
        return None, "conflicting_direct_card_balances"
    candidate = min(latest, key=lambda capture: (capture.owner_key, capture.response_sha256))
    if not card_phone or any(
        capture.owner_key not in visit_keys and phone_keys != {capture.owner_key}
        for capture in latest
    ):
        return None, "uncorroborated_cutover_owner"
    if candidate.captured_at > coverage.complete_through:
        return None, "cutover_after_history_coverage"
    if any(entry.effective_at > candidate.captured_at for entry in history):
        return None, "entries_after_cutover"
    return candidate, None


def preflight(source_dir, *, register_path=None, anchors_path=None, captures_path=None,
              cutover_coverage_path=None, branches=BRANCHES):
    if cutover_coverage_path and (anchors_path or not captures_path):
        raise ValueError("cutover_requires_direct_captures_without_anchors")
    source = Path(source_dir)
    register_path = Path(register_path) if register_path else source / "loyalty-cards-register.json"
    tenant = identifier(read_json(source / "s3-export-manifest.json")["source_network_id"])
    types = read_card_types(source, tenant)
    cards, phones = read_cards(source, tenant, types, register_path)
    entries, excluded, manifest, coverage, entry_path = read_entries(source, tenant)
    anchors = read_anchors(Path(anchors_path), tenant) if anchors_path else {}
    captures, capture_counts = (
        read_client_card_captures(Path(captures_path), tenant, types, branches)
        if captures_path else ({}, {})
    )
    lower = date.fromisoformat(manifest["query"]["created_after"])
    upper = date.fromisoformat(manifest["query"]["created_before"])
    entry_hash = sha256(entry_path)
    cutover_coverage = (
        read_cutover_coverage(Path(cutover_coverage_path), tenant, entry_hash, lower, upper)
        if cutover_coverage_path else None
    )
    history = defaultdict(list)
    original_refs = Counter()
    for entry in entries.values():
        history[entry.card_id].append(entry)
        if not (ref := entry.references.get("originalOperationId")):
            if entry.kind == "expiry":
                original_refs["expiry_reference_absent"] += 1
            continue
        original = entries.get(ref)
        if not original:
            original_refs["original_not_in_export"] += 1
        elif original.card_id != entry.card_id:
            original_refs["original_other_card"] += 1
        elif original.effective_at > entry.effective_at:
            original_refs["original_after_entry"] += 1
        else:
            original_refs["original_same_card"] += 1
    client_phones, phone_clients, visit_clients = read_owner_indexes(
        source,
        {entry.references["visitId"] for entry in entries.values() if "visitId" in entry.references},
        branches,
    )
    checks, blockers, identity, balance = {}, Counter(), Counter(), Counter()
    for card_id in sorted(set(cards) | set(history) | set(anchors) | set(captures), key=int):
        card, anchor = cards.get(card_id), anchors.get(card_id)
        ordered = tuple(sorted(history.get(card_id, []), key=lambda e: (e.effective_at, int(e.source_reference))))
        missing, visit_evidence = [], defaultdict(set)
        for entry in ordered:
            if visit := entry.references.get("visitId"):
                for key in visit_clients.get(visit, ()):
                    visit_evidence[key].add(visit)
            if entry.status_id != "1" and "unknown_operation_status" not in missing:
                missing.append("unknown_operation_status")
            ref = entry.references.get("originalOperationId")
            if ref and (original := entries.get(ref)) and (
                original.card_id != card_id or original.effective_at > entry.effective_at
            ) and "conflicting_original_operation" not in missing:
                missing.append("conflicting_original_operation")
        owner_keys = tuple(sorted(visit_evidence))
        if owner_keys:
            identity["history_cards_with_visit_evidence"] += 1
            identity["visit_evidence_single_key" if len(owner_keys) == 1 else "visit_evidence_multiple_keys"] += 1
            known_phones = set().union(*(client_phones[key] for key in owner_keys))
            if len(known_phones) > 1:
                identity["conflicting_visit_phones"] += 1
        else:
            known_phones = set()
        current_captures = captures.get(card_id, ())
        if not card:
            missing.append("missing_card_register")
            owner_keys = ()
        else:
            owner_phone = phones[card_id]
            count = len(phone_clients.get(owner_phone, ()))
            identity["register_phone_no_key" if not count else "register_phone_one_key" if count == 1
                     else "register_phone_multiple_keys"] += 1
            if any(capture.card_type_id != card.card_type_id for capture in current_captures):
                missing.append("client_card_type_conflict")
                owner_keys = ()
            elif current_captures:
                direct_keys = {capture.owner_key for capture in current_captures}
                if owner_phone and any(
                    client_phones[key] and client_phones[key] != {owner_phone}
                    for key in direct_keys | set(owner_keys)
                ):
                    missing.append("conflicting_client_card_owner")
                    owner_keys = ()
                else:
                    identity["register_owner_with_direct_client_card_capture"] += 1
                    owner_keys = tuple(sorted(direct_keys | set(owner_keys)))
            elif not owner_keys:
                missing.append("missing_visit_owner_evidence")
            elif not owner_phone or known_phones != {owner_phone} or any(
                client_phones[key] != {owner_phone} for key in owner_keys
            ):
                identity["register_visit_phone_unconfirmed_or_conflicting"] += 1
                missing.append("unconfirmed_visit_owner")
                owner_keys = ()
            else:
                identity["register_visit_phone_confirmed"] += 1
            net = sum(entry.amount_minor for entry in ordered if entry.status_id == "1")
            balance["zero_opening_would_match" if net == card.closing_minor else "zero_opening_would_not_match"] += 1
        if len(owner_keys) > 16 or len(ordered) > 1000:
            missing.append("packet_size_limit")
        balanced = False
        cutover = None
        if cutover_coverage:
            if card and owner_keys:
                cutover, issue = check_cutover(
                    card, phones[card_id], current_captures, visit_evidence,
                    phone_clients.get(phones[card_id], set()), ordered, cutover_coverage,
                )
                if issue:
                    missing.append(issue)
            if cutover and not missing:
                net = sum(entry.amount_minor for entry in ordered)
                balance["cutover_history_matches" if net == cutover.balance_minor else "cutover_difference_required"] += 1
        elif not anchor:
            missing.append("missing_verified_opening_and_closing_anchors")
        elif not card or anchor.closing_minor != card.closing_minor:
            missing.append("closing_anchor_register_mismatch")
        elif not lower <= anchor.opening_at.date() <= anchor.closing_at.date() <= upper:
            missing.append("balance_window_outside_export")
        elif current_captures and not any(
            capture.captured_at == anchor.closing_at and capture.response_sha256 == anchor.closing_evidence_sha256
            and capture.balance_minor == anchor.closing_minor for capture in current_captures
        ):
            missing.append("client_card_closing_evidence_mismatch")
        elif any(not anchor.opening_at < entry.effective_at <= anchor.closing_at for entry in ordered):
            missing.append("entry_outside_balance_window")
        elif "unknown_operation_status" in missing:
            missing.append("balance_status_unverified")
        elif anchor.opening_minor + sum(entry.amount_minor for entry in ordered) != anchor.closing_minor:
            missing.append("balance_mismatch")
        else:
            balanced = True
            balance["reconciled"] += 1
        blockers.update(missing)
        checks[card_id] = CardCheck(
            card, ordered, owner_keys,
            {key: tuple(sorted(values, key=int)) for key, values in visit_evidence.items()},
            anchor, balanced, tuple(missing), cutover,
        )
    summary = {
        "format": "yclients-bonus-preflight-v1",
        "source_tenant": tenant,
        "provenance": {
            "register_sha256": sha256(register_path),
            "transactions_sha256": entry_hash,
            "transaction_route": manifest["route"],
            "transaction_date_filter": {"created_after": lower.isoformat(), "created_before": upper.isoformat()},
            "pagination_duplicates_recovered": coverage["recovered_on_recheck"],
        },
        "counts": {
            "all_operations": len(entries) + sum(excluded.values()),
            "bonus_operations": len(entries),
            "zero_bonus_operations": sum(not entry.amount_minor for entry in entries.values()),
            "distinct_history_cards": len(history),
            "register_cards": len(cards),
            "register_history_operations": sum(len(history[card_id]) for card_id in cards),
            "negative_reported_balances": sum(card.closing_minor < 0 for card in cards.values()),
            "blocked_cards": sum(bool(check.blockers) for check in checks.values()),
            "packet_candidates": sum(not check.blockers for check in checks.values()),
        },
        "bonus_types": dict(Counter(entry.source_type for entry in entries.values())),
        "bonus_statuses": dict(Counter(entry.status_id for entry in entries.values())),
        "programs": dict(Counter(entry.references.get("programId", "none") for entry in entries.values())),
        "excluded_types": dict(excluded),
        "original_references": dict(original_refs),
        "identity": dict(identity),
        "client_card_captures": dict(capture_counts),
        "balance": {"reconciled": balance["reconciled"], **dict(balance)},
        "blocked_by_cause": dict(blockers),
    }
    return Preflight(tenant, checks, summary, cutover_coverage)


def source_packet_rows(result):
    """Private candidate rows. Native import still verifies canonical CRM owners."""
    for check in result.cards.values():
        if check.blockers:
            continue
        card, anchor = check.card, check.anchor
        branches_by_visit = defaultdict(set)
        for key, visits in check.visit_evidence.items():
            for visit in visits:
                branches_by_visit[visit].add(key.branch_id)
        entries = []
        for entry in check.entries:
            source_payload = {
                **entry.references,
                "typeId": entry.source_type,
                "operationStatus": entry.status_id,
                "isDiscount": entry.is_discount,
                "isLoyaltyWithdraw": entry.is_loyalty_withdraw,
            }
            branches = branches_by_visit.get(entry.references.get("visitId"), ())
            if len(branches) == 1:
                source_payload["branchSourceId"] = next(iter(branches))
            entries.append({
                "sourceReference": entry.source_reference,
                "sourceType": KINDS[entry.source_type][1],
                "kind": entry.kind,
                "amountMinor": str(entry.amount_minor),
                "effectiveAt": format_timestamp(entry.effective_at),
                "sourcePayload": source_payload,
            })
        if check.cutover:
            evidence = result.cutover_coverage
            cutover = check.cutover
            reported_minor = cutover.balance_minor
            opening = {}
            balance_payload = {
                "balanceMethod": "cutover_reconciliation",
                "balanceCapturedAt": format_timestamp(cutover.captured_at),
                "closingEvidence": cutover.response_sha256,
                "historyEvidence": evidence.history_sha256,
                "historyCompleteThrough": format_timestamp(evidence.complete_through),
            }
        else:
            reported_minor = card.closing_minor
            opening = {"openingBalanceMinor": str(anchor.opening_minor)}
            balance_payload = {
                "balanceCapturedAt": format_timestamp(anchor.closing_at),
                "openingCapturedAt": format_timestamp(anchor.opening_at),
                "openingEvidence": anchor.opening_evidence_sha256,
                "closingEvidence": anchor.closing_evidence_sha256,
            }
        yield {
            "module": "yclients_bonus_cards",
            "externalId": card.card_id,
            "data": {
                "cardTypeId": card.card_type_id,
                "name": card.name,
                "ownerKeys": [
                    {"branchSourceId": key.branch_id, "clientSourceId": key.client_id}
                    for key in check.owner_keys
                ],
                **opening,
                "reportedBalanceMinor": str(reported_minor),
                "sourcePayload": {
                    "cardNumber": card.number,
                    "createdLocal": card.created_local,
                    **balance_payload,
                },
                "entries": entries,
            },
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source_dir", type=Path)
    parser.add_argument("--register", type=Path, help="alternative complete card-register JSON capture")
    parser.add_argument("--anchors", type=Path, help="independently verified balance evidence")
    parser.add_argument("--client-card-captures", type=Path, help="index of private client_cards GET captures")
    parser.add_argument("--cutover-coverage", type=Path, help="reviewed history coverage for explicit cutover mode")
    parser.add_argument("--write-candidates", type=Path, help="new private file for import candidate rows")
    parser.add_argument("--packet-offset", type=int, default=0)
    parser.add_argument("--packet-limit", type=int, default=100)
    args = parser.parse_args()
    if args.packet_offset < 0 or not 1 <= args.packet_limit <= 100:
        parser.error("packet offset must be nonnegative and limit from 1 to 100")
    try:
        result = preflight(
            args.source_dir, register_path=args.register,
            anchors_path=args.anchors, captures_path=args.client_card_captures,
            cutover_coverage_path=args.cutover_coverage,
        )
        if args.write_candidates:
            rows = list(source_packet_rows(result))[args.packet_offset:args.packet_offset + args.packet_limit]
            if not rows:
                raise ValueError("no_safe_candidates")
            payload = json.dumps(rows, ensure_ascii=False, separators=(",", ":")) + "\n"
            if len(payload.encode()) > 1024 * 1024:
                raise ValueError("packet_over_attachment_limit")
            descriptor = os.open(args.write_candidates, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as output:
                output.write(payload)
    except (ValueError, TypeError, KeyError, ArithmeticError, AttributeError, OSError):
        print("Preflight stopped: the source files, shape or coverage could not be verified.", file=sys.stderr)
        return 1
    print(json.dumps(result.summary, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
