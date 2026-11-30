#!/usr/bin/env python3
"""Preview or resume approved Corteza logins for the 24 working-network staff.

Run on the CRM host after run_working_staff.py has completed. Preview is read-only.
Apply is deliberately separate: it creates no invitations, sends no mail, and
never uses a password on a command line. Every WF-29 request is journaled before
submission, then reconciled by its exact operation key and authoritative reads.
No external recipients/providers are contacted by this script.
"""

from __future__ import annotations

import argparse
from collections import Counter
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.config.common import config, query, read_json  # noqa: E402
from scripts.migration import run_working_staff as staff  # noqa: E402
from scripts.migration.yclients.live_catalog import backup, value  # noqa: E402

NETWORK = staff.NETWORK
FORMAT = "epilaniya.working-staff-access.v1"
LEDGER = ROOT / ".runtime/working-staff-access-ledger.json"
SECRETS = ROOT / ".runtime/working-staff-access-secrets.json"
LOCK = staff.PRIVATE / "staff-access.lock"
ROLE_BY_POSITION = {
    "Мастер": "epilaniya-master",
    "Администратор": "epilaniya-administrator",
    "РОП": "epilaniya-manager",
    "Менеджер": "epilaniya-call-center",
}
COUNTS = {"Мастер": 15, "Администратор": 6, "РОП": 1, "Менеджер": 2}
ID = re.compile(r"[1-9][0-9]*\Z")
KEY = re.compile(r"working-access:[0-9a-f]{64}\Z")


class GuardError(RuntimeError):
    """A non-PII failure code; never include a remote response in this error."""


def require(ok: bool, code: str) -> None:
    if not ok:
        raise GuardError(code)


def number(value: object) -> str:
    result = str(value or "")
    require(ID.fullmatch(result) is not None, "INVALID_NUMERIC_ID")
    return result


def email_key(value: str | None) -> str:
    return (value or "").strip().casefold()


def write_private(path: Path, payload: dict) -> None:
    require(path.parent == ROOT / ".runtime", "PRIVATE_PATH_INVALID")
    if path.exists() or path.is_symlink():
        staff.private_file(path)
    fd, temporary = tempfile.mkstemp(prefix="." + path.stem + "-", dir=path.parent)
    temp = Path(temporary)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(staff.canonical(payload) + b"\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temp.unlink(missing_ok=True)


def load_private(path: Path) -> dict | None:
    if not path.exists() and not path.is_symlink():
        return None
    staff.private_file(path)
    found = json.loads(path.read_bytes())
    require(type(found) is dict, "PRIVATE_STATE_INVALID")
    return found


def http_json(component: str, path: str, method: str = "GET",
              body: dict | None = None) -> dict:
    staff.private_file(ROOT / ".runtime/environment.json")
    staff.private_file(ROOT / ".runtime/admin-token.json")
    settings = config()
    require(Path(str(settings.get("project_root", ""))).resolve() == ROOT.resolve(),
            "RUNTIME_ROOT_CHANGED")
    port = settings["corteza_port"] if component == "native" else settings["domain_port"]
    prefix = "/api" if component == "native" else ""
    token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}{prefix}{path}",
        method=method, data=None if body is None else staff.canonical(body),
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json",
                 "Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=135) as response:
            payload = json.load(response)
    except urllib.error.HTTPError as error:
        raise GuardError(f"{component.upper()}_HTTP_{error.code}") from None
    except (urllib.error.URLError, TimeoutError):
        raise GuardError(f"{component.upper()}_OUTCOME_UNKNOWN") from None
    require(type(payload) is dict and not payload.get("error") and
            payload.get("ok") is not False, f"{component.upper()}_ERROR")
    return payload.get("response", payload) if component == "native" else payload


def users() -> list[dict]:
    # Fixed SQL; no email or XLSX data is interpolated into a query.
    raw = query("SELECT coalesce(json_agg(json_build_object('id',id::text,"
                "'email',email,'handle',handle,'kind',kind,'suspended',suspended_at IS NOT NULL)),"
                "'[]'::json) FROM users WHERE deleted_at IS NULL")
    return json.loads(raw)


