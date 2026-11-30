#!/usr/bin/env python3
"""Offline amoCRM lead audit with file/row provenance and conservative cohorts.

No CRM/API calls or import packets are made.  The YCLIENTS UI snapshot contains
native client IDs and displayed names/phones, but no explicit link to the XLS
row imported into CRM.  Even a unique UI-phone/name -> XLS-row -> WF-27 manifest
chain is therefore a *candidate*, never an established cross-source identity.

Without --output-dir, only aggregate, PII-free JSON is printed.  With it, a
private 0700 directory receives a 0600 JSONL of source IDs, hashes and review
codes (not names/phones); the original CSV remains the source for those fields.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import csv
from datetime import datetime
from decimal import Decimal, InvalidOperation
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import tempfile
from typing import Any

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.migration.yclients.resolve_legacy_visits import name_tokens, phone, read_jsonl
from scripts.migration.snapshot_amo_reconciliation import FORMAT as CRM_SNAPSHOT_FORMAT


PHONE_COLUMNS = ("Рабочий телефон", "Рабочий прямой телефон", "Мобильный телефон",
                 "Домашний телефон", "Другой телефон")
MONEY_COLUMNS = ("Бюджет ₽", "Сумма оплат", "Общая сумма (LTV), Yclients",
                 "Сумма покупок (LTV)", "Бонусные рубли")
REQUIRED_COLUMNS = ("ID", "Воронка", "Этап сделки", "Полное имя контакта",
                    "ID клиента, Yclients", "ID компании YC1", "Филиал",
                    "Дата создания сделки", "Дата редактирования", "Дата закрытия",
                    "Дата и время записи YC", "ID записи YC1", *PHONE_COLUMNS,
                    *MONEY_COLUMNS)
DATE_FORMAT = "%d.%m.%Y %H:%M:%S"
# scripts/seed-test.mjs contains only these generic TEST lead states.  They are
# not evidence of the states configured in the working CRM network.
LOCAL_TEST_SEED_LEAD_NAMES = frozenset(("Новая", "Закрыта"))


def digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode()).hexdigest()


def file_sha256(path: Path) -> str:
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(chunk)
    return result.hexdigest()


def read_csv(path: Path) -> tuple[list[str], list[list[str]], str]:
    raw = path.read_bytes()
    try:
        decoded = raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ValueError("LEADS_CSV_NOT_UTF8") from exc
    reader = csv.reader(io.StringIO(decoded, newline=""), dialect="excel")
    header = next(reader, None)
    if not header or any(Counter(header)[name] != 1 for name in REQUIRED_COLUMNS):
        raise ValueError("LEADS_REQUIRED_HEADER_MISSING_OR_DUPLICATED")
    rows = []
    ids = set()
    for ordinal, row in enumerate(reader, 2):
        if len(row) != len(header):
            raise ValueError(f"LEADS_RECORD_{ordinal}_COLUMN_COUNT")
        lead_id = row[header.index("ID")].strip()
        if not re.fullmatch(r"[0-9]+", lead_id):
            raise ValueError(f"LEADS_RECORD_{ordinal}_ID_INVALID")
        if lead_id in ids:
            raise ValueError(f"LEADS_RECORD_{ordinal}_ID_DUPLICATE")
        ids.add(lead_id)
        rows.append(row)
    if not rows:
        raise ValueError("LEADS_EMPTY")
    return header, rows, hashlib.sha256(raw).hexdigest()


def ui_phone(record: dict[str, Any]) -> str | None:
    # YCLIENTS UI row_text is tab-delimited; parsing the whole row could fold
    # dates/prices into the phone.  More than one distinct phone is ambiguous.
    numbers = {number for part in record["row_text"].split("\t")
               if (number := phone(part))}
    return next(iter(numbers)) if len(numbers) == 1 else None


def lead_phone(row: list[str], positions: dict[str, int]) -> str | None:
    numbers = {number for name in PHONE_COLUMNS
               if (number := phone(row[positions[name]].strip()))}
    return next(iter(numbers)) if len(numbers) == 1 else None


def compatible_display_name(display: str, full: str) -> bool:
    """A UI initial may match a full-name token; this is evidence, not identity."""
    short, long = name_tokens(display), name_tokens(full)
    return bool(short and long and all(any(token == word or
                                           (len(token) == 1 and word.startswith(token))
                                           for word in long) for token in short))


def load_ui(folder: Path) -> tuple[dict[str, dict[str, Any]], Counter[str]]:
    records: dict[str, dict[str, Any]] = {}
    phone_counts: Counter[str] = Counter()
    files = sorted(folder.glob("clients-*-ui-*.json"))
    if not files:
        raise ValueError("YCLIENTS_UI_SNAPSHOTS_REQUIRED")
    branches = set()
    for file in files:
        data = json.loads(file.read_text(encoding="utf-8"))
        branch = str(data["branch_yclients_id"])
        if branch in branches or not isinstance(data.get("records"), list) or len(data["records"]) != data["count"]:
            raise ValueError("YCLIENTS_UI_SNAPSHOT_INVALID")
        branches.add(branch)
        for raw in data["records"]:
            source_id = str(raw["source_id"]).strip()
            if not source_id.isdigit() or source_id in records:
                raise ValueError("YCLIENTS_UI_ID_DUPLICATE_OR_INVALID")
            number = ui_phone(raw)
            records[source_id] = {"branch": branch, "phone": number,
                                  "displayName": raw["name"]}
            if number:
                phone_counts[number] += 1
    return records, phone_counts


def stage_full_name(row: dict[str, Any]) -> str:
    return " ".join(str(row["fields"].get(key) or "").strip() for key in
                    ("last_name", "first_name", "middle_name")
                    if row["fields"].get(key)).strip()


def load_stage(path: Path) -> tuple[dict[str, list[dict[str, str]]], str, str, set[str]]:
    rows = read_jsonl(path)
    if not rows:
        raise ValueError("YCLIENTS_CLIENT_STAGE_EMPTY")
    branches = {str(row["sourceBranchYclientsId"]) for row in rows}
    file_hashes = {row["sourceFileSha256"] for row in rows}
    keys = [row["sourceKey"] for row in rows]
    if len(branches) != 1 or len(file_hashes) != 1 or len(keys) != len(set(keys)) or \
            any(row.get("sourceKind") != "yclients_client_report" for row in rows):
        raise ValueError("YCLIENTS_CLIENT_STAGE_INVALID")
    by_phone: dict[str, list[dict[str, str]]] = defaultdict(list)
    for row in rows:
        number = phone(row["fields"].get("phone"))
        if number:
            by_phone[number].append({"name": stage_full_name(row), "sourceKey": row["sourceKey"]})
    return by_phone, next(iter(branches)), next(iter(file_hashes)), set(keys)


def load_imported_keys(folder: Path, branch: str, file_hash: str) -> set[str]:
    manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    if (manifest.get("format"), manifest.get("kind"), manifest.get("sourceSystem"),
        manifest.get("sourceTenant"), manifest.get("sourceFileSha256")) != \
            ("epilaniya.legacy-wf27-packets.v1", "clients", "yclients", branch, file_hash) or \
            not str(manifest.get("targetBranchId", "")).isdigit():
        raise ValueError("IMPORTED_CLIENT_MANIFEST_CONTEXT_MISMATCH")
    keys: set[str] = set()
    for packet in manifest["packets"]:
        name = packet["name"]
        if Path(name).name != name or not name.endswith(".json"):
            raise ValueError("IMPORTED_CLIENT_PACKET_NAME_INVALID")
        body = (folder / name).read_bytes()
        records = json.loads(body)
        if len(body) != packet["bytes"] or hashlib.sha256(body).hexdigest() != packet["sha256"] or \
                not isinstance(records, list) or len(records) != packet["count"]:
            raise ValueError("IMPORTED_CLIENT_PACKET_INVALID")
        for record in records:
            key = record["externalId"]
            if record["module"] != "clients" or key in keys:
                raise ValueError("IMPORTED_CLIENT_KEY_DUPLICATE_OR_INVALID")
            keys.add(key)
    if len(keys) != manifest["rowCount"]:
        raise ValueError("IMPORTED_CLIENT_COUNT_MISMATCH")
    return keys


def load_imported_phones(path: Path, keys: set[str]) -> set[str]:
    numbers = set()
    for row in read_jsonl(path):
        if row["clientSourceKey"] not in keys:
            raise ValueError("IMPORTED_CONTACT_CLIENT_KEY_MISSING")
        for contact in row["contacts"]:
            if contact["kind"] == "phone":
                number = phone(contact["value"])
                if not number:
                    # Older imported contact plans contain a pair of synthetic
                    # repeated-digit placeholders. The stricter shared phone
                    # parser rightly rejects them: they cannot establish a
                    # candidate match, but must not prevent read-only audit of
                    # the other rows. Keep rejecting every other malformed
                    # historical contact value so a new parser change cannot
                    # silently weaken collision checks.
                    digits = re.sub(r"\D", "", str(contact["value"] or ""))
                    if len(digits) == 11 and digits[0] in "78" and len(set(digits[1:])) == 1:
                        continue
                    raise ValueError("IMPORTED_CONTACT_PHONE_INVALID")
                numbers.add(number)
    return numbers


def parse_date(value: str) -> str | None:
    if not value:
        return None
    try:
        return datetime.strptime(value, DATE_FORMAT).isoformat()
    except ValueError:
        return None


def money_summary(rows: list[list[str]], positions: dict[str, int]) -> dict[str, dict[str, Any]]:
    result = {}
    for name in MONEY_COLUMNS:
        nonempty = zero = positive = negative = invalid = 0
        total = Decimal(0)
        for row in rows:
            raw = row[positions[name]].strip()
            if not raw:
                continue
            nonempty += 1
            normalized = re.sub(r"[\s\u00a0\u202f₽]", "", raw).replace(",", ".")
            try:
                value = Decimal(normalized)
            except InvalidOperation:
                invalid += 1
                continue
            if not value.is_finite():
                invalid += 1
                continue
            total += value
            zero += value == 0
            positive += value > 0
            negative += value < 0
        result[name] = {"nonempty": nonempty, "numeric": nonempty - invalid,
                        "invalid": invalid, "zero": zero, "positive": positive,
                        "negative": negative, "rawRepeatedColumnSumRub": str(total)}
    return result


def _write_private(path: Path, body: str) -> None:
    descriptor, temporary = tempfile.mkstemp(prefix=".amo-audit-", dir=path.parent)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            stream.write(body)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def _private_output(folder: Path) -> None:
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    mode = folder.lstat().st_mode
    if not stat.S_ISDIR(mode) or mode & 0o077:
        raise ValueError("OUTPUT_DIRECTORY_NOT_PRIVATE")


def active(value: Any) -> bool:
    return value is True or value in ("1", "true")


def reconcile_crm(review: list[dict[str, Any]], ui: dict[str, dict[str, Any]],
                  snapshot: dict[str, Any], network_id: str) -> dict[str, Any]:
    if snapshot.get("format") != CRM_SNAPSHOT_FORMAT or snapshot.get("networkId") != network_id or \
            snapshot.get("atomic") is not False:
        raise ValueError("CRM_SNAPSHOT_CONTEXT_INVALID")
    clients = {row["id"]: row for row in snapshot["clients"]}
    if len(clients) != len(snapshot["clients"]):
        raise ValueError("CRM_SNAPSHOT_DUPLICATE_CLIENT_ID")
    external = {}
    for row in snapshot["clientExternalIds"]:
        if row["entityKind"] != "clients":
            raise ValueError("CRM_SNAPSHOT_EXTERNAL_KIND_INVALID")
        key = (row["sourceSystem"], row["sourceTenant"], row["externalId"])
        if key in external:
            raise ValueError("CRM_SNAPSHOT_DUPLICATE_EXTERNAL_ID")
        external[key] = row
    contact_owners: dict[str, set[str]] = defaultdict(set)
    for row in snapshot["clientContacts"]:
        if row["kind"] == "phone" and active(row["active"]):
            number = phone(row["normalizedValue"])
            if number:
                contact_owners[number].add(row["clientId"])
    branches = {row["code"]: row for row in snapshot["branches"]}
    if len(branches) != len(snapshot["branches"]):
        raise ValueError("CRM_SNAPSHOT_DUPLICATE_BRANCH_CODE")
    counts: Counter[str] = Counter()
    for row in review:
        yc_id = row["sourceYclientsClientId"]
        source = ui.get(yc_id) if yc_id else None
        number = source["phone"] if source else None
        stage_key = row["importedXlsClientSourceKeyCandidate"]
        code = "REVIEW_REQUIRED"
        target_id = None
        if stage_key:
            match = external.get(("yclients", source["branch"], stage_key))
            if not match or match["targetModule"] != "clients":
                code = "IMPORTED_SOURCE_ROW_NOT_MAPPED_LIVE"
            else:
                target_id = match["targetRecordId"]
                target = clients.get(target_id)
                if not target or not active(target["active"]) or target["mergedIntoId"]:
                    code = "MAPPED_CLIENT_MISSING_INACTIVE_OR_MERGED"
                elif number and contact_owners.get(number) == {target_id}:
                    code = "CANDIDATE_HAS_LIVE_SOURCE_MAPPING_AND_CONTACT"
                elif number and contact_owners.get(number):
                    code = "UI_PHONE_OWNED_BY_OTHER_LIVE_CLIENT"
                else:
                    code = "CANDIDATE_HAS_LIVE_SOURCE_MAPPING_NO_PHONE"
        elif row["status"] == "new_client_candidate" and source:
            branch = branches.get("YC-" + source["branch"])
            if not branch or not active(branch["active"]):
                code = "SOURCE_BRANCH_NOT_ACTIVE_IN_CRM"
            elif number in contact_owners:
                code = "PHONE_ALREADY_OWNED_IN_LIVE_CRM"
            else:
                code = "NO_LIVE_PHONE_COLLISION_CLIENT_ABSENCE_UNPROVEN"
        row["crmReconciliationCode"] = code
        row["crmClientIdCandidate"] = target_id
        counts[code] += 1
    lead_states = [row for row in snapshot["lifecycleStates"]
                   if row["entityKind"] == "lead" and active(row["active"])]
    initial = [row for row in lead_states if active(row["initial"])]
    channels = [row for row in snapshot["channels"] if active(row["active"])]
    amo_touchpoints = snapshot["amoTouchpoints"]
    return {"networkId": network_id, "capturedAt": snapshot["capturedAt"],
            "atomic": False, "clientCount": len(clients),
            "clientExternalIdCount": len(snapshot["clientExternalIds"]),
            "activePhoneOwners": len(contact_owners),
            "phonesWithMultipleOwners": sum(len(owners) > 1 for owners in contact_owners.values()),
            "existingLeadCount": len(snapshot["leads"]),
            "existingAmoTouchpointCount": len(amo_touchpoints),
            "activeLeadStateCount": len(lead_states),
            "activeInitialLeadStateCount": len(initial),
            "activeChannelCount": len(channels),
            "wf02PreconditionsConfigured": len(initial) == 1 and bool(channels),
            "rowEvidenceCodes": dict(counts),
            "interpretation": "Read-only non-atomic evidence; contact absence does not prove client absence or authorize a write"}


def audit(leads_path: Path, ui_dir: Path, stage_path: Path, manifest_dir: Path,
          contacts_path: Path, source_tenant: str, output_dir: Path | None = None,
          crm_snapshot_path: Path | None = None, network_id: str | None = None) -> dict[str, Any]:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}", source_tenant):
        raise ValueError("SOURCE_TENANT_INVALID")
    header, rows, source_hash = read_csv(leads_path)
    positions = {name: header.index(name) for name in REQUIRED_COLUMNS}
    ui, ui_phones = load_ui(ui_dir)
    staged, stage_branch, stage_hash, stage_keys = load_stage(stage_path)
    imported_keys = load_imported_keys(manifest_dir, stage_branch, stage_hash)
    if not stage_keys <= imported_keys:
        raise ValueError("YCLIENTS_STAGE_NOT_FULLY_IN_IMPORT_MANIFEST")
    imported_phones = load_imported_phones(contacts_path, imported_keys)
    by_yid: dict[str, dict[str, set[Any]]] = defaultdict(lambda: {
        "names": set(), "phones": set(), "companies": set()})
    for row in rows:
        yc_id = row[positions["ID клиента, Yclients"]].strip()
        if not yc_id:
            continue
        evidence = by_yid[yc_id]
        if (tokens := name_tokens(row[positions["Полное имя контакта"]].strip())):
            evidence["names"].add(tokens)
        if (number := lead_phone(row, positions)):
            evidence["phones"].add(number)
        if (company := row[positions["ID компании YC1"]].strip()):
            evidence["companies"].add(company)

    statuses: Counter[str] = Counter()
    reasons: Counter[str] = Counter()
    unique_by_status: dict[str, set[str]] = defaultdict(set)
    statuses_by_yid: dict[str, set[str]] = defaultdict(set)
    review = []
    for ordinal, row in enumerate(rows, 2):
        cell = lambda name: row[positions[name]].strip()
        lead_id, yc_id, company = cell("ID"), cell("ID клиента, Yclients"), cell("ID компании YC1")
        lead_name, number = cell("Полное имя контакта"), lead_phone(row, positions)
        ui_row = ui.get(yc_id) if yc_id else None
        stage_key = None
        status = "review"
        reason = "UNCLASSIFIED"
        if not yc_id:
            reason = "YCLIENTS_ID_MISSING"
        elif not ui_row:
            reason = "YCLIENTS_ID_ABSENT_FROM_UI_SNAPSHOT"
        elif any(len(by_yid[yc_id][field]) > 1 for field in ("names", "phones", "companies")):
            reason = "YCLIENTS_ID_CONFLICTING_AMO_ROWS"
        elif company and company != ui_row["branch"]:
            reason = "YCLIENTS_COMPANY_BRANCH_CONFLICT"
        elif not ui_row["phone"] or ui_phones[ui_row["phone"]] != 1:
            reason = "YCLIENTS_UI_PHONE_MISSING_OR_SHARED"
        elif ui_row["branch"] == stage_branch:
            candidates = staged.get(ui_row["phone"], [])
            if len(candidates) != 1:
                reason = "IMPORTED_XLS_PHONE_MISSING_OR_SHARED"
            elif not compatible_display_name(ui_row["displayName"], candidates[0]["name"]):
                reason = "UI_XLS_NAME_CONFLICT"
            else:
                stage_key = candidates[0]["sourceKey"]
                if stage_key not in imported_keys:
                    reason = "XLS_ROW_NOT_IN_IMPORT_MANIFEST"
                elif number == ui_row["phone"] and name_tokens(lead_name) == name_tokens(candidates[0]["name"]):
                    status, reason = "existing_strong_candidate", "NO_EXPLICIT_UI_TO_XLS_ROW_LINK"
                else:
                    status, reason = "existing_weak_candidate", "AMO_CONTACT_EVIDENCE_INCOMPLETE"
        elif number != ui_row["phone"]:
            reason = "AMO_UI_PHONE_MISSING_OR_CONFLICT"
        elif not compatible_display_name(ui_row["displayName"], lead_name):
            reason = "AMO_UI_NAME_CONFLICT"
        elif ui_row["phone"] in staged or ui_row["phone"] in imported_phones:
            reason = "PHONE_ALREADY_IN_IMPORTED_CRM_CLIENT_PLAN"
        else:
            status, reason = "new_client_candidate", "LIVE_CRM_ABSENCE_NOT_VERIFIED"
        statuses[status] += 1
        reasons[reason] += 1
        if yc_id:
            unique_by_status[status].add(yc_id)
            statuses_by_yid[yc_id].add(status)
        review.append({"sourceSystem": "amocrm", "sourceTenant": source_tenant,
                       "sourceLeadId": lead_id,
                       "sourceKey": digest(["amocrm-lead-v1", source_tenant, lead_id]),
                       "sourceFileSha256": source_hash, "csvRecordOrdinal": ordinal,
                       "rowContentSha256": digest(row),
                       "sourcePipeline": cell("Воронка"), "sourceStage": cell("Этап сделки"),
                       "sourceYclientsClientId": yc_id or None,
                       "sourceYclientsCompanyId": company or None,
                       "uiBranchYclientsId": ui_row["branch"] if ui_row else None,
                       "importedXlsClientSourceKeyCandidate": stage_key,
                       "status": status, "reason": reason})

    crm_reconciliation = None
    if crm_snapshot_path:
        if not network_id or not network_id.isdigit():
            raise ValueError("CRM_NETWORK_ID_REQUIRED")
        crm_snapshot = json.loads(crm_snapshot_path.read_text(encoding="utf-8"))
        crm_reconciliation = reconcile_crm(review, ui, crm_snapshot, network_id)

    date_stats = {}
    for column in ("Дата создания сделки", "Дата редактирования", "Дата и время записи YC"):
        values = [parse_date(row[positions[column]].strip()) for row in rows]
        valid = [value for value in values if value]
        date_stats[column] = {"nonempty": sum(bool(row[positions[column]].strip()) for row in rows),
                              "parseable": len(valid), "earliestLocal": min(valid) if valid else None,
                              "latestLocal": max(valid) if valid else None}
    lead_phones = [lead_phone(row, positions) for row in rows]
    lead_names = [name_tokens(row[positions["Полное имя контакта"]].strip()) for row in rows]
    phone_names: dict[str, set[tuple[str, ...]]] = defaultdict(set)
    for number, tokens in zip(lead_phones, lead_names):
        if number and tokens:
            phone_names[number].add(tokens)
    identity_id_counts = {
        "differentNonemptyNames": sum(len(value["names"]) > 1 for value in by_yid.values()),
        "differentValidPhones": sum(len(value["phones"]) > 1 for value in by_yid.values()),
        "differentCompanyIds": sum(len(value["companies"]) > 1 for value in by_yid.values()),
    }
    ui_overlap = {key: ui[key] for key in by_yid if key in ui}
    other_ui: dict[str, Counter[str]] = defaultdict(Counter)
    for ui_row in ui.values():
        branch, number = ui_row["branch"], ui_row["phone"]
        if branch == stage_branch:
            continue
        totals = other_ui[branch]
        totals["rows"] += 1
        if number:
            totals["validPhone"] += 1
            if ui_phones[number] > 1:
                totals["phoneSharedWithOtherUiId"] += 1
            if number in imported_phones:
                totals["phoneInImportedContactPlan"] += 1
            if number in staged:
                totals["phoneInImportedXls"] += 1
            if number not in imported_phones and number not in staged:
                totals["phoneAbsentFromImportedPlanAndXls"] += 1
                if ui_phones[number] == 1 and name_tokens(ui_row["displayName"]):
                    totals["standaloneCandidateNoContactCollision"] += 1
    id_cohorts = Counter()
    for states in statuses_by_yid.values():
        if states == {"new_client_candidate"}:
            id_cohorts["all_rows_new_client_candidate"] += 1
        elif states <= {"existing_strong_candidate", "existing_weak_candidate"}:
            id_cohorts["all_rows_existing_client_candidate"] += 1
            if states == {"existing_strong_candidate"}:
                id_cohorts["all_rows_existing_strong_candidate"] += 1
        else:
            id_cohorts["review_or_mixed"] += 1
    summary = {
        "mode": "offline_audit_only", "sourceTenant": source_tenant,
        "sourceFileSha256": source_hash,
        "evidenceFileSha256": {
            "yclientsClientStage": file_sha256(stage_path),
            "importedClientManifest": file_sha256(manifest_dir / "manifest.json"),
            "importedContactPlan": file_sha256(contacts_path),
            "yclientsUiSnapshots": {file.name: file_sha256(file) for file in
                                     sorted(ui_dir.glob("clients-*-ui-*.json"))},
        },
        "csvColumns": len(header), "duplicateHeaderNames": {key: count for key, count in Counter(header).items() if count > 1},
        "leadRows": len(rows), "uniqueLeadIds": len(rows),
        "rowsWithYclientsId": sum(bool(row[positions["ID клиента, Yclients"]].strip()) for row in rows),
        "uniqueYclientsIds": len(by_yid),
        "contactEvidence": {
            "rowsWithFullName": sum(bool(tokens) for tokens in lead_names),
            "rowsWithOneValidPhone": sum(bool(number) for number in lead_phones),
            "rowsWithNameAndOneValidPhone": sum(bool(number and tokens) for number, tokens in zip(lead_phones, lead_names)),
            "uniqueValidPhones": len(phone_names),
            "validPhonesWithDifferentNames": sum(len(names) > 1 for names in phone_names.values()),
        },
        "yclientsUiOverlap": {
            "rowsWithIdInSnapshot": sum(row[positions["ID клиента, Yclients"]].strip() in ui
                                         for row in rows if row[positions["ID клиента, Yclients"]].strip()),
            "uniqueIdsInSnapshot": len(ui_overlap),
            "idsAbsentFromSnapshot": len(by_yid) - len(ui_overlap),
            "declaredCompanyBranchContradictionRows": sum(
                bool(row[positions["ID компании YC1"]].strip()) and
                row[positions["ID клиента, Yclients"]].strip() in ui and
                row[positions["ID компании YC1"]].strip() != ui[row[positions["ID клиента, Yclients"]].strip()]["branch"]
                for row in rows),
            "sourceIdInternalConflicts": identity_id_counts,
        },
        "sourcePipelineCounts": dict(Counter(row[positions["Воронка"]].strip() for row in rows)),
        "sourceStageCounts": dict(Counter(row[positions["Этап сделки"]].strip() for row in rows)),
        "sourceStageAssessment": {stage: {
            "rows": count,
            "exactLocalTestSeedLeadNameMatch": stage in LOCAL_TEST_SEED_LEAD_NAMES,
            "workingCrmLifecycleState": "not_verified",
            "approvedImportMapping": False,
        } for stage, count in Counter(row[positions["Этап сделки"]].strip() for row in rows).items()},
        "otherBranchUiStandalone": {
            "uiSourceIdsGloballyUnique": True,
            "uiSnapshotSourceIds": len(ui),
            "importedXlsBranch": stage_branch,
            "byBranch": {key: dict(value) for key, value in other_ui.items()},
            "meaning": "Source-ID-based candidates only; no live CRM absence or consent/status check",
        },
        "sourceCompanyIdCounts": dict(Counter(row[positions["ID компании YC1"]].strip() or "<empty>" for row in rows)),
        "sourceBranchTextCounts": dict(Counter(row[positions["Филиал"]].strip() or "<empty>" for row in rows)),
        "statusRows": dict(statuses),
        "statusUniqueYclientsIdsNonDisjoint": {key: len(value) for key, value in unique_by_status.items()},
        "allRowsByYclientsIdCohort": dict(id_cohorts),
        "reviewReasons": dict(reasons), "moneyColumns": money_summary(rows, positions),
        "dateColumns": date_stats,
        "sourceVisitIdRows": sum(bool(row[positions["ID записи YC1"]].strip()) for row in rows),
        "sourceVisitDateRows": date_stats["Дата и время записи YC"]["nonempty"],
        "sourceVisitIdAndDateRows": sum(bool(row[positions["ID записи YC1"]].strip()) and
                                       bool(row[positions["Дата и время записи YC"]].strip()) for row in rows),
        "closeDateValues": dict(Counter(row[positions["Дата закрытия"]].strip() for row in rows)),
        "closedFlagValues": dict(Counter(row[header.index("Закрыто?")].strip() for row in rows)) if "Закрыто?" in header else None,
        "interpretation": "Candidates only; no explicit UI-to-XLS row link, no live CRM absence check, no lead stage/channel mapping, no finance or visit import",
    }
    if crm_reconciliation:
        summary["evidenceFileSha256"]["crmReconciliationSnapshot"] = file_sha256(crm_snapshot_path)
        summary["crmReconciliation"] = crm_reconciliation
        live_states = [row for row in crm_snapshot["lifecycleStates"]
                       if row["entityKind"] == "lead" and active(row["active"])]
        for stage, assessment in summary["sourceStageAssessment"].items():
            exact = [row["id"] for row in live_states if row["name"] == stage]
            assessment["workingCrmLifecycleState"] = "exact_name_candidate" if exact else "no_exact_active_name"
            assessment["workingCrmExactNameCandidateIds"] = exact
    if output_dir:
        _private_output(output_dir)
        _write_private(output_dir / "lead-review.jsonl", "".join(
            json.dumps(item, ensure_ascii=False, sort_keys=True) + "\n" for item in review))
        _write_private(output_dir / "summary.json", json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--leads", required=True, type=Path)
    parser.add_argument("--yclients-ui-dir", required=True, type=Path)
    parser.add_argument("--yclients-clients-stage", required=True, type=Path)
    parser.add_argument("--imported-clients-manifest-dir", required=True, type=Path)
    parser.add_argument("--imported-contacts-plan", required=True, type=Path)
    parser.add_argument("--source-tenant", required=True,
                        help="Provisional account label for offline provenance; not an import authorization")
    parser.add_argument("--output-dir", type=Path, help="Private 0700 directory for PII-free row-level review")
    parser.add_argument("--crm-snapshot", type=Path,
                        help="Private read-only snapshot from snapshot_amo_reconciliation.py")
    parser.add_argument("--network-id", help="Required with --crm-snapshot; must match the target network")
    args = parser.parse_args()
    result = audit(args.leads, args.yclients_ui_dir, args.yclients_clients_stage,
                   args.imported_clients_manifest_dir, args.imported_contacts_plan,
                   args.source_tenant, args.output_dir, args.crm_snapshot, args.network_id)
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
