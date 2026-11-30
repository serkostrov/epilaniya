#!/usr/bin/env python3
"""Prepare, preview, and safely provision 15 YCLIENTS finance categories.

Source XLS files and their SHA-256 values are pinned. The plan contains only
category names and aggregated sign evidence. No source-row PII is exported.
Apply is constrained to the isolated local migration network; production host
paths are rejected. Category records are configuration only and create no money.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from typing import Any

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from scripts.config.common import config, read_json
from scripts.migration.yclients.stage_legacy_xls import _load_sheet, parse_finance
from scripts.migration.yclients.live_catalog import backup
from scripts.migration.yclients.run_yclients_products import verify_backup

NETWORK = "515236727552475137"
NETWORK_CODE = "EPILANIYA_MIGRATION_20260925"
NETWORK_NAME = "Эпилания"
NETWORK_TIMEZONE = "Europe/Volgograd"
FORMAT = "epilaniya.yclients-finance-categories.v1"
STATE = ROOT / ".runtime/yclients-finance-categories/ledger.json"
MAX_PAGE = 500

BRANCH_SOURCE_SHA256 = {
    "1039752": "abb29596a20deadd661670fcf6e25eecf8c839e1426b2611a0ec3d77a811b8fe",
    "641454": "76acbcb0432d7664b187214c182190e84095d6e85b55fec8212346f613cdd511",
    "705004": "69029ae53256e467c2d73a481019fb21df207059430657042ffc1ec3f9df78eb",
    "710247": "6c8b30815cea9fff54d0cba2f9323eeecd8d8db24b209b89224e65995f864386",
}

# Explicit keys keep codes stable when source ordering or workbook order changes.
CATEGORY_CODES = {
    "Закупка материалов": "YC_FINANCE_EXPENSE_MATERIALS_PURCHASE",
    "Закупка товаров": "YC_FINANCE_EXPENSE_GOODS_PURCHASE",
    "Зарплата персонала": "YC_FINANCE_EXPENSE_STAFF_PAYROLL",
    "Комиссия за эквайринг": "YC_FINANCE_EXPENSE_ACQUIRING_FEE",
    "Налоги и сборы": "YC_FINANCE_EXPENSE_TAXES_FEES",
    "Оказание услуг": "YC_FINANCE_INCOME_SERVICES",
    "Перевод средств": "YC_FINANCE_TRANSFER_FUNDS",
    "Пополнение счета": "YC_FINANCE_INCOME_ACCOUNT_TOP_UP",
    "Программы": "YC_FINANCE_EXPENSE_SOFTWARE",
    "Продажа абонементов": "YC_FINANCE_INCOME_PACKAGES",
    "Продажа сертификатов": "YC_FINANCE_INCOME_CERTIFICATES",
    "Продажа товаров": "YC_FINANCE_INCOME_GOODS",
    "Прочие доходы": "YC_FINANCE_INCOME_OTHER",
    "Прочие расходы": "YC_FINANCE_EXPENSE_OTHER",
    "аренда терминал": "YC_FINANCE_EXPENSE_TERMINAL_RENTAL",
}
TENANTS = set(BRANCH_SOURCE_SHA256)
SOURCE_SUMMARIES = {
    "1039752": {"rowCount": 2331, "signedTotalMinor": "527434418"},
    "641454": {"rowCount": 14253, "signedTotalMinor": "2756455543"},
    "705004": {"rowCount": 9384, "signedTotalMinor": "1969384812"},
    "710247": {"rowCount": 15054, "signedTotalMinor": "3444477826"},
}
CATEGORY_EVIDENCE = {
    "Закупка материалов": (0, 61), "Закупка товаров": (0, 8),
    "Зарплата персонала": (0, 199), "Комиссия за эквайринг": (0, 19),
    "Налоги и сборы": (0, 3), "Оказание услуг": (24359, 0),
    "Перевод средств": (1, 1), "Пополнение счета": (7706, 0),
    "Программы": (0, 1), "Продажа абонементов": (8296, 0),
    "Продажа сертификатов": (134, 0), "Продажа товаров": (188, 0),
    "Прочие доходы": (27, 0), "Прочие расходы": (0, 17),
    "аренда терминал": (0, 2),
}
CATEGORY_KINDS = {name: ("transfer" if name == "Перевод средств" else
                         "income" if positive else "expense")
                  for name, (positive, negative) in CATEGORY_EVIDENCE.items()}


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _canonical(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def _assignment(raw: str) -> tuple[str, Path]:
    tenant, sep, path = raw.partition("=")
    if not sep or not path:
        raise ValueError("SOURCE_ARGUMENT_MUST_BE_TENANT_EQUALS_PATH")
    return tenant, Path(path)


def _read_pinned_source(tenant: str, path: Path) -> tuple[str, list[dict[str, Any]], int]:
    if tenant not in BRANCH_SOURCE_SHA256:
        raise ValueError("SOURCE_TENANT_UNKNOWN")
    if path.suffix.lower() != ".xls" or not path.is_file() or path.stat().st_size > 32 * 1024 * 1024:
        raise ValueError("SOURCE_XLS_INVALID")
    source_sha = _sha(path.read_bytes())
    if source_sha != BRANCH_SOURCE_SHA256[tenant]:
        raise ValueError("SOURCE_XLS_SHA_MISMATCH")
    operations, source_total = parse_finance(_load_sheet(path, "finance"), source_sha)
    return source_sha, operations, source_total


def _items_from_sign_counts(sign_counts: dict[str, Counter[str]]) -> list[dict[str, Any]]:
    if set(sign_counts) != set(CATEGORY_CODES):
        raise ValueError("SOURCE_PURPOSE_INVENTORY_CHANGED")
    items = []
    for name, code in sorted(CATEGORY_CODES.items(), key=lambda item: item[1]):
        signs = sign_counts[name]
        if signs["zeroRows"]:
            raise ValueError("ZERO_AMOUNT_CATEGORY_ROW_PRESENT")
        if name == "Перевод средств":
            if not signs["positiveRows"] or not signs["negativeRows"]:
                raise ValueError("TRANSFER_SIGN_EVIDENCE_MISSING")
            kind = "transfer"
        else:
            if signs["positiveRows"] and signs["negativeRows"]:
                raise ValueError("MIXED_CATEGORY_SIGN_REQUIRES_REVIEW")
            if bool(signs["positiveRows"]) == bool(signs["negativeRows"]):
                raise ValueError("CATEGORY_SIGN_EVIDENCE_MISSING")
            kind = "income" if signs["positiveRows"] else "expense"
        items.append({"code": code, "name": name, "kind": kind,
                      "requires_channel": False,
                      "is_payroll": name == "Зарплата персонала", "active": True})
    if len({item["code"] for item in items}) != 15 or len({item["name"] for item in items}) != 15:
        raise ValueError("CATEGORY_IDENTITY_NOT_UNIQUE")
    return items


def build_plan(sources: list[tuple[str, Path]]) -> dict[str, Any]:
    if len(sources) != 4 or {tenant for tenant, _ in sources} != TENANTS:
        raise ValueError("EXACT_FOUR_PINNED_BRANCH_SOURCES_REQUIRED")
    aggregates: dict[str, Counter[str]] = {}
    source_manifest = []
    for tenant, path in sorted(sources):
        source_sha, operations, source_total = _read_pinned_source(tenant, path)
        source_manifest.append({"sourceTenant": tenant, "sha256": source_sha,
                                "rowCount": len(operations), "signedTotalMinor": str(source_total)})
        if source_manifest[-1] != {"sourceTenant": tenant, "sha256": BRANCH_SOURCE_SHA256[tenant],
                                   **SOURCE_SUMMARIES[tenant]}:
            raise ValueError("PINNED_SOURCE_SUMMARY_CHANGED")
        for op in operations:
            purpose = op["fields"].get("purpose")
            if not isinstance(purpose, str) or not purpose:
                raise ValueError("SOURCE_PURPOSE_MISSING")
            amount = op["amountMinor"]
            sign = "positive" if amount > 0 else "negative" if amount < 0 else "zero"
            totals = aggregates.setdefault(purpose, Counter())
            totals[sign + "Rows"] += 1
    items = _items_from_sign_counts(aggregates)
    evidence = {name: {"positiveRows": aggregates[name]["positiveRows"],
                       "negativeRows": aggregates[name]["negativeRows"],
                       "zeroRows": aggregates[name]["zeroRows"]}
                for name in sorted(aggregates)}
    if evidence != {name: {"positiveRows": pos, "negativeRows": neg, "zeroRows": 0}
                    for name, (pos, neg) in CATEGORY_EVIDENCE.items()}:
        raise ValueError("PINNED_CATEGORY_SIGN_EVIDENCE_CHANGED")
    plan = {"format": FORMAT, "networkId": NETWORK, "networkCode": NETWORK_CODE,
            "sourceFiles": source_manifest, "categoryEvidence": evidence, "items": items}
    plan["planSha256"] = _sha(_canonical(plan))
    return plan


def validate_plan(plan: dict[str, Any]) -> list[dict[str, Any]]:
    if not isinstance(plan, dict) or plan.get("format") != FORMAT or plan.get("networkId") != NETWORK or plan.get("networkCode") != NETWORK_CODE:
        raise ValueError("CATEGORY_PLAN_CONTEXT_INVALID")
    expected_hash = plan.get("planSha256")
    unsigned = {key: value for key, value in plan.items() if key != "planSha256"}
    if not isinstance(expected_hash, str) or _sha(_canonical(unsigned)) != expected_hash:
        raise ValueError("CATEGORY_PLAN_HASH_INVALID")
    sources = plan.get("sourceFiles")
    if not isinstance(sources, list) or len(sources) != 4:
        raise ValueError("CATEGORY_PLAN_SOURCES_INVALID")
    seen_tenants = set()
    for source in sources:
        if not isinstance(source, dict):
            raise ValueError("CATEGORY_PLAN_SOURCE_INVALID")
        tenant = source.get("sourceTenant")
        if not isinstance(tenant, str) or tenant not in TENANTS or tenant in seen_tenants or source.get("sha256") != BRANCH_SOURCE_SHA256[tenant]:
            raise ValueError("CATEGORY_PLAN_SOURCE_INVALID")
        if not isinstance(source.get("rowCount"), int) or source["rowCount"] <= 0:
            raise ValueError("CATEGORY_PLAN_SOURCE_INVALID")
        if not re.fullmatch(r"-?\d+", str(source.get("signedTotalMinor", ""))):
            raise ValueError("CATEGORY_PLAN_SOURCE_INVALID")
        if {key: source.get(key) for key in ("rowCount", "signedTotalMinor")} != SOURCE_SUMMARIES[tenant]:
            raise ValueError("CATEGORY_PLAN_SOURCE_SUMMARY_INVALID")
        seen_tenants.add(tenant)
    if seen_tenants != TENANTS:
        raise ValueError("CATEGORY_PLAN_SOURCES_INVALID")
    expected_evidence = {name: {"positiveRows": pos, "negativeRows": neg, "zeroRows": 0}
                         for name, (pos, neg) in CATEGORY_EVIDENCE.items()}
    if plan.get("categoryEvidence") != expected_evidence:
        raise ValueError("CATEGORY_PLAN_SIGN_EVIDENCE_INVALID")
    items = plan.get("items")
    if not isinstance(items, list) or len(items) != len(CATEGORY_CODES):
        raise ValueError("CATEGORY_PLAN_ITEMS_INVALID")
    seen_codes, seen_names = set(), set()
    for item in items:
        if not isinstance(item, dict):
            raise ValueError("CATEGORY_PLAN_ITEM_INVALID")
        name = item.get("name")
        if (not isinstance(name, str) or name not in CATEGORY_CODES or item.get("code") != CATEGORY_CODES.get(name) or
                item.get("kind") != CATEGORY_KINDS.get(name) or
                item.get("requires_channel") is not False or
                item.get("is_payroll") is not (name == "Зарплата персонала") or
                item.get("active") is not True or
                item["code"] in seen_codes or name in seen_names):
            raise ValueError("CATEGORY_PLAN_ITEM_INVALID")
        expected_kind = "transfer" if name == "Перевод средств" else None
        if expected_kind and item["kind"] != expected_kind:
            raise ValueError("CATEGORY_PLAN_TRANSFER_KIND_INVALID")
        seen_codes.add(item["code"])
        seen_names.add(name)
    if seen_names != set(CATEGORY_CODES):
        raise ValueError("CATEGORY_PLAN_INVENTORY_INVALID")
    return items


def write_private(path: Path, data: bytes) -> None:
    path = path.expanduser().absolute()
    if path.is_symlink() or path.exists():
        raise ValueError("PLAN_OUTPUT_MUST_NOT_EXIST")
    if path.parent.resolve() != path.parent:
        raise ValueError("PLAN_OUTPUT_PARENT_SYMLINK_FORBIDDEN")
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if stat.S_IMODE(path.parent.stat().st_mode) & 0o077:
        raise ValueError("PLAN_DIRECTORY_NOT_PRIVATE")
    fd, tmp_name = tempfile.mkstemp(prefix=".finance-categories-", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(data + b"\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp_name, path)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)


def _token() -> str:
    return read_json(ROOT / ".runtime/admin-token.json")["access_token"]


def _domain_url(path: str) -> str:
    port = int(config()["domain_port"])
    if port != 18083:
        raise RuntimeError("EXPECTED_DOMAIN_API_PORT_REQUIRED")
    return f"http://127.0.0.1:{port}{path}"


def http_json(path: str, method: str = "GET", payload: dict | None = None) -> tuple[int, Any]:
    data = None if payload is None else json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
    request = urllib.request.Request(_domain_url(path), data=data, method=method, headers={
        "Authorization": "Bearer " + _token(), "Content-Type": "application/json", "Accept": "application/json"})
    try:
        response = urllib.request.urlopen(request, timeout=60)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        status = response.status
        try:
            result = json.load(response)
        except (ValueError, json.JSONDecodeError):
            result = None
    return status, result


def field(record: dict, name: str) -> Any:
    if name in record:
        return record[name]
    values = record.get("values")
    if isinstance(values, dict):
        value = values.get(name)
        if isinstance(value, list):
            return value[0] if value else None
        return value
    return None


def read_all(handle: str) -> list[dict]:
    records, offset, total = [], 0, None
    while total is None or offset < total:
        query = urllib.parse.urlencode({"networkId": NETWORK, "limit": MAX_PAGE, "offset": offset})
        status, page = http_json(f"/v1/records/{handle}?{query}")
        if status != 200 or not isinstance(page, dict) or not isinstance(page.get("records"), list) or not isinstance(page.get("total"), int):
            raise RuntimeError("CATEGORY_READBACK_FAILED")
        if total is None:
            total = page["total"]
        elif page["total"] != total:
            raise RuntimeError("CATEGORY_READBACK_CHANGED_DURING_PAGING")
        records.extend(page["records"])
        if not page["records"] and offset < total:
            raise RuntimeError("CATEGORY_READBACK_INCOMPLETE")
        offset += len(page["records"])
    if len({str(row.get("recordID", "")) for row in records}) != len(records):
        raise RuntimeError("CATEGORY_READBACK_DUPLICATE_RECORD_ID")
    return records


def _boolean(value: Any) -> bool | None:
    if value in (True, 1, "1", "true"):
        return True
    if value in (False, 0, "0", "false"):
        return False
    return None


def exact(record: dict, item: dict) -> bool:
    return (str(field(record, "network_id")) == NETWORK and
            all(str(field(record, key)) == str(item[key]) for key in ("code", "name", "kind")) and
            _boolean(field(record, "requires_channel")) is False and
            _boolean(field(record, "is_payroll")) is item["is_payroll"] and
            _boolean(field(record, "active")) is True)


def inspect(items: list[dict]) -> tuple[dict[str, Any], dict[str, dict]]:
    status, network = http_json(f"/v1/records/networks/{NETWORK}?networkId={NETWORK}")
    if (status != 200 or not isinstance(network, dict) or str(field(network, "recordID")) != NETWORK or
            field(network, "code") != NETWORK_CODE or field(network, "name") != NETWORK_NAME or
            field(network, "timezone") != NETWORK_TIMEZONE or
            _boolean(field(network, "active")) is not True or field(network, "base_currency") != "RUB"):
        raise RuntimeError("ISOLATED_MIGRATION_NETWORK_INVALID")
    existing = read_all("finance_categories")
    all_by_code: dict[str, list[dict]] = {}
    all_by_name: dict[str, list[dict]] = {}
    for row in existing:
        if str(field(row, "network_id")) != NETWORK:
            continue
        all_by_code.setdefault(str(field(row, "code")), []).append(row)
        all_by_name.setdefault(str(field(row, "name")), []).append(row)
    if any(len(rows) != 1 for rows in all_by_code.values()):
        raise RuntimeError("EXISTING_CATEGORY_CODE_DUPLICATE")
    if any(len(rows) != 1 for rows in all_by_name.values()):
        raise RuntimeError("EXISTING_CATEGORY_NAME_DUPLICATE")
    planned_codes = {item["code"] for item in items}
    planned_names = {item["name"] for item in items}
    if set(all_by_code) - planned_codes or set(all_by_name) - planned_names:
        raise RuntimeError("UNEXPECTED_NETWORK_FINANCE_CATEGORY")
    mapped = {}
    for item in items:
        code, name = item["code"], item["name"]
        if name in all_by_name and code not in all_by_code:
            raise RuntimeError("CATEGORY_NAME_COLLISION")
        if code in all_by_code:
            row = all_by_code[code][0]
            if not exact(row, item):
                raise RuntimeError("CATEGORY_CODE_COLLISION")
            mapped[code] = row
    return {"planned": len(items), "exact": len(mapped), "unexpected": 0,
            "collisions": 0}, mapped


def save_state(state: dict[str, Any]) -> None:
    STATE.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if stat.S_IMODE(STATE.parent.stat().st_mode) & 0o077:
        raise ValueError("CATEGORY_STATE_DIRECTORY_NOT_PRIVATE")
    fd, temp_name = tempfile.mkstemp(prefix=".categories-ledger-", dir=STATE.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(_canonical(state) + b"\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp_name, STATE)
    finally:
        if os.path.exists(temp_name):
            os.unlink(temp_name)


def load_state(plan_sha: str) -> dict[str, Any]:
    if STATE.is_symlink():
        raise ValueError("CATEGORY_STATE_NOT_PRIVATE")
    if not STATE.exists():
        return {"format": FORMAT, "planSha256": plan_sha, "networkId": NETWORK, "entries": {}}
    if STATE.is_symlink() or stat.S_IMODE(STATE.stat().st_mode) & 0o077:
        raise ValueError("CATEGORY_STATE_NOT_PRIVATE")
    state = json.loads(STATE.read_bytes())
    if state.get("format") != FORMAT or state.get("planSha256") != plan_sha or state.get("networkId") != NETWORK or not isinstance(state.get("entries"), dict):
        raise ValueError("CATEGORY_STATE_CONTEXT_CHANGED")
    if set(state["entries"]) - set(CATEGORY_CODES.values()):
        raise ValueError("CATEGORY_STATE_ENTRY_INVALID")
    for code, entry in state["entries"].items():
        if (not isinstance(entry, dict) or not isinstance(entry.get("request"), dict) or
                not isinstance(entry["request"].get("values"), dict) or
                entry["request"]["values"].get("code") != code or
                entry.get("attempts") not in (0, 1) or
                not isinstance(entry.get("verified"), bool) or
                (entry["verified"] and not isinstance(entry.get("recordID"), str))):
            raise ValueError("CATEGORY_STATE_ENTRY_INVALID")
    if "backup" in state:
        backup_info = state["backup"]
        if (not isinstance(backup_info, dict) or not isinstance(backup_info.get("reference"), str) or
                not isinstance(backup_info.get("checksums"), dict) or
                set(backup_info["checksums"]) != {"database.dump", "runtime-private.tar.gz"} or
                any(not re.fullmatch(r"[a-f0-9]{64}", str(value))
                    for value in backup_info["checksums"].values())):
            raise ValueError("CATEGORY_STATE_BACKUP_INVALID")
    return state


def post_category(item: dict) -> None:
    status, result = http_json(f"/v1/records/finance_categories?networkId={NETWORK}", "POST", {"values": item})
    if status != 201 or not isinstance(result, dict) or not result.get("recordID"):
        raise RuntimeError("CATEGORY_POST_OUTCOME_UNCERTAIN")


def apply(items: list[dict], plan_sha: str, confirmed_plan_sha: str) -> dict[str, Any]:
    if ROOT.resolve() != Path("/srv/epilaniya") or int(config()["domain_port"]) != 18083:
        raise RuntimeError("CRM_PRODUCTION_HOST_AND_PORT_REQUIRED")
    if not re.fullmatch(r"[a-f0-9]{64}", confirmed_plan_sha or "") or confirmed_plan_sha != plan_sha:
        raise RuntimeError("CURRENT_PREVIEW_PLAN_SHA_CONFIRMATION_REQUIRED")
    state = load_state(plan_sha)
    before, existing = inspect(items)
    if "backup" not in state:
        reference = backup()
        reference, checksums = verify_backup(reference)
        state["backup"] = {"reference": reference, "checksums": checksums}
        save_state(state)
    else:
        verify_backup(state["backup"]["reference"], state["backup"]["checksums"])
    for item in items:
        code = item["code"]
        entry = state["entries"].get(code)
        if entry is not None and entry.get("request") != {"values": item}:
            raise RuntimeError("SAVED_CATEGORY_INTENT_CHANGED")
        if code in existing:
            state["entries"][code] = {"request": {"values": item}, "recordID": existing[code]["recordID"],
                                       "attempts": (entry or {}).get("attempts", 0), "verified": True}
            save_state(state)
            continue
        if entry is None:
            entry = {"request": {"values": item}, "attempts": 0, "verified": False}
            state["entries"][code] = entry
            save_state(state)
        if entry["attempts"]:
            raise RuntimeError("UNKNOWN_CATEGORY_POST_REQUIRES_READBACK_REVIEW")
        entry["attempts"] = 1
        save_state(state)
        post_category(item)
        _, current = inspect(items)
        if code not in current:
            raise RuntimeError("CATEGORY_READBACK_MISSING")
        entry.update({"recordID": current[code]["recordID"], "verified": True})
        save_state(state)
        existing = current
    final, _ = inspect(items)
    if final["exact"] != len(items):
        raise RuntimeError("CATEGORY_FINAL_READBACK_INCOMPLETE")
    return {"mode": "apply", "verified": final["exact"], "active": final["exact"],
            "moneyMovementsCreated": 0, "backupVerified": True}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-xls", action="append", default=[], metavar="TENANT=PATH")
    parser.add_argument("--write-plan", type=Path, help="Create a private plan from the four SHA-pinned XLS sources")
    parser.add_argument("--plan", type=Path, help="Read an existing owner-only plan for live preview/apply")
    parser.add_argument("--apply", action="store_true", help="Provision the isolated migration network on the designated CRM host")
    parser.add_argument("--confirm-plan-sha", help="Required with --apply; copy the SHA shown by a completed preview")
    args = parser.parse_args()
    try:
        if args.write_plan:
            if args.plan or args.apply or args.confirm_plan_sha:
                raise ValueError("PLAN_CREATION_MODE_CONFLICT")
            plan = build_plan([_assignment(value) for value in args.source_xls])
            write_private(args.write_plan, _canonical(plan))
            print(json.dumps({"mode": "plan_created", "planSha256": plan["planSha256"],
                              "sourceCount": len(plan["sourceFiles"]), "categoryCount": len(plan["items"]),
                              "sourceRows": sum(row["rowCount"] for row in plan["sourceFiles"])}, ensure_ascii=False))
            return 0
        if args.source_xls or not args.plan:
            raise ValueError("PLAN_REQUIRED_FOR_PREVIEW_OR_APPLY")
        if args.apply != bool(args.confirm_plan_sha):
            raise ValueError("APPLY_REQUIRES_PREVIEW_SHA_CONFIRMATION")
        if args.plan.is_symlink() or stat.S_IMODE(args.plan.stat().st_mode) & 0o077:
            raise ValueError("PRIVATE_PLAN_REQUIRED")
        plan = json.loads(args.plan.read_bytes())
        items = validate_plan(plan)
        if args.apply:
            output = apply(items, plan["planSha256"], args.confirm_plan_sha)
        else:
            if args.confirm_plan_sha:
                raise ValueError("PREVIEW_MUST_NOT_RECEIVE_APPLY_CONFIRMATION")
            output, _ = inspect(items)
            output = {"mode": "preview", **output, "planSha256": plan["planSha256"]}
        print(json.dumps(output, ensure_ascii=False, sort_keys=True))
        return 0
    except (OSError, ValueError, RuntimeError) as error:
        message = str(error)
        safe_code = message if re.fullmatch(r"[A-Z0-9_]+", message) else "PREFLIGHT_FAILED"
        print(json.dumps({"ok": False, "error": safe_code}, ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