def memberships(user_id: str) -> set[str]:
    uid = number(user_id)
    raw = query("SELECT coalesce(json_agg(r.handle),'[]'::json) FROM role_members m "
                "JOIN roles r ON r.id=m.rel_role AND r.deleted_at IS NULL "
                f"WHERE m.rel_resource='corteza::system:user/{uid}'")
    return set(json.loads(raw))


def receipt(operation_key: str, actor_id: str, envelope: dict) -> dict | None:
    require(KEY.fullmatch(operation_key) is not None, "OPERATION_KEY_INVALID")
    raw = query("SELECT coalesce(json_agg(json_build_object('actor',actor_id::text,"
                "'command',command,'hash',request_hash,'status',status,"
                "'response',response,'operationId',operation_id::text)), '[]'::json) "
                "FROM epilaniya_command_receipts WHERE network_id=" + NETWORK +
                " AND operation_key='" + operation_key + "'")
    found = json.loads(raw)
    require(len(found) <= 1, "RECEIPT_DUPLICATE")
    if not found:
        return None
    entry = found[0]
    expected_hash = staff.sha(staff.canonical({"code": "WF-29",
                                               "request": envelope["request"]}))
    require(entry["actor"] == actor_id and entry["command"] == "WF-29" and
            entry["hash"] == expected_hash, "RECEIPT_CONTEXT_CONFLICT")
    require(entry["status"] == 200 and type(entry["response"]) is dict and
            entry["response"].get("ok") is True,
            "WF29_REJECTED_REVIEW_RECEIPT")
    return entry


def key_for(kind: str, row: dict, request: dict) -> str:
    return "working-access:" + staff.sha(staff.canonical({
        "plan": staff.APPROVED_PLAN_SHA256, "kind": kind,
        "sourceRow": row["sourceRow"], "request": request}))


def handle_for(row: dict) -> str:
    return "epilaniya-working-" + str(row["sourceRow"]) + "-" + staff.sha(
        staff.canonical({"source": staff.SOURCE_SHA256, "row": row["sourceRow"]}))[:12]


def plan_context(xlsx: Path | None) -> tuple[dict, str, list[dict], Path, dict]:
    plan, plan_sha, rows, source = staff.load_plan(xlsx)
    require(staff.approved(rows, plan["state"]) and
            Counter(row["approvedPosition"] for row in rows) == COUNTS and
            all(row["approvedStatus"] == "active" for row in rows),
            "ACCESS_ROSTER_NOT_APPROVED")
    staff.private_file(staff.LEDGER)
    imported = json.loads(staff.LEDGER.read_bytes())
    require(imported.get("format") == staff.FORMAT and
            imported.get("planSha256") == plan_sha and
            imported.get("sourceSha256") == staff.SOURCE_SHA256 and
            imported.get("networkId") == NETWORK and
            imported.get("backupReference") and
            type(imported.get("staff")) is dict and
            set(imported["staff"]) == {str(row["sourceRow"]) for row in rows},
            "STAFF_IMPORT_INCOMPLETE")
    for row in rows:
        number(imported["staff"][str(row["sourceRow"])].get("recordId"))
    return plan, plan_sha, rows, source, imported


