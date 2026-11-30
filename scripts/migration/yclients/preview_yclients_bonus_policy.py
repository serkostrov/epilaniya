#!/usr/bin/env python3
"""Build a private, offline preview of version 1 of the two YCLIENTS policies."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.preflight_yclients_bonus import BRANCHES


TENANT = "624783"
CARD_TYPES = {
    "35906": ("БОНУСНЫЙ СЧЕТ", "custom_allowed"),
    "35903": ("КЛУБНАЯ КАРТА", "any_allowed"),
}
PROGRAM = {
    "sourceProgramId": "68684",
    "basis": "paid_eligible_services",
    "lotExpiresAfterMonths": 6,
    "tiers": [
        {"minimumPaidMinor": "100", "rateBps": 400},
        {"minimumPaidMinor": "300000", "rateBps": 800},
    ],
}
OWNER_ROLES = {"owner", "epilaniya-owner", "epilaniya_owner"}


def record_id(value):
    return (
        isinstance(value, str)
        and re.fullmatch(r"[1-9][0-9]{0,18}", value)
        and int(value) <= 9223372036854775807
    )


def effective_at(value):
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(Z|[+-][0-9]{2}:[0-9]{2})", value):
        raise ValueError("Укажите дату и время действия с часовым поясом")
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc).isoformat()


def verify_scope(readback, network_id):
    if not record_id(network_id):
        raise ValueError("Некорректный ID сети")
    actor = readback["actor"]
    owner = actor.get("superuser") is True or (
        actor.get("access", {}).get("allBranches") is True
        and any(role in OWNER_ROLES for role in actor.get("roles", []))
    )
    if actor.get("networkId") != network_id or not record_id(actor.get("id")) or not owner:
        raise ValueError("Нужна выгрузка области доступа владельца всей сети")
    branch_map = {}
    for source_id in BRANCHES:
        matches = [row for row in readback["branches"] if row.get("code") == f"YC-{source_id}"]
        if len(matches) != 1:
            raise ValueError("Отсутствует однозначное сопоставление филиала по коду YC")
        branch = matches[0]
        if (
            branch.get("network_id") != network_id or branch.get("active") is not True
            or not record_id(branch.get("recordID"))
        ):
            raise ValueError("Филиал неактивен или относится к другой сети")
        branch_map[source_id] = branch["recordID"]
    if len(set(branch_map.values())) != len(BRANCHES):
        raise ValueError("Разным исходным филиалам соответствует один филиал CRM")
    return branch_map


def source_evidence(source):
    hashes = {}

    def read_archive(filename):
        raw = (source / filename).read_bytes()
        hashes[filename] = hashlib.sha256(raw).hexdigest()
        return json.loads(gzip.decompress(raw))["data"]

    card_file = "data/network/loyalty-card-types/000001.json.gz"
    rows = read_archive(card_file)
    cards = {
        str(row["id"]): (row["title"], row["good_item_type"])
        for row in rows
        if str(row["salon_group_id"]) == TENANT and row["service_item_type"] == "any_allowed"
    }
    if len(rows) != len(CARD_TYPES) or cards != CARD_TYPES:
        raise ValueError("Настройки типов карт в архиве отличаются от проверенных")
    for source_id in BRANCHES:
        program_file = f"data/{source_id}/loyalty-programs/000001.json.gz"
        rows = read_archive(program_file)
        programs = [
            row for row in rows
            if str(row["id"]) == PROGRAM["sourceProgramId"] and str(row["group_id"]) == TENANT
            and row["type"] == "cashback_paid_visits"
            and row["service_item_type"] == "any_allowed" and row["good_item_type"] == "not_allowed"
            and row["visit_multiplicity"] == 1 and row["params_source_type"] == "loyalty_card"
            and row["expiration_timeout"] == PROGRAM["lotExpiresAfterMonths"]
            and row["expiration_timeout_unit"] == "month"
        ]
        if len(programs) != 1:
            raise ValueError("Условия начисления в архиве отличаются от проверенных")
    return hashes


def build_packet(readback_file, source, network_id, date, catalog_file):
    readback_bytes = readback_file.read_bytes()
    readback = json.loads(readback_bytes)
    branch_map = verify_scope(readback, network_id)
    evidence = source_evidence(source)
    catalog_bytes = catalog_file.read_bytes()
    catalog = json.loads(catalog_bytes)
    if set(catalog) != set(branch_map):
        raise ValueError("Нужен сверенный список товаров для каждого филиала")
    retail_ids = []
    for source_branch, branch_id in branch_map.items():
        rows = catalog[source_branch]
        if not isinstance(rows, list) or not rows:
            raise ValueError("Список разрешённых товаров филиала пуст")
        source_ids = set()
        for row in rows:
            if (
                set(row) != {"branchId", "sourceGoodId", "retailItemId"}
                or row["branchId"] != branch_id
                or not record_id(row["sourceGoodId"])
                or not record_id(row["retailItemId"])
                or row["sourceGoodId"] in source_ids
            ):
                raise ValueError("Некорректное сопоставление товара")
            source_ids.add(row["sourceGoodId"])
            retail_ids.append(row["retailItemId"])
    if len(set(retail_ids)) != len(retail_ids):
        raise ValueError("Разные исходные товары сопоставлены одной записи CRM")
    common = {
        "network_id": network_id,
        "version": 1,
        "source_system": "yclients",
        "source_tenant": TENANT,
        "effective_at": effective_at(date),
        "enabled": True,
        "branch_ids": list(branch_map.values()),
        "redemption_services": "all",
    }
    policies = [
        {
            **common,
            "card_type_id": card_id,
            "source_type_id": card_id,
            "name": name,
            "auto_issue": card_id == "35906",
            "card_inactive_days": 365 if card_id == "35906" else None,
            "redemption_goods": "selected" if card_id == "35906" else "all",
            "redemption_catalog": {"retail": sorted(retail_ids, key=int)} if card_id == "35906" else {},
            "redemption_max_bps": 10000 if card_id == "35906" else None,
            "accrual_program": PROGRAM if card_id == "35906" else None,
        }
        for card_id, (name, _) in CARD_TYPES.items()
    ]
    return {
        "format": "epilaniya.yclients-bonus-policy-preview.v1",
        "branchMapping": branch_map,
        "crmScopeSha256": hashlib.sha256(readback_bytes).hexdigest(),
        "sourceArchiveSha256": evidence,
        "verifiedSettingsPages": {
            "35906": f"/group_loyalty_card_types/edit/{TENANT}/35906",
            "35903": f"/group_loyalty_card_types/edit/{TENANT}/35903",
            "68684": f"/group_loyalty_programs/edit/{TENANT}/68684",
        },
        "redemptionCatalogSha256": hashlib.sha256(catalog_bytes).hexdigest(),
        "policies": policies,
    }


def main():
    parser = argparse.ArgumentParser(
        description="Предпросмотр политик бонусов YCLIENTS. Команд записи в CRM нет."
    )
    parser.add_argument("--source-dir", type=Path, required=True)
    parser.add_argument("--crm-readback", type=Path, required=True, help="JSON с actor и branches")
    parser.add_argument("--redemption-catalog", type=Path, required=True,
                        help="Сверенный JSON с идентификаторами товаров по исходным филиалам")
    parser.add_argument("--network-id", required=True)
    parser.add_argument("--effective-at", required=True, help="ISO 8601 с часовым поясом")
    parser.add_argument("--expect-sha256")
    parser.add_argument("--output", type=Path, help="Новый приватный JSON после проверки SHA-256")
    args = parser.parse_args()
    try:
        packet = build_packet(args.crm_readback, args.source_dir, args.network_id, args.effective_at, args.redemption_catalog)
        payload = (json.dumps(packet, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode()
        digest = hashlib.sha256(payload).hexdigest()
        if args.expect_sha256 is not None and args.expect_sha256 != digest:
            raise ValueError("SHA-256 предпросмотра не совпадает")
        if args.output:
            if args.expect_sha256 is None:
                raise ValueError("Для записи файла нужен SHA-256 предпросмотра")
            descriptor = os.open(args.output, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(descriptor, "wb") as output:
                output.write(payload)
    except (OSError, EOFError, AttributeError, KeyError, TypeError, ValueError):
        print("Не удалось подтвердить область, исходные условия или хеш предпросмотра.", file=sys.stderr)
        return 1
    print(json.dumps({"sha256": digest, "policies": len(packet["policies"]), "branches": len(BRANCHES)}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
