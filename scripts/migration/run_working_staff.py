#!/usr/bin/env python3
"""Preview or resume the approved, 24-person working-network staff import.

Run on the CRM host. Preview never writes. Apply creates only four ordinary
position config records and WF-29 employee/employee_branches records. It does
not create users, roles, service assignments, shifts, or source ID mappings.
The private plan and source XLSX must be copied to that host before apply.
"""

from __future__ import annotations

import argparse
from datetime import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import urllib.error
import urllib.request
from xml.etree import ElementTree
from zipfile import ZipFile
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.config.common import config, query, read_json  # noqa: E402
from scripts.migration.yclients.live_catalog import (  # noqa: E402
    BRANCH_IDS, backup, in_network, mapping, records, value,
)

NETWORK = "515236727552475137"
SOURCE_SHA256 = "61921b3a6d93bc522f3438e010cc48738103c1578cbc3545af03a87aa614fe73"
APPROVED_PLAN_SHA256 = "ac7d065d7244ef3bf46e94220a7151c3d6ab4d20102be75c18c255ac23f26b3f"
APPROVED_POSITIONS = frozenset(("Администратор", "Мастер", "Менеджер", "РОП"))
PRIVATE = ROOT / ".runtime/working-launch-20260927"
PLAN = PRIVATE / "staff-plan.json"
LEDGER = PRIVATE / "staff-run-ledger.json"
FORMAT = "epilaniya.working-staff-wf29.v1"
PHONE = re.compile(r"\+7[0-9]{10}\Z")
ID = re.compile(r"[1-9][0-9]*\Z")
SHA = re.compile(r"[0-9a-f]{64}\Z")


class GuardError(RuntimeError):
    """Safe, non-PII error code for command-line output."""


def require(ok: bool, code: str) -> None:
    if not ok:
        raise GuardError(code)