def role_catalog() -> tuple[dict, dict]:
    catalog = http_json("domain", f"/v1/access?networkId={NETWORK}")
    schema = http_json("domain", f"/v1/schema?networkId={NETWORK}")
    require("WF-29" in schema.get("permissions", {}).get("actions", []),
            "ACTOR_LACKS_WF29")
    roles = {entry["handle"]: entry for entry in catalog["roles"]}
    for handle in ROLE_BY_POSITION.values():
        role = roles.get(handle)
        require(role is not None and role.get("protected") is False and
                ID.fullmatch(str(role.get("roleID", ""))) is not None,
                "TARGET_ROLE_UNAVAILABLE")
        policy = role["permissions"]
        require(type(policy.get("readableModules")) is list and
                bool(policy["readableModules"]) and
                type(policy.get("actions")) is dict,
                "TARGET_ROLE_POLICY_UNAVAILABLE")
        if handle in {"epilaniya-master", "epilaniya-administrator",
                      "epilaniya-call-center"}:
            require(policy.get("allBranches") is False,
                    "TARGET_ROLE_BRANCH_POLICY_CHANGED")
        if handle == "epilaniya-master":
            require(policy.get("ownEmployeeOnly") is True and
                    policy.get("allEmployees") is False,
                    "MASTER_EMPLOYEE_SCOPE_CHANGED")
        else:
            require(policy.get("ownEmployeeOnly") is False and
                    policy.get("allEmployees") is
                    (handle in {"epilaniya-administrator", "epilaniya-manager"}),
                    "TARGET_EMPLOYEE_SCOPE_CHANGED")
        require(policy.get("actions", {}).get("WF-29") != "allow",
                "TARGET_ROLE_GRANTS_WF29")
    return catalog, roles


def no_user_create_automation() -> None:
    table = query("SELECT to_regclass('public.automation_triggers')::text")
    require(table == "automation_triggers", "TRIGGER_PREFLIGHT_UNAVAILABLE")
    count = int(query("SELECT count(*) FROM automation_triggers WHERE enabled IS TRUE "
                      "AND deleted_at IS NULL AND (resource_type ILIKE '%system:user%' "
                      "OR resource_type='*')"))
    require(count == 0, "USER_AUTOMATION_PRESENT_NO_MAIL_GUARANTEE")


def expected_branches(row: dict, imported: dict, state: dict) -> set[str]:
    if row["crmBranchId"] is None:
        require(row["approvedPosition"] in {"РОП", "Менеджер"},
                "REMOTE_ROLE_MISMATCH")
        return {str(branch_id) for branch_id in state["links"].values()}
    require(row["approvedPosition"] in {"Мастер", "Администратор"},
            "PHYSICAL_ROLE_MISMATCH")
    return {str(row["crmBranchId"])}


def verify_staff(rows: list[dict], imported: dict, ledger: dict | None) -> dict:
    state = staff.live_state(rows)
    require(len(state["employees"]) == 24, "WORKING_EMPLOYEE_COUNT_CHANGED")
    positions = {name: staff.matching_position(state, spec)
                 for name, spec in staff.position_specs(rows).items()}
    require(all(positions.values()), "WORKING_POSITIONS_CHANGED")
    for row in rows:
        source_row = str(row["sourceRow"])
        employee = staff.identity_match(state, row)
        require(employee is not None and
                employee["id"] == imported["staff"][source_row]["recordId"] and
                value(employee, "network_id") == NETWORK and
                value(employee, "position_id") == positions[row["approvedPosition"]]["id"] and
                value(employee, "status") == "active" and
                email_key(value(employee, "email")) == email_key(row["email"]),
                "WORKING_EMPLOYEE_CHANGED")
        linked = value(employee, "user_id")
        expected_user = (ledger or {}).get("rows", {}).get(source_row, {}).get("userId")
        require(linked in (None, "", expected_user), "EMPLOYEE_USER_COLLISION")
        grants = [item for item in state["assignments"]
                  if value(item, "employee_id") == employee["id"]]
        required = expected_branches(row, imported, state)
        observed = {str(value(item, "branch_id")) for item in grants
                    if staff.active(value(item, "active"))}
        if row["crmBranchId"] is None and not linked:
            require(not grants, "REMOTE_BRANCH_PREMATURE")
        else:
            require(observed == required and len(grants) == len(required) and
                    all(staff.active(value(item, "active")) and
                        value(item, "valid_from") == imported["validFrom"] and
                        value(item, "valid_to") in (None, "") and
                        not staff.active(value(item, "can_receive_visits"))
                        for item in grants), "EMPLOYEE_BRANCH_SCOPE_CHANGED")
        require(not any(value(item, "employee_id") == employee["id"]
                        for handle in ("services", "intervals")
                        for item in state[handle]), "EMPLOYEE_BOOKING_FACTS_PRESENT")
    return state


