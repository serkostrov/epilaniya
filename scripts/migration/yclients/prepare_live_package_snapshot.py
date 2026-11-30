#!/usr/bin/env python3
"""Prepare a private YCLIENTS UI package snapshot; never import or contact CRM.

Default requires the complete 113-page/11245-row capture. --allow-partial
produces analysis-only output. Owner matching uses a supplied snapshot and
does not verify that snapshot's contacts are current.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import datetime
from decimal import Decimal
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import parse_qs, urlsplit

SOURCE_TENANT = "624783"
EXPECTED_TOTAL = 11245
EXPECTED_PAGES = 113
PAGE_SIZE = 100
BRANCHES = {"ворошиловский": "641454", "кировский": "705004",
            "красноармейский": "710247", "дзержинский": "1039752"}
KNOWN_STATUSES = {"Просрочен", "Баланс исчерпан", "Выпущен", "Активирован",
                  "Активирован (Заморожен)", "Заморожен"}
SOURCE_AVAILABLE_STATUSES = {"Выпущен", "Активирован", "Активирован (Заморожен)", "Заморожен"}
DATE_FILTERS = {"sold_date_from", "sold_date_till", "used_date_from", "used_date_till",
                "expire_date_from", "expire_date_till"}
QUERY_FIELDS = DATE_FILTERS | {"sold_salon_id", "used_salon_id", "number", "phone",
    "remain_visit_from", "remain_visit_to", "page", "editable_length"}


def fail(code):
    raise ValueError(code)


def sha(value):
    return hashlib.sha256(value).hexdigest()


def money_minor(value):
    if not isinstance(value, str):
        fail("MONEY_NOT_TEXT")
    raw = re.sub(r"[\s\u00a0\u202f]", "", value).removesuffix("₽").replace("−", "-")
    if not re.fullmatch(r"-?\d+(?:[,.]\d{1,2})?", raw):
        fail("MONEY_FORMAT_OR_PRECISION_INVALID")
    result = Decimal(raw.replace(",", ".")) * 100
    if not result.is_finite() or result != result.to_integral_value():
        fail("MONEY_PRECISION_INVALID")
    return int(result)


def count_value(value):
    if not isinstance(value, (str, int)) or isinstance(value, bool):
        fail("COUNT_INVALID")
    raw = re.sub(r"\s", "", str(value))
    if not re.fullmatch(r"[0-9]+", raw):
        fail("COUNT_INVALID")
    return int(raw)


def phone(value):
    if not isinstance(value, str):
        return None
    digits = re.sub(r"\D", "", value)
    if len(digits) == 11 and digits.startswith("8"):
        digits = "7" + digits[1:]
    elif len(digits) == 10:
        digits = "7" + digits
    return digits if re.fullmatch(r"7\d{10}", digits) else None


def local_date(value):
    try:
        return datetime.strptime(value, "%d.%m.%Y").date().isoformat()
    except (ValueError, TypeError):
        fail("LOCAL_DATE_INVALID")


def capture_instant(value):
    try:
        instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if instant.utcoffset() is None:
            fail("CAPTURE_TIMEZONE_REQUIRED")
        return instant
    except (ValueError, TypeError, AttributeError):
        fail("CAPTURE_TIMESTAMP_INVALID")


def parse_balance(value):
    """A comma-separated label is ONE pool; only newline separates pools."""
    if not isinstance(value, str):
        fail("BALANCE_NOT_TEXT")
    raw = value.strip()
    if raw == "Нет услуг":
        return {"interpretation": "zero", "pools": [], "remainingTotalUnits": 0,
                "serviceMapping": "not_required_zero"}
    lines = raw.splitlines()
    pools = []
    for line in lines:
        match = re.fullmatch(r"(.+?)\s+\(x([0-9]+)\)", line.strip())
        if not match or re.search(r"\(x[0-9]+\)", match[1]):
            return {"interpretation": "pending_raw", "pools": [], "remainingTotalUnits": None,
                    "serviceMapping": "unresolved"}
        pools.append({"labelRaw": match[1], "remainingUnits": int(match[2]),
                      "interpretation": "single_shared_pool", "serviceMapping": "unresolved"})
    if not pools:
        return {"interpretation": "pending_raw", "pools": [], "remainingTotalUnits": None,
                "serviceMapping": "unresolved"}
    return {"interpretation": "source_pools", "pools": pools,
            "remainingTotalUnits": sum(p["remainingUnits"] for p in pools),
            "serviceMapping": "unresolved"}


def owner_phone(attributes):
    if isinstance(attributes, dict):
        pairs = list(attributes.items())
    elif isinstance(attributes, list) and all(isinstance(p, list) and len(p) == 2 for p in attributes):
        pairs = attributes
    else:
        fail("OWNER_ATTRIBUTES_INVALID")
    values = [v for k, v in pairs if k == "data-client_phone"]
    if len(values) > 1:
        fail("OWNER_PHONE_ATTRIBUTE_DUPLICATE")
    return phone(values[0]) if values else None


def owner_index(rows):
    index = defaultdict(set)
    for row in rows:
        if not isinstance(row, dict) or not re.fullmatch(r"[0-9]+", str(row.get("client_id", ""))) or "phone" not in row:
            fail("CLIENT_SNAPSHOT_ROW_INVALID")
        number = phone(row["phone"])
        if number:
            index[number].add(str(row["client_id"]))
    return index


def native_owner_rows(document):
    """Select active phone contacts of active, unmerged clients in one network."""
    if not isinstance(document, dict) or not re.fullmatch(r"[0-9]+", str(document.get("networkId", ""))):
        fail("CRM_SNAPSHOT_IDENTITY_INVALID")
    capture_instant(document.get("capturedAt"))
    records = document.get("records")
    if not isinstance(records, dict) or any(not isinstance(records.get(k), list) for k in ["clients", "client_contacts"]):
        fail("CRM_SNAPSHOT_RECORDS_INVALID")
    network = str(document["networkId"])
    all_clients = records["clients"]
    client_ids = [str(c.get("recordID", "")) for c in all_clients if isinstance(c, dict)]
    if len(client_ids) != len(all_clients) or len(set(client_ids)) != len(client_ids) or any(not re.fullmatch(r"[0-9]+", i) for i in client_ids):
        fail("CRM_CLIENT_ID_INVALID_OR_DUPLICATE")
    clients = {str(c["recordID"]): c for c in all_clients if str(c.get("network_id")) == network
               and c.get("active") is True and not c.get("merged_into_id") and not c.get("deleted_at")}
    rows, evidence = [], defaultdict(list)
    contact_ids = set()
    for c in records["client_contacts"]:
        if not isinstance(c, dict) or not re.fullmatch(r"[0-9]+", str(c.get("recordID", ""))):
            fail("CRM_CONTACT_RECORD_INVALID")
        if str(c["recordID"]) in contact_ids:
            fail("CRM_CONTACT_ID_DUPLICATE")
        contact_ids.add(str(c["recordID"]))
        client = clients.get(str(c.get("client_id")))
        if c.get("kind") != "phone" or c.get("active") is not True or c.get("deleted_at") or str(c.get("network_id")) != network or client is None:
            continue
        number = phone(c.get("normalized_value"))
        if number:
            rows.append({"client_id": str(client["recordID"]), "phone": number})
            evidence[(number, str(client["recordID"]))].append({"contactId": str(c["recordID"]),
                "contactRevision": c.get("revision"), "clientRevision": client.get("revision")})
    return rows, evidence, {"kind": "native_crm_snapshot", "networkId": network,
        "capturedAt": document["capturedAt"], "stalePhoneFile": False,
        "activeUnmergedClients": len(clients), "selectedPhoneContactRows": len(rows),
        "currentVerified": False, "identityProven": False}


def candidate_status(number, index):
    if not number:
        return "invalid_source_phone"
    if index is None:
        return "snapshot_not_supplied"
    n = len(index.get(number, set()))
    return "one_snapshot_candidate" if n == 1 else "no_snapshot_candidate" if n == 0 else "multiple_snapshot_candidates"


def parse_snapshot(document, source_sha, clients=None, allow_partial=False):
    if not isinstance(document, dict) or str(document.get("sourceTenant")) != SOURCE_TENANT or document.get("expectedTotal") != EXPECTED_TOTAL:
        fail("SNAPSHOT_IDENTITY_INVALID")
    pages = document.get("pages")
    if not isinstance(pages, list) or not pages or len(pages) > EXPECTED_PAGES:
        fail("PAGE_LIST_INVALID")
    index = owner_index(clients) if clients is not None else None
    ids, page_evidence, records = set(), [], []
    counters = {key: Counter() for key in ["status", "branch", "balance", "expiry", "owner"]}
    expected_summary = filters = previous_time = None
    for position, page in enumerate(pages, 1):
        if not isinstance(page, dict):
            fail("PAGE_INVALID")
        url = urlsplit(page.get("url", ""))
        query = parse_qs(url.query, keep_blank_values=True)
        if url.scheme != "https" or url.netloc != "yclients.ru" or url.path != f"/group_loyalty_abonements/{SOURCE_TENANT}":
            fail("PAGE_SOURCE_URL_INVALID")
        if query.get("page") != [str(position)] or query.get("editable_length") != [str(PAGE_SIZE)]:
            fail("PAGE_ORDER_OR_SIZE_INVALID")
        if (set(query) - QUERY_FIELDS or any(len(v) != 1 for v in query.values()) or
            any(query.get(k, [""]) != [""] for k in ["number", "phone"]) or
            any(query.get(k) != ["0"] for k in ["sold_salon_id", "used_salon_id"]) or
            any(v[0] and not re.fullmatch(r"\d{2}\.\d{2}\.\d{4}", v[0])
                for k, v in query.items() if k in DATE_FILTERS) or
            any(query.get(k, [""])[0] and not re.fullmatch(r"\d+", query[k][0])
                for k in ["remain_visit_from", "remain_visit_to"])):
            fail("PAGE_FILTER_SCOPE_INVALID")
        current_filters = {key: value for key, value in query.items() if key != "page"}
        if filters is not None and filters != current_filters:
            fail("PAGE_FILTERS_CHANGED")
        filters = current_filters
        captured = capture_instant(page.get("capturedAt"))
        if previous_time is not None and captured < previous_time:
            fail("PAGE_CAPTURE_ORDER_INVALID")
        previous_time = captured
        if count_value(page.get("count")) != EXPECTED_TOTAL:
            fail("PAGE_COUNT_CHANGED")
        summary = page.get("summary")
        if not isinstance(summary, list) or len(summary) != 2:
            fail("PAGE_SUMMARY_INVALID")
        current_summary = (money_minor(summary[0]), count_value(summary[1]))
        if expected_summary is not None and expected_summary != current_summary:
            fail("PAGE_TOTALS_CHANGED")
        expected_summary = current_summary
        rows = page.get("rows")
        if not isinstance(rows, list) or len(rows) != (45 if position == EXPECTED_PAGES else PAGE_SIZE):
            fail("PAGE_ROW_COUNT_INVALID")
        page_evidence.append({"page": position, "capturedAt": page["capturedAt"], "url": page["url"],
            "rowCount": len(rows), "count": EXPECTED_TOTAL, "summaryRaw": summary,
            "paginationPresent": "pagination" in page})
        for ordinal, row in enumerate(rows, 1):
            if not isinstance(row, dict) or not isinstance(row.get("cells"), list) or len(row["cells"]) != 10 or not all(isinstance(c, str) for c in row["cells"]):
                fail("ROW_CELLS_INVALID")
            match = re.fullmatch(r"/group_loyalty_abonements/show/624783/([1-9][0-9]*)", row.get("sourceHref", ""))
            if not match:
                fail("SOURCE_INSTANCE_HREF_INVALID")
            instance_id = match[1]
            if instance_id in ids:
                fail("DUPLICATE_SOURCE_INSTANCE_ID")
            ids.add(instance_id)
            cells = row["cells"]
            number = owner_phone(row.get("ownerAttributes"))
            owner_status = candidate_status(number, index)
            balance = parse_balance(cells[2])
            if re.fullmatch(r"\d{2}\.\d{2}\.\d{4}", cells[4].strip()):
                expiry = {"interpretation": "source_local_date", "localDate": local_date(cells[4].strip()), "timezone": None}
            else:
                expiry = {"interpretation": "activation_dependent_unresolved" if cells[4].strip() == "С момента активации" else "pending_raw",
                          "localDate": None, "timezone": None}
            sale_match = re.match(r"^(\d{2}\.\d{2}\.\d{4})(?:\s|$)", cells[6].strip())
            if not sale_match:
                fail("SALE_DATE_PREFIX_INVALID")
            branches = [bid for label, bid in BRANCHES.items() if label in cells[6].casefold()]
            branch = branches[0] if len(branches) == 1 else None
            record = {"sourceSystem": "yclients", "sourceTenant": SOURCE_TENANT,
                "sourceInstanceId": instance_id, "sourceHref": row["sourceHref"],
                "sourceKey": f"yclients:{SOURCE_TENANT}:package:{instance_id}",
                "provenance": {"sourceSnapshotSha256": source_sha, "page": position, "rowOrdinal": ordinal,
                    "pageCapturedAt": page["capturedAt"], "pageUrl": page["url"],
                    "rawRowSha256": sha(json.dumps(row, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode())},
                "raw": row, "code": cells[0], "titleRaw": cells[1], "statusRaw": cells[3],
                "balance": balance, "expiry": expiry, "saleLocalDate": local_date(sale_match[1]),
                "saleBranchCandidate": branch, "costMinorDiagnosticOnly": money_minor(cells[7]),
                "writeoffsRaw": cells[8], "writeoffSumMinorDiagnosticOnly": money_minor(cells[9]),
                "ownerNormalizedPhone": number, "ownerCandidate": {"status": owner_status,
                    "clientIds": sorted(index.get(number, set())) if index is not None and number else [],
                    "currentVerified": False},
                "issuedQuantity": None, "paymentProven": False, "importPerformed": False}
            records.append(record)
            for kind, value in [("status", cells[3] if cells[3] in KNOWN_STATUSES else "unresolved_status"), ("branch", branch or "unresolved"),
                                ("balance", balance["interpretation"]), ("expiry", expiry["interpretation"]), ("owner", owner_status)]:
                counters[kind][value] += 1
    complete = len(pages) == EXPECTED_PAGES and len(records) == EXPECTED_TOTAL
    if not complete and not allow_partial:
        fail("INCOMPLETE_SNAPSHOT_ANALYZE_ONLY")
    observed_cost = sum(r["costMinorDiagnosticOnly"] for r in records)
    pending_balance = sum(r["balance"]["remainingTotalUnits"] is None for r in records)
    observed_units = sum(r["balance"]["remainingTotalUnits"] or 0 for r in records)
    units_by_status = Counter()
    for r in records:
        status = r["statusRaw"] if r["statusRaw"] in KNOWN_STATUSES else "unresolved_status"
        units_by_status[status] += r["balance"]["remainingTotalUnits"] or 0
    available_units = sum(r["balance"]["remainingTotalUnits"] or 0 for r in records
                          if r["statusRaw"] in SOURCE_AVAILABLE_STATUSES)
    unresolved_available_status = sum(r["statusRaw"] not in KNOWN_STATUSES for r in records)
    cost_matches = observed_cost == expected_summary[0] if complete else None
    units_match = available_units == expected_summary[1] if complete and not pending_balance and not unresolved_available_status else None
    if complete and not cost_matches:
        fail("FULL_SNAPSHOT_COST_TOTAL_MISMATCH")
    if complete and units_match is False:
        fail("FULL_SNAPSHOT_AVAILABLE_TOTAL_MISMATCH")
    summary = {"format": "epilaniya.live-package-snapshot.v1", "sourceTenant": SOURCE_TENANT,
        "sourceSnapshotSha256": source_sha, "completeSourceSnapshot": complete, "analysisOnly": not complete,
        "importPerformed": False, "expectedTotal": EXPECTED_TOTAL, "expectedPages": EXPECTED_PAGES,
        "capturedPages": len(pages), "recordCount": len(records), "uniqueSourceInstanceIds": len(ids),
        "firstCapturedAt": pages[0]["capturedAt"], "lastCapturedAt": pages[-1]["capturedAt"],
        "pageEvidence": page_evidence, "counts": {k: dict(sorted(v.items())) for k, v in counters.items()},
        "independentTotals": {"observedCostMinorDiagnosticOnly": observed_cost,
            "uiSalesTotalMinorDiagnosticOnly": expected_summary[0], "costMatchesCompleteSnapshot": cost_matches,
            "observedWriteoffSumMinorDiagnosticOnly": sum(r["writeoffSumMinorDiagnosticOnly"] for r in records),
            "observedRemainingPoolUnits": observed_units, "uiAvailableUnits": expected_summary[1],
            "observedSourceAvailableUnits": available_units, "remainingPoolUnitsBySourceStatus": dict(sorted(units_by_status.items())),
            "sourceAvailableInterpretation": "Source header excludes expired/exhausted; includes issued/active/frozen. Not CRM spendable rights.",
            "unitsMatchCompleteSnapshot": units_match, "unresolvedBalanceRows": pending_balance,
            "unresolvedSourceAvailableStatusRows": unresolved_available_status},
        "interpretationPending": {"servicePoolMappingRows": sum(bool(r["balance"]["pools"]) for r in records),
            "actualExpiryRows": sum(r["expiry"]["localDate"] is None for r in records),
            "issuedQuantityRows": len(records), "paymentAllocationRows": len(records)},
        "ownerCandidateIsCurrentVerification": False}
    return records, summary


def private_write(path, value):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600), "w") as f:
        f.write(value)


def prepare(source, output, client_snapshot=None, allow_partial=False, crm_snapshot=None):
    if client_snapshot and crm_snapshot:
        fail("OWNER_SNAPSHOT_INPUTS_EXCLUSIVE")
    raw = source.read_bytes()
    owner_path = crm_snapshot or client_snapshot
    client_bytes = owner_path.read_bytes() if owner_path else None
    evidence = {}
    owner_meta = {"kind": "legacy_phone_rows" if client_snapshot else "not_supplied",
                  "capturedAt": None, "stalePhoneFile": bool(client_snapshot), "currentVerified": False,
                  "identityProven": False}
    if crm_snapshot:
        clients, evidence, owner_meta = native_owner_rows(json.loads(client_bytes))
    else:
        clients = [json.loads(line) for line in client_bytes.decode().splitlines()] if client_bytes is not None else None
    records, summary = parse_snapshot(json.loads(raw), sha(raw), clients, allow_partial)
    summary["ownerSnapshot"] = {**owner_meta, "sha256": sha(client_bytes) if client_bytes is not None else None,
        "rowCount": len(clients) if clients is not None else None}
    if client_snapshot and (client_snapshot.parent / "snapshot.json").is_file():
        summary["ownerSnapshot"]["capturedAt"] = json.loads((client_snapshot.parent / "snapshot.json").read_text()).get("capturedAt")
    for record in records:
        owner = record["ownerCandidate"]
        owner.update(snapshotKind=owner_meta["kind"], snapshotCapturedAt=summary["ownerSnapshot"]["capturedAt"],
                     stalePhoneFile=owner_meta["stalePhoneFile"], sourceOwnerId=None, identityProven=False)
        if crm_snapshot:
            owner["candidateContactEvidence"] = [{"clientId": cid,
                "contacts": evidence.get((record["ownerNormalizedPhone"], cid), [])} for cid in owner["clientIds"]]
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    if output.is_symlink() or output.stat().st_mode & 0o077:
        fail("OUTPUT_NOT_PRIVATE")
    private_write(output / "packages.jsonl", "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records))
    private_write(output / "source-snapshot.json", raw.decode("utf-8"))
    private_write(output / "summary.json", json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    owners = parser.add_mutually_exclusive_group()
    owners.add_argument("--client-snapshot", type=Path)
    owners.add_argument("--crm-snapshot", type=Path)
    parser.add_argument("--allow-partial", action="store_true")
    args = parser.parse_args()
    try:
        summary = prepare(args.source, args.output_dir, args.client_snapshot, args.allow_partial, args.crm_snapshot)
        # No raw owner rows, phones, names, codes or titles are emitted.
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    except (ValueError, OSError, TypeError) as error:
        code = str(error) if isinstance(error, ValueError) and re.fullmatch(r"[A-Z_]+", str(error)) else "SNAPSHOT_READ_OR_FORMAT_ERROR"
        print(json.dumps({"ok": False, "error": code}), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