def canonical(data: object) -> bytes:
    # Mirrors JS digest({code, request}): recursively sorted keys, UTF-8 JSON.
    return json.dumps(data, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def private_file(path: Path) -> None:
    require(path.is_file() and not path.is_symlink() and
            path.stat().st_mode & 0o077 == 0, "PRIVATE_FILE_REQUIRED")


def source_path(plan: dict, override: Path | None) -> Path:
    path = override if override is not None else Path(plan["sourceFile"])
    require(path.is_absolute() and path.suffix.lower() == ".xlsx",
            "SOURCE_PATH_INVALID")
    require(path.resolve().is_relative_to((ROOT / ".runtime").resolve()),
            "SOURCE_MUST_BE_PRIVATE_RUNTIME_FILE")
    private_file(path)
    return path


def normalize_name(name: str) -> str:
    return " ".join(name.split()).casefold()


def normalize_phone(raw: str | None) -> str | None:
    digits = re.sub(r"\D", "", raw or "")
    if len(digits) == 11 and digits[0] == "8":
        digits = "7" + digits[1:]
    return "+" + digits if len(digits) == 11 and digits[0] == "7" else None


def verify_xlsx_rows(source: Path, rows: list[dict]) -> None:
    """Check each of the five original cells; the plan is not source evidence."""
    ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    with ZipFile(source) as archive:
        sheets = [name for name in archive.namelist()
                  if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", name)]
        require(sheets == ["xl/worksheets/sheet1.xml"], "STAFF_XLSX_SHEETS_CHANGED")
        shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            root = ElementTree.fromstring(archive.read("xl/sharedStrings.xml"))
            shared = ["".join(text.text or "" for text in item.findall(".//m:t", ns))
                      for item in root.findall("m:si", ns)]
        sheet = ElementTree.fromstring(archive.read(sheets[0]))
        cells_by_row: dict[int, dict[str, str]] = {}
        for xml_row in sheet.findall(".//m:sheetData/m:row", ns):
            number = int(xml_row.get("r", "0"))
            require(number not in cells_by_row, "STAFF_XLSX_ROW_DUPLICATE")
            cells: dict[str, str] = {}
            for cell in xml_row.findall("m:c", ns):
                address = cell.get("r", "")
                match = re.fullmatch(r"([A-Z]+)([0-9]+)", address)
                require(match is not None and int(match.group(2)) == number and
                        match.group(1) not in cells and
                        cell.find("m:f", ns) is None,
                        "STAFF_XLSX_CELL_INVALID")
                raw = cell.find("m:v", ns)
                if cell.get("t") == "inlineStr":
                    text = "".join(node.text or "" for node in cell.findall(".//m:t", ns))
                elif raw is None:
                    text = ""
                elif cell.get("t") == "s":
                    text = shared[int(raw.text or "-1")]
                else:
                    text = raw.text or ""
                cells[match.group(1)] = text
            cells_by_row[number] = cells
    require(cells_by_row.get(1) == {
        "A": "ФИО сотрудника", "B": "Район", "C": "Почта",
        "D": "Номер телефона", "E": "Должность"},
        "STAFF_XLSX_HEADERS_CHANGED")
    by_number = {row["sourceRow"]: row for row in rows}
    meaningful = {number for number, cells in cells_by_row.items()
                  if number > 1 and any(text.strip() for text in cells.values())}
    require(meaningful == set(by_number), "STAFF_XLSX_ROW_COHORT_CHANGED")
    for number, plan_row in by_number.items():
        cells = cells_by_row[number]
        require(cells.get("A", "").strip() == plan_row["fullName"] and
                cells.get("B", "").strip() == plan_row["sourceDistrict"] and
                cells.get("C", "").strip().casefold() == plan_row["email"].casefold() and
                normalize_phone(cells.get("D", "")) == plan_row["phone"] and
                cells.get("E", "").strip() == plan_row["sourcePosition"],
                "STAFF_XLSX_PLAN_ROW_MISMATCH")


def load_plan(xlsx_override: Path | None) -> tuple[dict, str, list[dict], Path]:
    require(PRIVATE.is_dir() and not PRIVATE.is_symlink() and
            PRIVATE.stat().st_mode & 0o077 == 0, "PRIVATE_DIRECTORY_REQUIRED")
    private_file(PLAN)
    raw = PLAN.read_bytes()
    plan = json.loads(raw)
    require(type(plan) is dict and str(plan.get("networkId")) == NETWORK and
            plan.get("sourceSha256") == SOURCE_SHA256 and
            SHA.fullmatch(SOURCE_SHA256) is not None and
            type(plan.get("rows")) is list and len(plan["rows"]) == 24,
            "STAFF_PLAN_CONTEXT_INVALID")
    if plan.get("state") == "approved_roster":
        require(sha(raw) == APPROVED_PLAN_SHA256,
                "APPROVED_PLAN_SHA256_MISMATCH")
    source = source_path(plan, xlsx_override)
    require(sha(source.read_bytes()) == SOURCE_SHA256, "SOURCE_SHA256_MISMATCH")
    rows = plan["rows"]
    require({row.get("sourceRow") for row in rows} == set(range(2, 26)),
            "STAFF_SOURCE_ROWS_CHANGED")
    seen_phones: set[str] = set()
    seen_names: set[str] = set()
    seen_emails: set[str] = set()
    branch_count = remote_count = 0
    for row in rows:
        require(type(row) is dict and row.get("sourceSha256") == SOURCE_SHA256 and
                type(row.get("fullName")) is str and bool(row["fullName"].strip()) and
                type(row.get("phone")) is str and PHONE.fullmatch(row["phone"]) is not None and
                type(row.get("email")) is str and bool(row["email"].strip()) and
                row.get("userId") is None and row.get("sourceStaffId") is None and
                row.get("proposedCanReceiveVisits") is False and
                row.get("approvedCanReceiveVisits", False) is False,
                "STAFF_ROW_CONTEXT_INVALID")
        phone = normalize_phone(row["phone"])
        name = normalize_name(row["fullName"])
        email = row["email"].strip().casefold()
        require(phone not in seen_phones and name not in seen_names and
                email not in seen_emails,
                "STAFF_SOURCE_IDENTITY_DUPLICATE")
        seen_phones.add(phone)
        seen_names.add(name)
        seen_emails.add(email)
        if row.get("sourceBranchId") is None:
            require(row.get("crmBranchId") is None and
                    row.get("sourceDistrict") == "Удаленка",
                    "REMOTE_BRANCH_CONTEXT_INVALID")
            remote_count += 1
        else:
            require(str(row["sourceBranchId"]) in BRANCH_IDS and
                    ID.fullmatch(str(row.get("crmBranchId", ""))) is not None,
                    "STAFF_BRANCH_CONTEXT_INVALID")
            branch_count += 1
    require((branch_count, remote_count) == (21, 3),
            "STAFF_BRANCH_COHORT_CHANGED")
    verify_xlsx_rows(source, rows)
    return plan, sha(raw), rows, source


def recheck_source(plan_sha: str, source: Path) -> None:
    private_file(PLAN)
    private_file(source)
    require(sha(PLAN.read_bytes()) == plan_sha and
            sha(source.read_bytes()) == SOURCE_SHA256,
            "STAFF_PLAN_OR_SOURCE_CHANGED")


def approved(rows: list[dict], state: str) -> bool:
    return state == "approved_roster" and all(
        row.get("approvedPosition") == row.get("proposedPosition") and
        row.get("approvedPosition") in APPROVED_POSITIONS and
        row.get("approvedStatus") == "active" and
        "approvedCrmBranchId" in row and
        row["approvedCrmBranchId"] == row.get("crmBranchId") and
        row.get("approvedCanReceiveVisits") is False
        for row in rows)


def position_code(name: str) -> str:
    return "STAFF_" + sha(name.encode("utf-8"))[:20].upper()


def position_specs(rows: list[dict]) -> dict[str, dict]:
    names = {row["approvedPosition"].strip() for row in rows}
    require(len(names) == 4, "APPROVED_POSITION_COHORT_CHANGED")
    return {name: {"code": position_code(name), "name": name, "active": True}
            for name in sorted(names)}


def active(raw: object) -> bool:
    return raw in (True, "1", "true")


def live_state(plan_rows: list[dict]) -> dict:
    networks = [row for row in records("networks") if row["id"] == NETWORK]
    require(len(networks) == 1 and active(value(networks[0], "active")),
            "WORKING_NETWORK_MISSING_OR_INACTIVE")
    links = mapping(NETWORK, "branches")
    require(set(links) == BRANCH_IDS and len(set(links.values())) == 4,
            "LIVE_BRANCH_MAPPING_CHANGED")
    branches = {row["id"]: row for row in in_network("branches", NETWORK)}
    require(set(links.values()).issubset(branches), "LIVE_BRANCH_MISSING")
    for source_id, branch_id in links.items():
        branch = branches[branch_id]
        require(value(branch, "code") == "YC-" + source_id and
                active(value(branch, "active")), "LIVE_BRANCH_IDENTITY_CHANGED")
    for row in plan_rows:
        if row["sourceBranchId"] is not None:
            require(row["crmBranchId"] == links[row["sourceBranchId"]],
                    "PLAN_BRANCH_MAPPING_CHANGED")
    return {"links": links,
            "positions": in_network("positions", NETWORK),
            "employees": in_network("employees", NETWORK),
            "assignments": in_network("employee_branches", NETWORK),
            "services": in_network("employee_services", NETWORK),
            "intervals": in_network("work_intervals", NETWORK),
            "externalIds": in_network("external_ids", NETWORK)}


def matching_position(state: dict, spec: dict) -> dict | None:
    related = [record for record in state["positions"]
               if value(record, "code") == spec["code"] or
               value(record, "name") == spec["name"]]
    require(len(related) <= 1, "POSITION_DUPLICATE")
    if related:
        row = related[0]
        require(value(row, "code") == spec["code"] and
                value(row, "name") == spec["name"] and
                active(value(row, "active")), "POSITION_COLLISION")
        return row
    return None


def identity_match(state: dict, row: dict) -> dict | None:
    phone = normalize_phone(row["phone"])
    name = normalize_name(row["fullName"])
    related = [employee for employee in state["employees"]
               if normalize_phone(value(employee, "phone")) == phone or
               normalize_name(value(employee, "full_name") or "") == name]
    require(len(related) <= 1, "EMPLOYEE_IDENTITY_COLLISION")
    if related:
        employee = related[0]
        require(normalize_phone(value(employee, "phone")) == phone and
                normalize_name(value(employee, "full_name") or "") == name,
                "EMPLOYEE_IDENTITY_COLLISION")
        return employee
    return None


def verify_employee(state: dict, row: dict, position_id: str,
                    valid_from: str) -> dict | None:
    employee = identity_match(state, row)
    if employee is None:
        return None
    employee_id = employee["id"]
    require(value(employee, "position_id") == position_id and
            value(employee, "status") == row["approvedStatus"] and
            (value(employee, "email") or "").casefold() == row["email"].casefold() and
            value(employee, "user_id") in (None, ""),
            "EMPLOYEE_READBACK_MISMATCH")
    assignments = [item for item in state["assignments"]
                   if value(item, "employee_id") == employee_id]
    branch_id = row["crmBranchId"]
    if branch_id is None:
        require(not assignments, "REMOTE_EMPLOYEE_HAS_BRANCH")
    else:
        require(len(assignments) == 1 and
                value(assignments[0], "branch_id") == branch_id and
                value(assignments[0], "valid_from") == valid_from and
                value(assignments[0], "valid_to") in (None, "") and
                not active(value(assignments[0], "can_receive_visits")) and
                active(value(assignments[0], "active")),
                "EMPLOYEE_BRANCH_READBACK_MISMATCH")
    require(not any(value(item, "employee_id") == employee_id
                    for item in state["services"]),
            "EMPLOYEE_SERVICES_UNEXPECTED")
    require(not any(value(item, "employee_id") == employee_id
                    for item in state["intervals"]),
            "EMPLOYEE_SHIFTS_UNEXPECTED")
    require(not any(value(item, "entity_kind") == "employees" and
                    value(item, "target_record_id") == employee_id
                    for item in state["externalIds"]),
            "EMPLOYEE_SOURCE_MAPPING_UNEXPECTED")
    # No user_id and no roles in WF-29 request means no login or role grant.
    return employee


def save_ledger(ledger: dict) -> None:
    fd, tmp = tempfile.mkstemp(prefix=".staff-ledger-", dir=PRIVATE)
    path = Path(tmp)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(canonical(ledger) + b"\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(path, LEDGER)
        directory = os.open(PRIVATE, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        path.unlink(missing_ok=True)


def load_ledger(plan_sha: str, actor_id: str) -> dict:
    context = {"format": FORMAT, "planSha256": plan_sha, "sourceSha256": SOURCE_SHA256,
               "networkId": NETWORK, "actorId": actor_id}
    if LEDGER.exists() or LEDGER.is_symlink():
        private_file(LEDGER)
        ledger = json.loads(LEDGER.read_bytes())
        require(type(ledger) is dict and all(ledger.get(k) == v
                                             for k, v in context.items()) and
                type(ledger.get("positions")) is dict and
                type(ledger.get("staff")) is dict and
                re.fullmatch(r"\d{4}-\d{2}-\d{2}",
                             str(ledger.get("validFrom", ""))) is not None,
                "STAFF_LEDGER_CONTEXT_CHANGED")
        return ledger
    ledger = {**context, "validFrom": datetime.now(ZoneInfo("Europe/Volgograd"))
              .date().isoformat(), "backupReference": None,
              "positions": {}, "staff": {}}
    save_ledger(ledger)
    return ledger


def domain_request(path: str, method: str = "GET", body: dict | None = None) -> dict:
    token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
    req = urllib.request.Request(
        f"http://127.0.0.1:{config()['domain_port']}{path}",
        method=method, data=None if body is None else canonical(body),
        headers={"Authorization": "Bearer " + token,
                 "Content-Type": "application/json", "Accept": "application/json"})
    try:
        response = urllib.request.urlopen(req, timeout=130)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        payload = json.load(response)
    if method != "GET" and payload.get("ok") is False:
        raise GuardError("DOMAIN_COMMAND_REJECTED_" +
                         re.sub(r"[^A-Z0-9_]", "", str(payload.get("error", {}).get("code", "UNKNOWN")))[:60])
    return payload


def actor_id() -> str:
    result = domain_request("/v1/me")
    user_id = str(result.get("userId", ""))
    require(ID.fullmatch(user_id) is not None, "ACTOR_ID_UNAVAILABLE")
    return user_id


def key_for(kind: str, source_row: int | str, body: dict) -> str:
    return "working-staff:" + sha(canonical({"sourceSha256": SOURCE_SHA256,
                                             "kind": kind, "sourceRow": source_row,
                                             "body": body}))


def receipt(key: str) -> dict | None:
    require(re.fullmatch(r"working-staff:[0-9a-f]{64}", key) is not None,
            "OPERATION_KEY_INVALID")
    found = json.loads(query(
        "SELECT coalesce(json_agg(json_build_object("
        "'operationKey',operation_key,'actorId',actor_id::text,'command',command,"
        "'requestHash',request_hash,'status',status,'response',response)), '[]'::json) "
        "FROM epilaniya_command_receipts WHERE network_id=" + NETWORK +
        " AND operation_key='" + key + "'"))
    require(len(found) <= 1, "WF29_RECEIPT_DUPLICATE")
    return found[0] if found else None


def check_receipt(found: dict | None, envelope: dict, actor: str) -> str | None:
    if found is None:
        return None
    expected_hash = sha(canonical({"code": "WF-29", "request": envelope["request"]}))
    require(found.get("operationKey") == envelope["operationKey"] and
            found.get("actorId") == actor and found.get("command") == "WF-29" and
            found.get("requestHash") == expected_hash,
            "WF29_RECEIPT_CONTEXT_CONFLICT")
    result = found.get("response")
    require(found.get("status") == 200 and type(result) is dict and
            result.get("ok") is True and type(result.get("result")) is dict and
            result["result"].get("requiresFreshLogin") is False,
            "WF29_RECEIPT_NOT_SUCCESS")
    employee = result["result"].get("employee")
    employee_id = str(employee.get("recordID", "")) if type(employee) is dict else ""
    require(ID.fullmatch(employee_id) is not None,
            "WF29_RECEIPT_EMPLOYEE_MISSING")
    return employee_id


def journal(ledger: dict, group: str, item: str, entry: dict) -> dict:
    existing = ledger[group].get(item)
    if existing is None:
        ledger[group][item] = entry
        save_ledger(ledger)
        return entry
    require(existing.get("envelope") == entry["envelope"],
            "STAFF_LEDGER_ENVELOPE_CHANGED")
    return existing


def apply_position(ledger: dict, spec: dict, rows: list[dict],
                   source_proof) -> str:
    state = live_state(rows)
    found = matching_position(state, spec)
    body = {"values": spec}
    operation_key = key_for("position", spec["code"], body)
    entry = journal(ledger, "positions", spec["code"],
                    {"envelope": {"operationKey": operation_key, "body": body}})
    if found is None:
        require(ledger["backupReference"] is not None, "BACKUP_REQUIRED")
        source_proof()
        try:
            response = domain_request(f"/v1/records/positions?networkId={NETWORK}",
                                      "POST", entry["envelope"]["body"])
            require(ID.fullmatch(str(response.get("recordID", ""))) is not None,
                    "POSITION_CREATE_RECEIPT_INVALID")
        except Exception as exc:
            raise GuardError("POSITION_OUTCOME_UNKNOWN_RERUN_SAME_LEDGER") from exc
        state = live_state(rows)
        found = matching_position(state, spec)
    require(found is not None, "POSITION_READBACK_MISSING")
    entry["recordId"] = found["id"]
    save_ledger(ledger)
    return found["id"]


def apply_staff(ledger: dict, row: dict, position_id: str,
                actor: str, rows: list[dict], source_proof) -> bool:
    branches = ([] if row["crmBranchId"] is None else [{
        "branchId": row["crmBranchId"], "validFrom": ledger["validFrom"],
        "canReceiveVisits": False}])
    request = {"networkId": NETWORK, "employee": {
        "full_name": row["fullName"], "position_id": position_id,
        "status": row["approvedStatus"], "phone": row["phone"],
        "email": row["email"]}, "branches": branches}
    operation_key = key_for("employee", row["sourceRow"], request)
    envelope = {"operationKey": operation_key, "request": request}
    entry = journal(ledger, "staff", str(row["sourceRow"]),
                    {"envelope": envelope})
    state = live_state(rows)
    prior = check_receipt(receipt(operation_key), envelope, actor)
    existing = verify_employee(state, row, position_id, ledger["validFrom"])
    if prior is not None:
        require(existing is not None and existing["id"] == prior,
                "WF29_RECEIPT_READBACK_MISMATCH")
        entry["recordId"] = prior
        save_ledger(ledger)
        return False
    if existing is not None:
        entry["recordId"] = existing["id"]
        save_ledger(ledger)
        return False
    require(ledger["backupReference"] is not None, "BACKUP_REQUIRED")
    source_proof()
    try:
        domain_request("/v1/actions/WF-29", "POST", envelope)
    except Exception as exc:
        raise GuardError("WF29_OUTCOME_UNKNOWN_RERUN_SAME_ENVELOPE") from exc
    prior = check_receipt(receipt(operation_key), envelope, actor)
    require(prior is not None, "WF29_OUTCOME_UNKNOWN_RERUN_SAME_ENVELOPE")
    state = live_state(rows)
    existing = verify_employee(state, row, position_id, ledger["validFrom"])
    require(existing is not None and existing["id"] == prior,
            "WF29_READBACK_MISMATCH")
    entry["recordId"] = prior
    save_ledger(ledger)
    return True


def preview(plan: dict, rows: list[dict]) -> dict:
    is_approved = approved(rows, plan["state"])
    result = {"mode": "preview", "networkId": NETWORK,
              "sourceSha256Verified": True, "planState": plan["state"],
              "rows": len(rows), "approvedRows": sum(
                  bool(row.get("approvedPosition")) and
                  row.get("approvedStatus") in ("active", "inactive")
                  for row in rows),
              "branchRows": 21, "remoteRows": 3,
              "positions": len(position_specs(rows)) if is_approved else None,
              "live": "unavailable", "applyEligible": False}
    if not is_approved:
        result["blocker"] = "ROSTER_NOT_APPROVED"
        return result
    try:
        state = live_state(rows)
        specs = position_specs(rows)
        matches = {name: matching_position(state, spec)
                   for name, spec in specs.items()}
        result["live"] = "verified"
        result["existingPositions"] = sum(match is not None
                                           for match in matches.values())
        run_date = datetime.now(ZoneInfo("Europe/Volgograd")).date().isoformat()
        if LEDGER.exists() or LEDGER.is_symlink():
            private_file(LEDGER)
            saved = json.loads(LEDGER.read_bytes())
            require(saved.get("format") == FORMAT and
                    saved.get("planSha256") == sha(PLAN.read_bytes()) and
                    re.fullmatch(r"\d{4}-\d{2}-\d{2}",
                                 str(saved.get("validFrom", ""))) is not None,
                    "STAFF_LEDGER_CONTEXT_CHANGED")
            run_date = saved["validFrom"]
        existing = 0
        for row in rows:
            employee = identity_match(state, row)
            if employee is not None:
                position = matches[row["approvedPosition"].strip()]
                require(position is not None, "EMPLOYEE_POSITION_MISSING")
                verify_employee(state, row, position["id"], run_date)
                existing += 1
        result["existingEmployees"] = existing
        result["applyEligible"] = True
    except (GuardError, RuntimeError, OSError):
        result["blocker"] = "LIVE_PREFLIGHT_UNAVAILABLE_OR_CHANGED"
    return result


def apply(plan: dict, plan_sha: str, rows: list[dict], source: Path) -> dict:
    require(approved(rows, plan["state"]), "ROSTER_NOT_APPROVED")
    specs = position_specs(rows)
    # No ledger or backup is created before the approval and live guards pass.
    state = live_state(rows)
    matches = {name: matching_position(state, spec)
               for name, spec in specs.items()}
    for row in rows:
        identity_match(state, row)
    actor = actor_id()
    PRIVATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = PRIVATE / "staff-run-ledger.lock"
    lock_fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        ledger = load_ledger(plan_sha, actor)
        for row in rows:
            existing = identity_match(state, row)
            if existing is not None:
                position = matches[row["approvedPosition"].strip()]
                require(position is not None, "EMPLOYEE_POSITION_MISSING")
                verify_employee(state, row, position["id"], ledger["validFrom"])
        if ledger["backupReference"] is None:
            recheck_source(plan_sha, source)
            ledger["backupReference"] = backup()
            save_ledger(ledger)
        source_proof = lambda: recheck_source(plan_sha, source)
        positions = {name: apply_position(ledger, spec, rows, source_proof)
                     for name, spec in specs.items()}
        created = 0
        for row in sorted(rows, key=lambda item: item["sourceRow"]):
            created += apply_staff(ledger, row,
                                   positions[row["approvedPosition"].strip()],
                                   actor, rows, source_proof)
        final = live_state(rows)
        for row in rows:
            require(verify_employee(final, row,
                                    positions[row["approvedPosition"].strip()],
                                    ledger["validFrom"]) is not None,
                    "FINAL_STAFF_READBACK_MISSING")
        return {"mode": "applied", "networkId": NETWORK,
                "verifiedEmployees": len(rows), "createdEmployees": created,
                "verifiedPositions": len(specs), "backupCreated": True,
                "noLoginsRolesServicesOrShifts": True}
    finally:
        os.close(lock_fd)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--preview", action="store_true", help="read-only (default)")
    mode.add_argument("--apply", action="store_true", help="approved live import")
    parser.add_argument("--source-xlsx", type=Path,
                        help="host-local private copy of the checksum-pinned source XLSX")
    args = parser.parse_args()
    try:
        plan, plan_sha, rows, source = load_plan(args.source_xlsx)
        result = apply(plan, plan_sha, rows, source) if args.apply else preview(plan, rows)
        print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    except Exception as exc:
        code = str(exc) if isinstance(exc, GuardError) else type(exc).__name__
        print(json.dumps({"ok": False, "error": code}, ensure_ascii=False))
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