def verify_account(user_id: str, row: dict) -> None:
    native = http_json("native", f"/system/users/{number(user_id)}")
    require(native.get("userID") == user_id and
            email_key(native.get("email")) == email_key(row["email"]) and
            native.get("handle") == handle_for(row) and
            native.get("kind") in (None, "") and
            native.get("emailConfirmed") is True and
            not native.get("suspendedAt") and not native.get("deletedAt"),
            "NATIVE_USER_READBACK_CHANGED")


def current_account(row: dict, ledger: dict | None, native_users: list[dict]) -> str | None:
    source_row = str(row["sourceRow"])
    expected_id = (ledger or {}).get("rows", {}).get(source_row, {}).get("userId")
    matches = [user for user in native_users if
               email_key(user.get("email")) == email_key(row["email"]) or
               user.get("handle") == handle_for(row)]
    require(len(matches) <= 1, "NATIVE_USER_COLLISION")
    if not matches:
        require(not expected_id, "LEDGER_USER_DISAPPEARED")
        return None
    found = matches[0]
    require((ledger or {}).get("rows", {}).get(source_row, {}).get("create") and
            email_key(found["email"]) == email_key(row["email"]) and
            found["handle"] == handle_for(row) and
            found["kind"] in (None, "") and not found["suspended"] and
            (not expected_id or expected_id == found["id"]),
            "PREEXISTING_USER_REQUIRES_REVIEW")
    verify_account(found["id"], row)
    return found["id"]


def preflight(rows: list[dict], imported: dict, ledger: dict | None) -> tuple[dict, dict, list[dict]]:
    no_user_create_automation()
    catalog, roles = role_catalog()
    state = verify_staff(rows, imported, ledger)
    native_users = users()
    for row in rows:
        uid = current_account(row, ledger, native_users)
        if uid:
            member = memberships(uid)
            target = ROLE_BY_POSITION[row["approvedPosition"]]
            require(member.issubset({target, "epilaniya-application-guard"}),
                    "USER_MEMBERSHIP_COLLISION")
    return catalog, roles, native_users


def context_ledger(plan_sha: str, imported: dict) -> dict:
    identity = http_json("domain", "/v1/me")
    return {"format": FORMAT, "planSha256": plan_sha,
            "sourceSha256": staff.SOURCE_SHA256, "networkId": NETWORK,
            "staffValidFrom": imported["validFrom"],
            "actorId": number(identity.get("userId")),
            "backupReference": None, "rows": {}}


def load_ledger(plan_sha: str, imported: dict) -> dict | None:
    found = load_private(LEDGER)
    if found is None:
        return None
    context = context_ledger(plan_sha, imported)
    require(all(found.get(key) == val for key, val in context.items()
                if key not in ("backupReference", "rows")) and
            type(found.get("rows")) is dict,
            "ACCESS_LEDGER_CONTEXT_CHANGED")
    return found


def secrets_file(plan_sha: str, create: bool) -> dict | None:
    found = load_private(SECRETS)
    if found is None and create:
        found = {"format": FORMAT, "planSha256": plan_sha, "passwords": {}}
        write_private(SECRETS, found)
    if found is not None:
        require(found.get("format") == FORMAT and found.get("planSha256") == plan_sha and
                type(found.get("passwords")) is dict,
                "ACCESS_SECRETS_CONTEXT_CHANGED")
    return found


def persisted_intent(ledger: dict, group: str, row: dict, request: dict) -> dict:
    source_row = str(row["sourceRow"])
    entry = ledger["rows"].setdefault(source_row, {})
    envelope = {"operationKey": key_for(group, row, request), "request": request}
    old = entry.get(group)
    if old is None:
        entry[group] = envelope
        write_private(LEDGER, ledger)
    else:
        require(old == envelope, "WF29_INTENT_CHANGED")
    return envelope


