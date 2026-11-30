#!/usr/bin/env python3
"""Guarded preview/resume for two indirect YCLIENTS staff-service candidates.

Run on the CRM host. The default preview is read-only. The pinned private plan
currently says ``preview_only``; --apply is intentionally disabled until the
owner-approved replacement plan has a new SHA-256 pinned in this file. Even then
this script only creates employee_services config rows. It does not grant the
ability to receive visits, create shifts or visits, or publish online booking.

POST /v1/records is not an idempotent command API. Persist the exact intent
before each POST, rely on the domain unique(employee_id, service_id) index,
and reconcile exact database/API readback before any retry after an unknown
outcome. No source-provider API is used.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
import csv
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from scripts.config.common import config, query, read_json  # noqa: E402
from scripts.migration import run_working_staff as staff  # noqa: E402
from scripts.migration.yclients.live_catalog import backup, in_network, mapping, value  # noqa: E402

NETWORK = "515236727552475137"
PRIVATE = ROOT / ".runtime/working-launch-20260927"
PLAN = PRIVATE / "staff-service-crosswalk-approved-2-20260928.json"
LEDGER = PRIVATE / "staff-service-candidates-ledger.json"
LOCK = PRIVATE / "staff-service-candidates.lock"
FORMAT = "epilaniya.staff-service-candidates-runner.v1"
PLAN_FORMAT = "epilaniya.staff-service-crosswalk.preview.v1"
PREVIEW_PLAN_SHA256 = "2f1183c15b44ff70e914267715ab8c3c05cda2a51d85b3dd0659ff6c6c8d01f7"
# Set this only after explicit approval, replacing the private plan with the
# approved state and reviewing the exact new bytes. A CLI argument cannot
# approve an arbitrary plan.
APPROVED_PLAN_SHA256: str | None = "1e03b703d8635aa2837b30f1baf1b3a7e800c0e2c002fcd14cf9fa027c4b45de"
APPROVED_STATE = "approved_indirect_service_assignments"
PINNED_PROVENANCE = {
    "staffPlanSha256": "ac7d065d7244ef3bf46e94220a7151c3d6ab4d20102be75c18c255ac23f26b3f",
    "staffWorkbookSha256": "61921b3a6d93bc522f3438e010cc48738103c1578cbc3545af03a87aa614fe73",
    "serviceCsvBranch705004Sha256": "89a5ebf4ba9183b22e32479dd189050e990eb2b789909c250332f00faeb5edf7",
    "serviceDraftSha256": "7886f4ade47b80f68bb1e869cdf2afe74c6d988c20bd204bd4c9e52c62a49c02",
    "priorPublicCandidateArtifactSha256": "41d3cc47f7264fb14dbf8a29ae084bc8cee7f01c20f7b3f03239ddd2159aeda3",
    "crosswalkArtifactSha256": "01ebd936f9ecbc1d19be081be2da0cadf78545077d9046d36ae5d406fd50612f",
}
SOURCES = {
    "staffPlanSha256": PRIVATE / "staff-plan.json",
    "serviceCsvBranch705004Sha256": ROOT / ".runtime/handoff-20260925/yclients-services/services (3).csv",
    "serviceDraftSha256": ROOT / ".runtime/handoff-20260925/yclients-services-draft.json",
    "priorPublicCandidateArtifactSha256": ROOT / ".runtime/handoff-20260925/employee-preflight/public-staff-candidates-20260927.json",
    "crosswalkArtifactSha256": PRIVATE / "staff-crosswalk-source-only-20260927.json",
}
EXPECTED = {20: ("705004", "4135968", 45), 22: ("705004", "2870047", 19)}
BRANCH_ID = "8000000000000001338"
ID = re.compile(r"[1-9][0-9]*\Z")
SHA = re.compile(r"[0-9a-f]{64}\Z")


class GuardError(RuntimeError):
    """A non-PII diagnostic code."""


def require(ok: bool, code: str) -> None:
    if not ok:
        raise GuardError(code)


def canonical(data: object) -> bytes:
    return json.dumps(data, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def number(raw: object) -> str:
    result = str(raw or "")
    require(ID.fullmatch(result) is not None, "INVALID_NUMERIC_ID")
    return result


def private_file(path: Path) -> bytes:
    require(path.resolve().is_relative_to((ROOT / ".runtime").resolve()) and
            path.is_file() and not path.is_symlink() and
            path.stat().st_mode & 0o077 == 0, "PRIVATE_SOURCE_REQUIRED")
    return path.read_bytes()


def source_paths() -> dict[str, Path]:
    # The host has a copy in the working-launch directory; local preparation
    # retains the identical original under handoff. Only these fixed paths.
    candidates = (PRIVATE / "staff-source.xlsx",
                  ROOT / ".runtime/handoff-20260925/Сотрудники Эпилания (2).xlsx")
    workbook = next((path for path in candidates if path.is_file()), None)
    require(workbook is not None, "STAFF_WORKBOOK_MISSING")
    return {**SOURCES, "staffWorkbookSha256": workbook}


def source_proof(plan: dict) -> dict[str, Path]:
    require(plan.get("provenance") == {**PINNED_PROVENANCE,
                                       "importedVisitsCompared": 16745},
            "PLAN_PROVENANCE_CHANGED")
    paths = source_paths()
    for label, path in paths.items():
        require(sha(private_file(path)) == PINNED_PROVENANCE[label],
                "SOURCE_HASH_CHANGED_" + label)
    # The approved staff roster's five original cells are checked again, not
    # merely its file hash. This also rejects a stale staff-plan interpretation.
    _, staff_hash, staff_rows, _ = staff.load_plan(paths["staffWorkbookSha256"])
    require(staff_hash == PINNED_PROVENANCE["staffPlanSha256"] and
            len(staff_rows) == 24, "APPROVED_STAFF_PLAN_CHANGED")
    return paths


def parse_source_memberships(paths: dict[str, Path]) -> tuple[dict[str, set[str]], dict]:
    csv_path = paths["serviceCsvBranch705004Sha256"]
    membership: dict[str, set[str]] = defaultdict(set)
    with csv_path.open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream)
        require(reader.fieldnames is not None and
                {"ID", "ID мастеров"}.issubset(reader.fieldnames),
                "SERVICE_CSV_COLUMNS_CHANGED")
        rows = list(reader)
    require(len(rows) == 213, "SERVICE_CSV_ROW_COUNT_CHANGED")
    for row in rows:
        service_id = number(row["ID"])
        for staff_id in re.findall(r"[0-9]+", row["ID мастеров"] or ""):
            membership[staff_id].add(service_id)
    draft = json.loads(private_file(paths["serviceDraftSha256"]))
    require(draft.get("readOnlyDraft") is True and
            draft.get("summary", {}).get("sourceRows") == 928 and
            isinstance(draft.get("offers"), list), "SERVICE_DRAFT_CHANGED")
    offers = {(str(item["sourceBranchId"]), str(item["sourceServiceId"])): item
              for item in draft["offers"]}
    require(len(offers) == len(draft["offers"]), "SERVICE_DRAFT_DUPLICATE")
    return membership, offers


def load_plan(*, apply: bool) -> tuple[dict, str, list[dict]]:
    require(PRIVATE.is_dir() and not PRIVATE.is_symlink() and
            PRIVATE.stat().st_mode & 0o077 == 0, "PRIVATE_DIRECTORY_REQUIRED")
    raw = private_file(PLAN)
    plan_hash = sha(raw)
    require(plan_hash in {PREVIEW_PLAN_SHA256, APPROVED_PLAN_SHA256},
            "PLAN_SHA256_NOT_PINNED")
    plan = json.loads(raw)
    require(type(plan) is dict and plan.get("format") == PLAN_FORMAT and
            str(plan.get("networkId")) == NETWORK and
            plan.get("identityProof") == "indirect" and
            type(plan.get("rows")) is list and len(plan["rows"]) == 2,
            "PLAN_CONTEXT_CHANGED")
    safety = plan.get("safety")
    require(type(safety) is dict and safety.get("canReceiveVisits") is False and
            safety.get("onlineAvailable") is False and
            safety.get("workIntervalsCreated") is False and
            safety.get("excludeAllOtherWorkbookRows") is True and
            safety.get("noCrmWritesPerformed") is True and
            safety.get("requiresRevalidationBeforeAnyBookingOrPublish") is True,
            "PLAN_SAFETY_CHANGED")
    if apply:
        require(APPROVED_PLAN_SHA256 is not None and
                SHA.fullmatch(APPROVED_PLAN_SHA256) is not None and
                plan_hash == APPROVED_PLAN_SHA256 and
                plan.get("state") == APPROVED_STATE and
                safety.get("candidateOnly") is False,
                "OWNER_APPROVAL_NOT_PINNED")
        require(plan.get("authorization") == {
            "basis": "Owner direction: надо сопоставить как то как есть",
            "requestId": "c0a9041257644b2881f2",
            "scope": "exactly 2 indirect candidate employees and 64 employee_services; no booking enablement",
            "identityProof": "indirect",
        }, "AUTHORIZATION_CONTEXT_CHANGED")
    else:
        require((plan_hash == PREVIEW_PLAN_SHA256 and
                 plan.get("state") == "preview_only" and
                 safety.get("candidateOnly") is True) or
                (APPROVED_PLAN_SHA256 is not None and
                 plan_hash == APPROVED_PLAN_SHA256 and
                 plan.get("state") == APPROVED_STATE and
                 safety.get("candidateOnly") is False),
                "PLAN_STATE_CHANGED")
    summary = plan.get("summary")
    require(type(summary) is dict and
            summary.get("candidateEmployees") == 2 and
            summary.get("candidateServiceAssignments") == 64 and
            summary.get("crmWrites") == 0 and
            summary.get("excludedWorkbookRows") == 22 and
            summary.get("identityDirectlyVerified") == 0 and
            summary.get("identityIndirectlyCorroborated") == 2 and
            summary.get("onlineOffersEnabled") == 0,
            "PLAN_SUMMARY_CHANGED")
    paths = source_proof(plan)
    membership, draft_offers = parse_source_memberships(paths)
    rows = sorted(plan["rows"], key=lambda row: row["sourceRow"])
    require({row.get("sourceRow") for row in rows} == set(EXPECTED),
            "PLAN_STAFF_COHORT_CHANGED")
    all_pairs: set[tuple[str, str]] = set()
    for row in rows:
        branch, staff_id, count = EXPECTED[row["sourceRow"]]
        require(row.get("sourceBranchId") == branch and
                row.get("sourceStaffId") == staff_id and
                row.get("sourceCsvSha256") ==
                PINNED_PROVENANCE["serviceCsvBranch705004Sha256"] and
                row.get("identityProof") == "indirect" and
                row.get("proposedEmployeeServiceActive") is True and
                row.get("canReceiveVisits") is False and
                row.get("branchAssignmentCanReceiveVisits") is False and
                row.get("allMatchedOffersOnlineAvailable") is False and
                row.get("existingEmployeeServices") == 0 and
                type(row.get("serviceAssignments")) is list and
                len(row["serviceAssignments"]) == count,
                "PLAN_STAFF_ROW_CHANGED")
        number(row.get("employeeId"))
        number(row.get("branchAssignmentId"))
        require(type(row.get("employeeRevision")) is int and
                type(row.get("branchAssignmentRevision")) is int and
                row.get("branchAssignmentValidFrom") == "2026-09-28",
                "PLAN_STAFF_REVISION_CHANGED")
        seen_services: set[str] = set()
        for item in row["serviceAssignments"]:
            source_service = number(item.get("sourceServiceId"))
            crm_service = number(item.get("crmServiceId"))
            number(item.get("crmOfferId"))
            require(type(item.get("crmServiceRevision")) is int and
                    type(item.get("crmOfferRevision")) is int and
                    source_service not in seen_services and
                    source_service in membership[staff_id] and
                    staff_id in draft_offers[(branch, source_service)]["sourceStaffIds"],
                    "PLAN_SERVICE_NOT_PROVEN_BY_SOURCE")
            seen_services.add(source_service)
            pair = (row["employeeId"], crm_service)
            require(pair not in all_pairs, "PLAN_EMPLOYEE_SERVICE_DUPLICATE")
            all_pairs.add(pair)
    require(len(all_pairs) == 64, "PLAN_SERVICE_COUNT_CHANGED")
    return plan, plan_hash, rows


def invariant_snapshot() -> tuple[str, dict]:
    handles = ("employee_branches", "service_offers", "work_intervals",
               "visits", "reservations", "booking_policies", "booking_links")
    rows = {handle: sorted(in_network(handle, NETWORK), key=lambda item: item["id"])
            for handle in handles}
    require(len(rows["employee_branches"]) == 33 and
            all(value(row, "can_receive_visits") in (False, "0", "false")
                for row in rows["employee_branches"]),
            "CAN_RECEIVE_VISITS_CHANGED")
    require(len(rows["service_offers"]) == 326 and
            all(value(row, "online_available") in (False, "0", "false")
                for row in rows["service_offers"]),
            "ONLINE_OFFERS_CHANGED")
    require(all(not rows[handle] for handle in
                ("work_intervals", "visits", "reservations",
                 "booking_policies", "booking_links")),
            "BOOKING_FACTS_PRESENT")
    stable = {handle: [{"id": row["id"], "revision": row["revision"],
                       "values": row["values"]} for row in batch]
              for handle, batch in rows.items()}
    return sha(canonical(stable)), {handle: len(batch) for handle, batch in rows.items()}


def unique_index() -> None:
    registry = read_json(ROOT / "config/generated/registry.json")
    module = registry["modules"]["employee_services"]
    require(module.get("uniqueKeys") == [["employee_id", "service_id"]],
            "EMPLOYEE_SERVICE_UNIQUE_CONTRACT_CHANGED")
    index = query("SELECT pg_get_indexdef(to_regclass('public.epi_uq_employee_services_0'))")
    require("CREATE UNIQUE INDEX" in index and
            "employee_id" in index and "service_id" in index and
            str(module["moduleID"]) in index,
            "EMPLOYEE_SERVICE_UNIQUE_INDEX_MISSING")


def http_json(path: str, method: str = "GET", body: dict | None = None) -> dict:
    staff.private_file(ROOT / ".runtime/admin-token.json")
    staff.private_file(ROOT / ".runtime/environment.json")
    settings = config()
    require(Path(str(settings.get("project_root", ""))).resolve() == ROOT.resolve(),
            "RUNTIME_ROOT_CHANGED")
    token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
    request = urllib.request.Request(
        f"http://127.0.0.1:{settings['domain_port']}{path}",
        method=method, data=None if body is None else canonical(body),
        headers={"Authorization": "Bearer " + token,
                 "Content-Type": "application/json", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=45) as response:
            payload = json.load(response)
            require(response.status == (201 if method == "POST" else 200),
                    "DOMAIN_STATUS_CHANGED")
    except urllib.error.HTTPError as exc:
        raise GuardError("DOMAIN_HTTP_" + str(exc.code)) from None
    except (urllib.error.URLError, TimeoutError, ValueError, OSError) as exc:
        raise GuardError("DOMAIN_OUTCOME_UNKNOWN") from exc
    require(type(payload) is dict and payload.get("ok") is not False and
            not payload.get("error"), "DOMAIN_RESULT_INVALID")
    return payload


def owner_actor() -> str:
    identity = http_json("/v1/me")
    actor_id = number(identity.get("userId"))
    schema = http_json(f"/v1/schema?networkId={NETWORK}")
    actor = schema.get("actor", {})
    require(str(actor.get("id")) == actor_id and
            actor.get("networkId") == NETWORK and
            actor.get("superuser") is True and
            "employee_services" in schema.get("permissions", {}).get("editableModules", []),
            "OWNER_AUTH_REQUIRED")
    return actor_id


def live_targets(rows: list[dict], ledger: dict | None) -> tuple[list[dict], dict[str, dict]]:
    unique_index()
    links = mapping(NETWORK, "branches")
    require(links.get("705004") == BRANCH_ID and
            len(set(links.values())) == 4, "SOURCE_BRANCH_MAPPING_CHANGED")
    service_links = mapping(NETWORK, "services")
    offer_links = mapping(NETWORK, "service_offers")
    employees = {item["id"]: item for item in in_network("employees", NETWORK)}
    branches = {item["id"]: item for item in in_network("employee_branches", NETWORK)}
    services = {item["id"]: item for item in in_network("services", NETWORK)}
    offers = {item["id"]: item for item in in_network("service_offers", NETWORK)}
    assignments = in_network("employee_services", NETWORK)
    staff_plan = json.loads(private_file(SOURCES["staffPlanSha256"]))
    source_staff = {item["sourceRow"]: item for item in staff_plan["rows"]}
    expected: list[dict] = []
    for row in rows:
        employee = employees.get(row["employeeId"])
        grant = branches.get(row["branchAssignmentId"])
        source = source_staff.get(row["sourceRow"])
        require(employee is not None and
                employee["revision"] == row["employeeRevision"] and
                value(employee, "status") == "active" and
                source is not None and
                source["crmBranchId"] == BRANCH_ID and
                staff.normalize_name(value(employee, "full_name") or "") ==
                staff.normalize_name(source["fullName"]) and
                staff.normalize_phone(value(employee, "phone")) == source["phone"] and
                (value(employee, "email") or "").casefold() ==
                source["email"].casefold() and
                grant is not None and
                grant["revision"] == row["branchAssignmentRevision"] and
                value(grant, "employee_id") == row["employeeId"] and
                value(grant, "branch_id") == BRANCH_ID and
                value(grant, "valid_from") == row["branchAssignmentValidFrom"] and
                value(grant, "valid_to") in (None, "") and
                value(grant, "active") in (True, "1", "true") and
                value(grant, "can_receive_visits") in (False, "0", "false"),
                "STAFF_LIVE_CONTEXT_CHANGED")
        for item in row["serviceAssignments"]:
            key = str(item["sourceServiceId"])
            target_service = str(item["crmServiceId"])
            offer_key = "705004:" + key
            offer = offers.get(str(item["crmOfferId"]))
            service = services.get(target_service)
            require(service_links.get(key) == target_service and
                    offer_links.get(offer_key) == str(item["crmOfferId"]) and
                    service is not None and
                    service["revision"] == item["crmServiceRevision"] and
                    value(service, "active") in (True, "1", "true") and
                    offer is not None and
                    offer["revision"] == item["crmOfferRevision"] and
                    value(offer, "service_id") == target_service and
                    value(offer, "branch_id") == BRANCH_ID and
                    value(offer, "active") in (True, "1", "true") and
                    value(offer, "online_available") in (False, "0", "false"),
                    "SERVICE_OFFER_LIVE_CONTEXT_CHANGED")
            expected.append({"pairKey": row["employeeId"] + ":" + target_service,
                             "sourceRow": row["sourceRow"],
                             "sourceStaffId": row["sourceStaffId"],
                             "sourceServiceId": key,
                             "employeeId": row["employeeId"],
                             "serviceId": target_service,
                             "offerId": str(item["crmOfferId"]),
                             "body": {"values": {"employee_id": row["employeeId"],
                                                 "service_id": target_service,
                                                 "active": True}}})
    require(len(expected) == 64 and len({item["pairKey"] for item in expected}) == 64,
            "EXPECTED_PAIR_SET_CHANGED")
    require(all(ID.fullmatch(str(value(item, "employee_id") or "")) and
                ID.fullmatch(str(value(item, "service_id") or ""))
                for item in assignments), "EMPLOYEE_SERVICE_ROW_INVALID")
    actual = {str(value(item, "employee_id")) + ":" +
              str(value(item, "service_id")): item for item in assignments}
    require(len(actual) == len(assignments) and
            set(actual).issubset({item["pairKey"] for item in expected}),
            "UNPLANNED_EMPLOYEE_SERVICE_PRESENT")
    saved = (ledger or {}).get("intents", {})
    require(type(saved) is dict, "LEDGER_INTENTS_INVALID")
    for pair, item in actual.items():
        intent = saved.get(pair)
        require(intent is not None and
                intent.get("body") == {"values": {
                    "employee_id": value(item, "employee_id"),
                    "service_id": value(item, "service_id"), "active": True}} and
                value(item, "active") in (True, "1", "true") and
                intent.get("recordId") in (None, item["id"]),
                "EXISTING_ASSIGNMENT_WITHOUT_EXACT_INTENT")
    return expected, actual


def write_ledger(payload: dict) -> None:
    require(LEDGER.parent == PRIVATE, "LEDGER_PATH_CHANGED")
    if LEDGER.exists() or LEDGER.is_symlink():
        private_file(LEDGER)
    fd, path = tempfile.mkstemp(prefix=".staff-service-intent-", dir=PRIVATE)
    temporary = Path(path)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(canonical(payload) + b"\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, LEDGER)
        directory = os.open(PRIVATE, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temporary.unlink(missing_ok=True)


def load_ledger(plan_hash: str, actor_id: str) -> dict | None:
    if not LEDGER.exists() and not LEDGER.is_symlink():
        return None
    data = json.loads(private_file(LEDGER))
    require(type(data) is dict and data.get("format") == FORMAT and
            data.get("networkId") == NETWORK and
            data.get("planSha256") == plan_hash and
            data.get("sourceHashes") == PINNED_PROVENANCE and
            data.get("actorId") == actor_id and
            type(data.get("intents")) is dict and
            SHA.fullmatch(str(data.get("invariantHash", ""))) is not None,
            "LEDGER_CONTEXT_CHANGED")
    return data


def exact_pair(item: dict, actual: dict[str, dict], ledger: dict) -> str | None:
    found = actual.get(item["pairKey"])
    if found is None:
        return None
    intent = ledger["intents"].get(item["pairKey"])
    require(intent is not None and intent.get("body") == item["body"] and
            intent.get("sourceRow") == item["sourceRow"] and
            intent.get("sourceStaffId") == item["sourceStaffId"] and
            intent.get("sourceServiceId") == item["sourceServiceId"] and
            intent.get("offerId") == item["offerId"] and
            intent.get("recordId") in (None, found["id"]) and
            value(found, "active") in (True, "1", "true"),
            "PAIR_READBACK_CONTEXT_CHANGED")
    response = http_json(f"/v1/records/employee_services/{found['id']}?networkId={NETWORK}")
    require(response.get("recordID") == found["id"] and
            response.get("network_id") == NETWORK and
            response.get("employee_id") == item["employeeId"] and
            response.get("service_id") == item["serviceId"] and
            response.get("active") is True,
            "DOMAIN_PAIR_READBACK_MISMATCH")
    return found["id"]


def recheck(plan_hash: str, invariant_hash: str) -> None:
    require(sha(private_file(PLAN)) == plan_hash, "PLAN_BYTES_CHANGED")
    for label, path in source_paths().items():
        require(sha(private_file(path)) == PINNED_PROVENANCE[label],
                "SOURCE_BYTES_CHANGED_" + label)
    current, _ = invariant_snapshot()
    require(current == invariant_hash, "BOOKING_STATE_CHANGED")


def apply_item(item: dict, ledger: dict, plan_hash: str,
               rows: list[dict]) -> bool:
    pair = item["pairKey"]
    intent = ledger["intents"].get(pair)
    if intent is None:
        intent = {key: item[key] for key in
                  ("pairKey", "sourceRow", "sourceStaffId", "sourceServiceId",
                   "employeeId", "serviceId", "offerId", "body")}
        ledger["intents"][pair] = intent
        write_ledger(ledger)  # durable exact body and context BEFORE POST
    else:
        require(all(intent.get(key) == item[key] for key in
                    ("pairKey", "sourceRow", "sourceStaffId", "sourceServiceId",
                     "employeeId", "serviceId", "offerId", "body")),
                "INTENT_BODY_CHANGED")
    require(ledger.get("backupReference"), "BACKUP_REQUIRED")
    recheck(plan_hash, ledger["invariantHash"])
    _, actual = live_targets(rows, ledger)
    found = exact_pair(item, actual, ledger)
    if found:
        if intent.get("recordId") is None:
            intent["recordId"] = found
            write_ledger(ledger)
        return False
    # Domain POST has no idempotency key. The database's exact-pair unique
    # index prevents a second row if the first response was lost. Retry only
    # the identical persisted request; never switch employee/service context.
    for attempt in range(2):
        recheck(plan_hash, ledger["invariantHash"])
        try:
            response = http_json(f"/v1/records/employee_services?networkId={NETWORK}",
                                 "POST", intent["body"])
            require(response.get("network_id") == NETWORK and
                    response.get("employee_id") == item["employeeId"] and
                    response.get("service_id") == item["serviceId"] and
                    response.get("active") is True and
                    ID.fullmatch(str(response.get("recordID", ""))) is not None,
                    "CREATE_RESPONSE_MISMATCH")
        except GuardError as exc:
            # A timeout/409/500 may occur after commit. Re-read first; if
            # absent, allow one exact-body retry under the unique index.
            retryable = str(exc) in ("DOMAIN_OUTCOME_UNKNOWN", "DOMAIN_HTTP_409") or (
                str(exc).startswith("DOMAIN_HTTP_5") and
                str(exc)[-3:].isdigit())
            if not retryable:
                raise
            time.sleep(1)
        _, actual = live_targets(rows, ledger)
        found = exact_pair(item, actual, ledger)
        if found:
            intent["recordId"] = found
            write_ledger(ledger)
            recheck(plan_hash, ledger["invariantHash"])
            return True
        if attempt == 1:
            break
    raise GuardError("POST_OUTCOME_UNKNOWN_RESUME_SAME_LEDGER")


def preview(plan_hash: str, rows: list[dict]) -> dict:
    actor_id = owner_actor()
    ledger = load_ledger(plan_hash, actor_id)
    invariant_hash, counts = invariant_snapshot()
    if ledger is not None:
        require(ledger["invariantHash"] == invariant_hash,
                "BOOKING_STATE_CHANGED")
    expected, actual = live_targets(rows, ledger)
    return {"mode": "preview", "networkId": NETWORK,
            "candidateEmployees": 2, "candidateServiceAssignments": len(expected),
            "alreadyAppliedWithExactIntent": len(actual),
            "pending": len(expected) - len(actual), "protectedState": counts,
            "ownerAuth": True, "sourceAndPlanHashesVerified": True,
            "applyEligible": APPROVED_PLAN_SHA256 is not None and
                             plan_hash == APPROVED_PLAN_SHA256,
            "approvalRequired": not (APPROVED_PLAN_SHA256 is not None and
                                     plan_hash == APPROVED_PLAN_SHA256)}


def apply(plan_hash: str, rows: list[dict]) -> dict:
    fd = os.open(LOCK, os.O_WRONLY | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        actor_id = owner_actor()
        ledger = load_ledger(plan_hash, actor_id)
        invariant_hash, _ = invariant_snapshot()
        if ledger is not None:
            require(ledger["invariantHash"] == invariant_hash,
                    "BOOKING_STATE_CHANGED")
        expected, actual = live_targets(rows, ledger)
        require(not actual or ledger is not None and
                bool(ledger.get("backupReference")),
                "EXISTING_ASSIGNMENTS_BACKUP_REFERENCE_MISSING")
        if ledger is None:
            require(not actual, "PREEXISTING_SERVICE_ASSIGNMENTS")
            ledger = {"format": FORMAT, "networkId": NETWORK,
                      "planSha256": plan_hash,
                      "sourceHashes": PINNED_PROVENANCE,
                      "actorId": actor_id,
                      "invariantHash": invariant_hash,
                      "backupReference": None, "intents": {}}
            write_ledger(ledger)
        if len(actual) < len(expected) and not ledger["backupReference"]:
            recheck(plan_hash, invariant_hash)
            ledger["backupReference"] = backup()
            write_ledger(ledger)
        created = 0
        for item in expected:
            if apply_item(item, ledger, plan_hash, rows):
                created += 1
        recheck(plan_hash, invariant_hash)
        _, actual = live_targets(rows, ledger)
        require(len(actual) == 64 and
                all(exact_pair(item, actual, ledger) for item in expected),
                "FINAL_ASSIGNMENT_READBACK_INCOMPLETE")
        return {"mode": "applied", "verifiedAssignments": 64,
                "createdThisRun": created, "candidateEmployees": 2,
                "canReceiveVisitsEnabled": 0, "onlineOffersEnabled": 0,
                "backupReference": ledger["backupReference"]}
    finally:
        os.close(fd)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check-plan", action="store_true",
                      help="offline private source/hash validation only")
    mode.add_argument("--preview", action="store_true",
                      help="read-only live preflight (default)")
    mode.add_argument("--apply", action="store_true",
                      help="disabled until approved state and exact SHA are pinned")
    args = parser.parse_args()
    try:
        _, plan_hash, rows = load_plan(apply=args.apply)
        if args.check_plan:
            result = {"mode": "check-plan", "networkId": NETWORK,
                      "candidateEmployees": len(rows),
                      "candidateServiceAssignments": sum(len(row["serviceAssignments"])
                                                         for row in rows),
                      "planSha256": plan_hash,
                      "sourceHashesVerified": True, "crmWrites": 0}
        else:
            result = apply(plan_hash, rows) if args.apply else preview(plan_hash, rows)
        print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    except Exception as exc:
        # Never print a response body, source row, name, phone, email, token,
        # or arbitrary exception message from a low-level library.
        code = str(exc) if isinstance(exc, GuardError) else type(exc).__name__
        print(json.dumps({"ok": False, "code": code}, sort_keys=True), file=sys.stderr)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