def execute_wf29(envelope: dict, actor_id: str) -> dict:
    key = envelope["operationKey"]
    found = receipt(key, actor_id, envelope)
    if found is None:
        require(KEY.fullmatch(key) is not None, "OPERATION_KEY_INVALID")
        try:
            http_json("domain", "/v1/actions/WF-29", "POST", envelope)
        except GuardError as exc:
            # The native workflow may have committed despite a lost response.
            if receipt(key, actor_id, envelope) is None:
                raise GuardError("WF29_OUTCOME_UNKNOWN_RETRY_SAME_ENVELOPE") from exc
        found = receipt(key, actor_id, envelope)
    require(found is not None, "WF29_OUTCOME_UNKNOWN_RETRY_SAME_ENVELOPE")
    return found


def ensure_user(row: dict, ledger: dict, passwords: dict) -> str:
    source_row = str(row["sourceRow"])
    entry = ledger["rows"].setdefault(source_row, {})
    create = {"email": row["email"], "name": row["fullName"],
              "handle": handle_for(row)}
    require(entry.get("create") in (None, create), "USER_CREATE_INTENT_CHANGED")
    if entry.get("create") is None:
        entry["create"] = create
        write_private(LEDGER, ledger)
    if source_row not in passwords["passwords"]:
        passwords["passwords"][source_row] = secrets.token_urlsafe(32) + "Aa1!"
        write_private(SECRETS, passwords)
    found = current_account(row, ledger, users())
    if found is None:
        no_user_create_automation()
        try:
            http_json("native", "/system/users/", "POST", create)
        except GuardError as exc:
            found = current_account(row, ledger, users())
            if found is None:
                raise GuardError("USER_CREATE_OUTCOME_UNKNOWN_RETRY_SAME_BODY") from exc
        found = current_account(row, ledger, users())
    require(found is not None, "USER_CREATE_READBACK_MISSING")
    if entry.get("userId") is None:
        entry["userId"] = found
        write_private(LEDGER, ledger)
    require(entry["userId"] == found, "USER_ID_CHANGED")
    if entry.get("passwordSet") is not True:
        # Same persisted password can safely be submitted again after timeout.
        http_json("native", f"/system/users/{found}/password", "POST",
                  {"password": passwords["passwords"][source_row]})
        entry["passwordSet"] = True
        write_private(LEDGER, ledger)
    verify_account(found, row)
    return found


def ensure_bind(row: dict, imported: dict, ledger: dict, user_id: str) -> None:
    source_row = str(row["sourceRow"])
    employee_id = imported["staff"][source_row]["recordId"]
    state = staff.live_state([row])
    employee = staff.identity_match(state, row)
    require(employee is not None and employee["id"] == employee_id,
            "EMPLOYEE_BIND_TARGET_CHANGED")
    linked = value(employee, "user_id")
    entry = ledger["rows"][source_row]
    if linked == user_id:
        require(entry.get("bind") is not None, "EMPLOYEE_LINK_WITHOUT_RECEIPT")
        saved = entry["bind"]["request"]
        require(saved.get("networkId") == NETWORK and
                saved.get("employeeId") == employee_id and
                saved.get("userId") == user_id,
                "EMPLOYEE_BIND_INTENT_CHANGED")
        if row["crmBranchId"] is None:
            expected = [{"branchId": branch_id,
                         "validFrom": imported["validFrom"],
                         "canReceiveVisits": False}
                        for branch_id in sorted(set(state["links"].values()))]
            require(saved.get("branches") == expected,
                    "REMOTE_BRANCH_INTENT_CHANGED")
        else:
            require("branches" not in saved, "PHYSICAL_BRANCH_INTENT_CHANGED")
        found = execute_wf29(entry["bind"], ledger["actorId"])
        verify_staff_row_grants(state, row, imported, employee)
        require(query("SELECT state FROM epilaniya_access_changes WHERE id=" +
                      number(found["operationId"])) == "applied",
                "EMPLOYEE_SCOPE_SYNC_PENDING")
        return
    require(linked in (None, ""), "EMPLOYEE_USER_COLLISION")
    require(entry.get("bind") is None or
            entry["bind"]["request"].get("expectedRevision") == employee["revision"],
            "EMPLOYEE_REVISION_CHANGED")
    request = {"networkId": NETWORK, "employeeId": employee_id,
               "userId": user_id, "expectedRevision": employee["revision"]}
    if row["crmBranchId"] is None:
        request["branches"] = [{"branchId": branch_id,
                               "validFrom": imported["validFrom"],
                               "canReceiveVisits": False}
                              for branch_id in sorted(set(state["links"].values()))]
    envelope = persisted_intent(ledger, "bind", row, request)
    found = execute_wf29(envelope, ledger["actorId"])
    require(str(found["response"].get("result", {}).get("employee", {}).get("recordID")) == employee_id,
            "EMPLOYEE_BIND_RECEIPT_CHANGED")
    state = staff.live_state([row])
    actual = staff.identity_match(state, row)
    require(actual is not None and value(actual, "user_id") == user_id,
            "EMPLOYEE_BIND_READBACK_MISSING")
    verify_staff_row_grants(state, row, imported, actual)
    scope_state = query("SELECT state FROM epilaniya_access_changes WHERE id=" +
                        number(found["operationId"]))
    require(scope_state == "applied", "EMPLOYEE_SCOPE_SYNC_PENDING")


def verify_staff_row_grants(state: dict, row: dict, imported: dict,
                            employee: dict) -> None:
    expected = expected_branches(row, imported, state)
    grants = [item for item in state["assignments"]
              if value(item, "employee_id") == employee["id"]]
    require(len(grants) == len(expected) and
            {str(value(item, "branch_id")) for item in grants} == expected and
            all(staff.active(value(item, "active")) and
                value(item, "valid_from") == imported["validFrom"] and
                value(item, "valid_to") in (None, "") and
                not staff.active(value(item, "can_receive_visits"))
                for item in grants), "EMPLOYEE_BRANCH_SCOPE_CHANGED")


def ensure_role(row: dict, ledger: dict, role: dict, user_id: str) -> None:
    source_row = str(row["sourceRow"])
    entry = ledger["rows"][source_row]
    target = ROLE_BY_POSITION[row["approvedPosition"]]
    catalog = http_json("domain", f"/v1/access?networkId={NETWORK}")
    available = next((item for item in catalog["users"] if item["userId"] == user_id), None)
    require(available is not None, "ACCESS_USER_NOT_VISIBLE")
    if entry.get("assign") is None:
        require(not available["roles"], "PREEXISTING_MANAGED_ROLE")
        request = {"networkId": NETWORK, "mode": "access_assign_roles",
                   "userId": user_id, "roleIds": [role["roleID"]],
                   "expectedVersion": available["version"]}
        envelope = persisted_intent(ledger, "assign", row, request)
    else:
        envelope = entry["assign"]
        require(envelope["request"]["roleIds"] == [role["roleID"]] and
                envelope["request"]["userId"] == user_id,
                "ROLE_ASSIGNMENT_INTENT_CHANGED")
    found = execute_wf29(envelope, ledger["actorId"])
    change_id = number(found["operationId"])
    change = http_json("domain", f"/v1/access/changes/{change_id}?networkId={NETWORK}")
    require(change.get("changeId") == change_id, "ACCESS_CHANGE_READBACK_MISSING")
    require(change.get("state") == "applied", "ACCESS_CHANGE_NOT_APPLIED_RETRY_SAME_ENVELOPE")
    require(change.get("result", {}).get("userId") == user_id and
            change["result"].get("requiresFreshLogin") is True,
            "ACCESS_CHANGE_RESULT_CHANGED")
    member = memberships(user_id)
    require(target in member and member.issubset({target, "epilaniya-application-guard"}),
            "NATIVE_MEMBERSHIP_READBACK_CHANGED")
    after = http_json("domain", f"/v1/access?networkId={NETWORK}")
    found_user = next((item for item in after["users"] if item["userId"] == user_id), None)
    require(found_user is not None and found_user["roles"] == [role["roleID"]],
            "DOMAIN_MEMBERSHIP_READBACK_CHANGED")


def preview(rows: list[dict], imported: dict, ledger: dict | None) -> dict:
    try:
        _, _, native_users = preflight(rows, imported, ledger)
        existing = sum(current_account(row, ledger, native_users) is not None
                       for row in rows)
        return {"mode": "preview", "rows": 24, "existingAccounts": existing,
                "roleCounts": dict(COUNTS), "physicalOwnBranch": 21,
                "remoteFourBranches": 3, "applyEligible": True}
    except Exception as exc:
        code = str(exc) if isinstance(exc, (GuardError, staff.GuardError)) else type(exc).__name__
        return {"mode": "preview", "rows": 24, "applyEligible": False,
                "blocker": code}


def apply(plan_sha: str, rows: list[dict], source: Path, imported: dict) -> dict:
    lock_fd = os.open(LOCK, os.O_WRONLY | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        ledger = load_ledger(plan_sha, imported)
        _, roles, _ = preflight(rows, imported, ledger)
        staff.recheck_source(plan_sha, source)
        if ledger is None:
            ledger = context_ledger(plan_sha, imported)
            write_private(LEDGER, ledger)
        passwords = secrets_file(plan_sha, create=False)
        if passwords is None:
            require(not ledger["rows"], "ACCESS_SECRETS_DISAPPEARED")
            passwords = secrets_file(plan_sha, create=True)
        require(passwords is not None, "ACCESS_SECRETS_MISSING")
        for row in rows:
            source_row = str(row["sourceRow"])
            if source_row not in passwords["passwords"]:
                require(not ledger["rows"].get(source_row, {}).get("passwordSet"),
                        "ACCOUNT_PASSWORD_SECRET_MISSING")
                passwords["passwords"][source_row] = secrets.token_urlsafe(32) + "Aa1!"
        write_private(SECRETS, passwords)
        if ledger["backupReference"] is None:
            ledger["backupReference"] = backup()
            write_private(LEDGER, ledger)
        for row in sorted(rows, key=lambda item: item["sourceRow"]):
            staff.recheck_source(plan_sha, source)
            user_id = ensure_user(row, ledger, passwords)
            ensure_bind(row, imported, ledger, user_id)
            ensure_role(row, ledger, roles[ROLE_BY_POSITION[row["approvedPosition"]]], user_id)
        catalog, current_roles, native_users = preflight(rows, imported, ledger)
        visible = {item["userId"]: item for item in catalog["users"]}
        for row in rows:
            user_id = ledger["rows"][str(row["sourceRow"])]["userId"]
            target = ROLE_BY_POSITION[row["approvedPosition"]]
            member_roles = memberships(user_id)
            require(current_account(row, ledger, native_users) == user_id and
                    target in member_roles and
                    member_roles.issubset({target, "epilaniya-application-guard"}) and
                    visible.get(user_id, {}).get("roles") ==
                    [current_roles[target]["roleID"]],
                    "FINAL_ACCESS_READBACK_CHANGED")
        return {"mode": "applied", "verifiedAccounts": 24,
                "verifiedRoleCounts": dict(COUNTS), "physicalOwnBranch": 21,
                "remoteFourBranches": 3, "invitationsSent": 0,
                "backupCreated": True}
    finally:
        os.close(lock_fd)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--preview", action="store_true", help="read-only (default)")
    mode.add_argument("--apply", action="store_true", help="approved live change")
    parser.add_argument("--source-xlsx", type=Path,
                        help="private host-local copy of the checksum-pinned XLSX")
    args = parser.parse_args()
    try:
        _, plan_sha, rows, source, imported = plan_context(args.source_xlsx)
        ledger = load_ledger(plan_sha, imported)
        result = apply(plan_sha, rows, source, imported) if args.apply else preview(rows, imported, ledger)
        print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    except Exception as exc:
        code = str(exc) if isinstance(exc, (GuardError, staff.GuardError)) else type(exc).__name__
        print(json.dumps({"ok": False, "error": code}, ensure_ascii=False))
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
