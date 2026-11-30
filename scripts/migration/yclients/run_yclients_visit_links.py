#!/usr/bin/env python3
"""Inspect or resume exact multibranch WF-34 visit→CRM client confirmations.

Run only on the CRM host at /srv/epilaniya. Inspection is read-only; --apply
requires a restorable private backup and journals each exact command before
its first POST. An unknown result is never assigned a new key or target.
Neither this script nor its tests contact YCLIENTS or other providers.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from scripts.migration.yclients.plan_yclients_visit_links import BRANCH_IDS, SOURCE_BRANCH

PLAN_FORMAT = "epilaniya.yclients-phone-link-plan.v1"
LEDGER_FORMAT = "epilaniya.yclients-visit-link-ledger.v1"
HASH = re.compile(r"[a-f0-9]{64}\Z")
ID = re.compile(r"[1-9][0-9]*\Z")
KEY = re.compile(r"[A-Za-z0-9:._-]{8,200}\Z")
MAX_ID = 9223372036854775807
FIELDS = {"visitId", "sourceKey", "clientId", "clientSourceKey",
          "expectedRevision", "branchId", "evidence"}
PROOF_FIELDS = {"matchPhone", "matchNameTokens"}
EVIDENCE = {"UNIQUE_PHONE", "EXACT_PHONE_AND_NAME", "VISIT_ONLY_UNIQUE_PHONE"}
PHONE = re.compile(r"7[0-9]{10}\Z")


def canonical(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"), allow_nan=False).encode("utf-8")


def digest(value: object) -> str:
    return hashlib.sha256(canonical(value)).hexdigest()


def file_sha256(path: Path) -> str:
    hashed = hashlib.sha256()
    with path.open("rb") as stream:
        for part in iter(lambda: stream.read(1024 * 1024), b""):
            hashed.update(part)
    return hashed.hexdigest()


def identifier(value: object) -> str:
    if not isinstance(value, str) or not ID.fullmatch(value) or int(value) > MAX_ID:
        raise ValueError("LINK_ID_INVALID")
    return value


def _private_file(path: Path) -> None:
    if path.is_symlink() or not path.is_file() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("LINK_PRIVATE_FILE_REQUIRED")


def load_plan(path: Path) -> tuple[dict, str, str, str]:
    _private_file(path)
    raw = path.read_bytes()
    plan = json.loads(raw)
    if not isinstance(plan, dict) or plan.get("format") != PLAN_FORMAT:
        raise ValueError("LINK_PLAN_FORMAT_INVALID")
    if not {"format", "networkId", "sourceSnapshotSha256", "visitSnapshotSha256",
            "sourceBranchYclientsId", "targetBranchId", "rows"} <= set(plan):
        raise ValueError("LINK_PLAN_CONTEXT_MISSING")
    identifier(plan["networkId"])
    identifier(plan["targetBranchId"])
    source_tenant = plan["sourceBranchYclientsId"]
    if not isinstance(source_tenant, str) or source_tenant not in BRANCH_IDS:
        raise ValueError("LINK_PLAN_SOURCE_TENANT_INVALID")
    if plan["targetBranchId"] != BRANCH_IDS[source_tenant]:
        raise ValueError("LINK_PLAN_BRANCH_PIN_MISMATCH")
    if not all(isinstance(plan.get(name), str) and HASH.fullmatch(plan[name])
               for name in ("sourceSnapshotSha256", "visitSnapshotSha256")):
        raise ValueError("LINK_PLAN_SNAPSHOT_HASH_INVALID")
    rows = plan["rows"]
    if not isinstance(rows, list) or not rows:
        raise ValueError("LINK_PLAN_ROWS_EMPTY")
    seen_ids: set[str] = set()
    seen_keys: set[str] = set()
    for row in rows:
        if not isinstance(row, dict) or set(row) not in (FIELDS, FIELDS | PROOF_FIELDS):
            raise ValueError("LINK_PLAN_ROW_SHAPE_INVALID")
        visit_id = identifier(row["visitId"])
        identifier(row["clientId"])
        identifier(row["branchId"])
        if row["branchId"] != plan["targetBranchId"]:
            raise ValueError("LINK_PLAN_BRANCH_DRIFT")
        if (not isinstance(row["sourceKey"], str) or
                not HASH.fullmatch(row["sourceKey"]) or
                not isinstance(row["clientSourceKey"], str) or
                not HASH.fullmatch(row["clientSourceKey"])):
            raise ValueError("LINK_PLAN_ROW_IDENTITY_INVALID")
        if visit_id in seen_ids or row["sourceKey"] in seen_keys:
            raise ValueError("LINK_PLAN_ROW_IDENTITY_INVALID")
        seen_ids.add(visit_id)
        seen_keys.add(row["sourceKey"])
        if (type(row["expectedRevision"]) is not int or
                row["expectedRevision"] < 1 or
                row["expectedRevision"] > 9007199254740991 or
                not isinstance(row["evidence"], str) or
                row["evidence"] not in EVIDENCE):
            raise ValueError("LINK_PLAN_ROW_EVIDENCE_INVALID")
        if PROOF_FIELDS <= set(row):
            tokens = row["matchNameTokens"]
            if not isinstance(row["matchPhone"], str) or not PHONE.fullmatch(row["matchPhone"]) or \
                    len(set(row["matchPhone"][1:])) == 1 or \
                    not isinstance(tokens, list) or not all(isinstance(t, str) for t in tokens):
                raise ValueError("LINK_PLAN_MATCH_PROOF_INVALID")
            if row["evidence"] == "EXACT_PHONE_AND_NAME":
                if len(tokens) < 2 or tokens != sorted(tokens) or any(
                        not re.fullmatch(r"[а-яa-z]+", t) for t in tokens):
                    raise ValueError("LINK_PLAN_NAME_PROOF_INVALID")
            elif tokens:
                raise ValueError("LINK_PLAN_UNEXPECTED_NAME_PROOF")
    return plan, hashlib.sha256(raw).hexdigest(), digest(plan), digest(rows)


def require_apply_evidence(plan: dict) -> None:
    if any(not PROOF_FIELDS <= set(row) for row in plan["rows"]):
        raise ValueError("LINK_PLAN_LIVE_PROOF_REQUIRED")


def envelope(network_id: str, plan_hash: str, row: dict,
             source_tenant: str = SOURCE_BRANCH) -> dict:
    if (not isinstance(source_tenant, str) or source_tenant not in BRANCH_IDS or
            row["branchId"] != BRANCH_IDS[source_tenant]):
        raise ValueError("LINK_PLAN_BRANCH_PIN_MISMATCH")
    key = f"yclients:visit-link:v1:{plan_hash}:{row['visitId']}"
    if not KEY.fullmatch(key):
        raise ValueError("LINK_COMMAND_KEY_INVALID")
    reason = ("Сопоставление YCLIENTS по нормализованному телефону; "
              f"план sha256:{plan_hash}; sourceKey:{row['sourceKey']}")
    request = {"networkId": network_id, "legacyVisitId": row["visitId"],
               "expectedRevision": row["expectedRevision"], "reason": reason,
               "patch": {"clientId": row["clientId"]}}
    if PROOF_FIELDS <= set(row):
        request["matchEvidence"] = {
            "sourceKey": row["sourceKey"],
            "clientSourceKey": row["clientSourceKey"],
            "sourceTenant": source_tenant,
            "expectedPhone": row["matchPhone"],
            "evidence": row["evidence"],
            "matchNameTokens": row["matchNameTokens"],
            "expectedBranchCode": f"YC-{source_tenant}",
        }
    return {"operationKey": key, "request": request,
            "requestHash": digest({"code": "WF-34", "request": request})}


def _private_dir(path: Path, *, create: bool) -> None:
    if create:
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.is_symlink() or not path.is_dir() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("LINK_PRIVATE_LEDGER_DIR_REQUIRED")


def atomic_json(path: Path, value: dict) -> None:
    _private_dir(path.parent, create=False)
    if path.exists() or path.is_symlink():
        _private_file(path)
    temporary = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(canonical(value) + b"\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if temporary.exists():
            temporary.unlink()


def read_ledger(path: Path) -> dict:
    _private_file(path)
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError("LINK_LEDGER_INVALID")
    return value


def default_ledger_dir(source_tenant: str) -> Path:
    if not isinstance(source_tenant, str) or source_tenant not in BRANCH_IDS:
        raise ValueError("LINK_PLAN_SOURCE_TENANT_INVALID")
    suffix = "" if source_tenant == SOURCE_BRANCH else "-" + source_tenant
    return ROOT / (".runtime/yclients-visit-link-ledger" + suffix)


def backup(reference: Path) -> tuple[str, dict[str, str]]:
    if reference.is_symlink():
        raise ValueError("LINK_BACKUP_REFERENCE_INVALID")
    target = reference.resolve(strict=True)
    backups = (ROOT / ".runtime/backups").resolve(strict=True)
    if target.parent != backups or not target.is_dir() or target.is_symlink() or \
            stat.S_IMODE(target.stat().st_mode) & 0o077:
        raise ValueError("LINK_BACKUP_REFERENCE_INVALID")
    checksums = {}
    for name in ("database.dump", "runtime-private.tar.gz"):
        item = target / name
        _private_file(item)
        if item.stat().st_size == 0:
            raise ValueError("LINK_BACKUP_REFERENCE_INVALID")
        checksums[name] = file_sha256(item)
    from scripts.runtime.runtime import PG_BIN
    subprocess.run([str(PG_BIN / "pg_restore"), "--list", str(target / "database.dump")],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                   timeout=120)
    with tarfile.open(target / "runtime-private.tar.gz", "r:gz") as archive:
        if not archive.getmembers():
            raise ValueError("LINK_BACKUP_ARCHIVE_EMPTY")
    return str(target), checksums


def expected_ledger(plan: dict, plan_path: Path, raw_hash: str,
                    canonical_hash: str, rows_hash: str, actor_id: str,
                    backup_reference: str, backup_hashes: dict) -> dict:
    return {"format": LEDGER_FORMAT, "planPath": str(plan_path.resolve(strict=True)),
            "planFileSha256": raw_hash, "planCanonicalSha256": canonical_hash,
            "rowsCanonicalSha256": rows_hash, "networkId": plan["networkId"],
            "sourceSnapshotSha256": plan["sourceSnapshotSha256"],
            "visitSnapshotSha256": plan["visitSnapshotSha256"],
            "actorId": actor_id, "backupReference": backup_reference,
            "backupSha256": backup_hashes, "requests": {}}


def validate_ledger(state: dict, expected: dict, plan: dict) -> None:
    for field, value in expected.items():
        if field != "requests" and state.get(field) != value:
            raise ValueError("LINK_LEDGER_CONTEXT_DRIFT")
    requests = state.get("requests")
    if not isinstance(requests, dict):
        raise ValueError("LINK_LEDGER_REQUESTS_INVALID")
    rows = {row["visitId"]: row for row in plan["rows"]}
    for visit_id, entry in requests.items():
        if visit_id not in rows or not isinstance(entry, dict) or \
                entry.get("envelope") != envelope(plan["networkId"],
                                                   expected["planFileSha256"], rows[visit_id],
                                                   plan["sourceBranchYclientsId"]) or \
                type(entry.get("attempts")) is not int or entry["attempts"] < 0 or \
                type(entry.get("verified", False)) is not bool:
            raise ValueError("LINK_LEDGER_REQUEST_DRIFT")


def correction_client(visit: dict) -> str | None:
    correction = visit.get("operatorCorrection")
    if correction is None:
        return None
    if isinstance(correction, str):
        correction = json.loads(correction)
    if not isinstance(correction, dict):
        raise ValueError("LINK_LIVE_CORRECTION_INVALID")
    value = correction.get("clientId")
    return identifier(value) if value is not None else None


def check_identity(adapter, plan: dict, row: dict) -> tuple[dict, str | None]:
    """Read source identity and client mapping anew before each possible POST."""
    network_id = plan["networkId"]
    source_tenant = plan["sourceBranchYclientsId"]
    branch_id = BRANCH_IDS.get(source_tenant) if isinstance(source_tenant, str) else None
    if branch_id is None or plan["targetBranchId"] != branch_id or row["branchId"] != branch_id:
        raise ValueError("LINK_PLAN_BRANCH_PIN_MISMATCH")
    network = adapter.network(network_id)
    branch = adapter.branch(network_id, branch_id)
    if (not network or network.get("recordID") != network_id or
            network.get("code") != "EPILANIYA_MIGRATION_20260925" or
            network.get("active") not in (True, "true", "1") or
            not branch or branch.get("recordID") != branch_id or
            branch.get("networkId") != network_id or
            branch.get("code") != f"YC-{source_tenant}" or
            branch.get("active") not in (True, "true", "1") or
            adapter.active_branches(network_id, f"YC-{source_tenant}") != [branch_id] or
            adapter.mapping(network_id, source_tenant, source_tenant,
                            "branches") != [branch_id]):
        raise ValueError("LINK_BRANCH_LIVE_IDENTITY_DRIFT")
    visit = adapter.visit(network_id, row["visitId"])
    if (not visit or visit.get("recordID") != row["visitId"] or
            visit.get("networkId") != network_id or
            visit.get("sourceKey") != row["sourceKey"] or
            visit.get("branchId") != row["branchId"] or
            visit.get("clientSourceKey") != row["clientSourceKey"] or
            visit.get("reviewState") != "client_candidate" or
            type(visit.get("revision")) is not int):
        raise ValueError("LINK_VISIT_LIVE_IDENTITY_DRIFT")
    if adapter.mapping(network_id, source_tenant, row["sourceKey"],
                       "legacy_visits") != [row["visitId"]]:
        raise ValueError("LINK_VISIT_SOURCE_MAPPING_DRIFT")
    client = adapter.client(network_id, row["clientId"])
    if not client or client.get("recordID") != row["clientId"] or \
            client.get("networkId") != network_id or \
            client.get("active") not in (True, "true", "1") or \
            client.get("mergedIntoId") not in (None, ""):
        raise ValueError("LINK_CLIENT_LIVE_NETWORK_DRIFT")
    mapped = adapter.mapping(network_id, source_tenant, row["clientSourceKey"],
                             "clients")
    if mapped != [row["clientId"]]:
        raise ValueError("LINK_CLIENT_SOURCE_MAPPING_DRIFT")
    source = visit.get("sourceVisit")
    if isinstance(source, str):
        source = json.loads(source)
    if not isinstance(source, dict):
        raise ValueError("LINK_LIVE_SOURCE_VISIT_INVALID")
    from scripts.migration.yclients.resolve_legacy_visits import phone, name_tokens
    number = phone(source.get("phone"))
    if not number:
        raise ValueError("LINK_LIVE_SOURCE_PHONE_INVALID")
    if "matchPhone" in row:
        if number != row["matchPhone"]:
            raise ValueError("LINK_LIVE_SOURCE_PHONE_DRIFT")
        if row["evidence"] in {"UNIQUE_PHONE", "VISIT_ONLY_UNIQUE_PHONE"}:
            if adapter.phone_owners(network_id, number) != [row["clientId"]]:
                raise ValueError("LINK_LIVE_PHONE_OWNER_DRIFT")
        else:
            tokens = list(name_tokens(source.get("client_name")))
            if tokens != row["matchNameTokens"] or \
                    list(name_tokens(visit.get("clientName"))) != tokens or \
                    list(name_tokens(client.get("fullName"))) != tokens:
                raise ValueError("LINK_LIVE_SHARED_NAME_DRIFT")
    return visit, correction_client(visit)


def check_unapplied(adapter, plan: dict, row: dict) -> None:
    visit, corrected = check_identity(adapter, plan, row)
    if visit["revision"] != row["expectedRevision"]:
        raise ValueError("LINK_VISIT_REVISION_DRIFT")
    if corrected is not None:
        raise ValueError("LINK_VISIT_ALREADY_CORRECTED_REVIEW_REQUIRED")


def checked_receipt(receipt: dict | None, envelope_: dict, actor_id: str) -> dict | None:
    if receipt is None:
        return None
    if (receipt.get("operationKey") != envelope_["operationKey"] or
            receipt.get("actorId") != actor_id or
            receipt.get("command") != "WF-34" or
            receipt.get("requestHash") != envelope_["requestHash"]):
        raise ValueError("LINK_RECEIPT_CONTEXT_CONFLICT")
    if retryable_concurrent(receipt):
        return receipt
    if receipt.get("status") != 200 or receipt.get("response", {}).get("ok") is not True:
        code = receipt.get("response", {}).get("error", {}).get("code")
        if not isinstance(code, str) or not re.fullmatch(r"[A-Z0-9_]{1,80}", code):
            code = "UNKNOWN"
        raise ValueError("LINK_WF34_REJECTED_" + code)
    return receipt


def retryable_concurrent(receipt: dict) -> bool:
    response = receipt.get("response")
    return (receipt.get("status") == 409 and isinstance(response, dict) and
            response.get("ok") is False and
            isinstance(response.get("error"), dict) and
            response["error"].get("code") == "CONCURRENT_UPDATE")


def check_applied(adapter, plan: dict, row: dict, receipt: dict,
                  envelope_: dict) -> None:
    network_id = plan["networkId"]
    visit, corrected = check_identity(adapter, plan, row)
    response = receipt["response"]
    operation_id = identifier(response.get("operationId"))
    result = response.get("result", {}).get("legacyVisit", {})
    if (visit["revision"] != row["expectedRevision"] + 1 or
            corrected != row["clientId"] or
            result.get("recordID") != row["visitId"] or
            result.get("revision") != visit["revision"] or
            result.get("effective_client_id") != row["clientId"]):
        raise ValueError("LINK_WF34_READBACK_MISMATCH")
    audits = adapter.audits(network_id, row["visitId"], operation_id)
    if len(audits) != 1:
        raise ValueError("LINK_WF34_AUDIT_MISSING_OR_DUPLICATE")
    audit = audits[0]
    before = audit.get("before")
    after = audit.get("after")
    if (audit.get("networkId") != network_id or
            audit.get("actorId") != receipt["actorId"] or
            audit.get("entityKind") != "legacy_visits" or
            audit.get("recordId") != row["visitId"] or
            audit.get("actionCode") != "operator_correct" or
            audit.get("reason") != envelope_["request"]["reason"] or
            not isinstance(before, dict) or not isinstance(after, dict) or
            before.get("revision") != row["expectedRevision"] or
            after.get("revision") != row["expectedRevision"] + 1 or
            (after.get("operator_correction_json") or {}).get("clientId") != row["clientId"]):
        raise ValueError("LINK_WF34_AUDIT_READBACK_MISMATCH")


def run(adapter, plan: dict, state: dict | None, state_path: Path | None,
        *, apply: bool, plan_hash: str, progress=None,
        max_new_commands: int | None = None) -> dict:
    source_tenant = plan.get("sourceBranchYclientsId")
    if (plan.get("format") != PLAN_FORMAT or not isinstance(source_tenant, str) or
            source_tenant not in BRANCH_IDS or
            plan.get("targetBranchId") != BRANCH_IDS[source_tenant] or
            not isinstance(plan.get("rows"), list) or not plan["rows"]):
        raise ValueError("LINK_PLAN_LIVE_CONTEXT_INVALID")
    if apply:
        require_apply_evidence(plan)
    if max_new_commands is not None and (not apply or max_new_commands < 1):
        raise ValueError("LINK_COMMAND_LIMIT_INVALID")
    counts = {"ready": 0, "verified": 0, "pending": 0, "evidenceBlocked": 0}
    new_commands = 0
    rows = plan["rows"]
    requests = state["requests"] if state is not None else {}
    actor_id = state["actorId"] if state else adapter.actor_id()
    for index, row in enumerate(rows, 1):
        visit_id = row["visitId"]
        wanted = envelope(plan["networkId"], plan_hash, row,
                          plan["sourceBranchYclientsId"])
        entry = requests.get(visit_id)
        receipt = adapter.receipt(plan["networkId"], wanted["operationKey"])
        receipt = checked_receipt(receipt, wanted, actor_id)
        if receipt is not None and not retryable_concurrent(receipt):
            if entry is None:
                raise ValueError("LINK_UNJOURNALED_RECEIPT_FOUND")
            check_applied(adapter, plan, row, receipt, wanted)
            if apply and not entry.get("verified"):
                entry["verified"] = True
                atomic_json(state_path, state)
            counts["verified"] += 1
        else:
            if receipt is not None and entry is None:
                raise ValueError("LINK_UNJOURNALED_RECEIPT_FOUND")
            if entry and entry.get("verified"):
                raise ValueError("LINK_VERIFIED_RECEIPT_MISSING")
            check_unapplied(adapter, plan, row)
            if not apply:
                if PROOF_FIELDS <= set(row):
                    counts["pending" if entry else "ready"] += 1
                else:
                    counts["evidenceBlocked"] += 1
            else:
                if entry is None:
                    entry = {"envelope": wanted, "attempts": 0, "verified": False}
                    requests[visit_id] = entry
                    atomic_json(state_path, state)  # exact key and request precede POST
                if file_sha256(Path(state["planPath"])) != state["planFileSha256"]:
                    raise ValueError("LINK_PLAN_FILE_CHANGED_DURING_RUN")
                entry["attempts"] += 1
                atomic_json(state_path, state)
                try:
                    response = adapter.command(wanted["operationKey"], wanted["request"])
                except Exception as error:
                    entry["lastTransportError"] = type(error).__name__
                    atomic_json(state_path, state)
                    raise RuntimeError("LINK_WF34_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE") from error
                receipt = checked_receipt(adapter.receipt(plan["networkId"],
                                                          wanted["operationKey"]),
                                          wanted, state["actorId"])
                if receipt is not None and retryable_concurrent(receipt):
                    raise RuntimeError("LINK_WF34_CONCURRENT_RETRY_SAME_ENVELOPE")
                if receipt is None:
                    code = response.get("body", {}).get("error", {}).get("code")
                    if not isinstance(code, str) or not re.fullmatch(r"[A-Z0-9_]{1,80}", code):
                        code = "UNKNOWN"
                    raise ValueError("LINK_WF34_RESPONSE_WITHOUT_RECEIPT_" + code)
                check_applied(adapter, plan, row, receipt, wanted)
                entry["verified"] = True
                atomic_json(state_path, state)
                counts["verified"] += 1
                new_commands += 1
        if progress and (index % 200 == 0 or index == len(rows)):
            progress("commands", index, len(rows))
        if max_new_commands is not None and new_commands >= max_new_commands:
            return {"mode": "apply-pilot", "networkId": plan["networkId"],
                    "total": len(rows), "processed": index,
                    "newCommandsVerified": new_commands, **counts}
    if apply:
        for index, row in enumerate(rows, 1):
            wanted = envelope(plan["networkId"], plan_hash, row,
                              plan["sourceBranchYclientsId"])
            receipt = checked_receipt(adapter.receipt(plan["networkId"],
                                                      wanted["operationKey"]),
                                      wanted, actor_id)
            if receipt is None or retryable_concurrent(receipt):
                raise ValueError("LINK_FINAL_RECEIPT_MISSING")
            check_applied(adapter, plan, row, receipt, wanted)
            if progress and (index % 200 == 0 or index == len(rows)):
                progress("finalReadback", index, len(rows))
    return {"mode": "apply" if apply else "inspect", "networkId": plan["networkId"],
            "total": len(rows), "finalReadbackVerified": len(rows) if apply else 0,
            **counts}


class LiveAdapter:
    """CRM-host-only read boundary and public WF-34 dispatch."""

    def __init__(self) -> None:
        from scripts.config.common import config, read_json
        self.configuration = config()
        if self.configuration.get("project_root") != str(ROOT):
            raise ValueError("LINK_RUNTIME_PROJECT_MISMATCH")
        self.token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
        self.registry = read_json(ROOT / "config/generated/registry.json")
        self.namespace_id = identifier(str(self.registry.get("namespaceID") or ""))
        for handle in ("networks", "branches", "legacy_visits", "clients",
                       "client_contacts", "external_ids", "audit_events"):
            module = self.registry["modules"][handle]
            identifier(str(module.get("moduleID") or ""))
            if not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", module.get("table") or ""):
                raise ValueError("LINK_REGISTRY_TABLE_INVALID")
        workflow = self.registry["workflows"]["WF-34"]
        identifier(str(workflow.get("workflowID") or ""))
        if workflow.get("stepID") != "10":
            raise ValueError("LINK_WF34_NOT_PROVISIONED")

    def _query(self, sql: str) -> object:
        from scripts.config.common import query
        return json.loads(query(sql))

    def _record(self, handle: str, network_id: str, record_id: str,
                fields: dict[str, str]) -> dict | None:
        module = self.registry["modules"][handle]
        table = '"' + module["table"] + '"'
        projections = ",".join("'" + label + "'," + expression
                               for label, expression in fields.items())
        rows = self._query(
            "SELECT coalesce(json_agg(json_build_object('recordID',id::text,"
            "'revision',revision," + projections + ")), '[]'::json) FROM " + table +
            " WHERE id=" + record_id + " AND rel_module=" + str(module["moduleID"]) +
            " AND rel_namespace=" + self.namespace_id +
            " AND deleted_at IS NULL AND \"values\"->'network_id'->>0='" + network_id + "'")
        if len(rows) > 1:
            raise ValueError("LINK_DUPLICATE_NATIVE_RECORD")
        return rows[0] if rows else None

    def visit(self, network_id: str, record_id: str) -> dict | None:
        row = self._record("legacy_visits", network_id, record_id, {
            "networkId": "\"values\"->'network_id'->>0",
            "branchId": "\"values\"->'branch_id'->>0",
            "sourceKey": "\"values\"->'source_key'->>0",
            "clientSourceKey": "\"values\"->'client_source_key'->>0",
            "reviewState": "\"values\"->'review_state'->>0",
            "operatorCorrection": "\"values\"->'operator_correction_json'->>0",
            "sourceVisit": "\"values\"->'source_visit_json'->>0",
            "clientName": "\"values\"->'client_name'->>0",
        })
        return row

    def network(self, network_id: str) -> dict | None:
        module = self.registry["modules"]["networks"]
        table = '"' + module["table"] + '"'
        rows = self._query(
            "SELECT coalesce(json_agg(json_build_object("
            "'recordID',id::text,'code',\"values\"->'code'->>0,"
            "'active',\"values\"->'active'->>0)), '[]'::json) FROM " + table +
            " WHERE id=" + identifier(network_id) +
            " AND rel_module=" + str(module["moduleID"]) +
            " AND rel_namespace=" + self.namespace_id + " AND deleted_at IS NULL")
        if len(rows) > 1:
            raise ValueError("LINK_DUPLICATE_NATIVE_NETWORK")
        return rows[0] if rows else None

    def branch(self, network_id: str, branch_id: str) -> dict | None:
        return self._record("branches", network_id, identifier(branch_id), {
            "networkId": "\"values\"->'network_id'->>0",
            "code": "\"values\"->'code'->>0",
            "active": "\"values\"->'active'->>0",
        })

    def active_branches(self, network_id: str, code: str) -> list[str]:
        if code not in {f"YC-{tenant}" for tenant in BRANCH_IDS}:
            raise ValueError("LINK_BRANCH_CODE_INVALID")
        module = self.registry["modules"]["branches"]
        table = '"' + module["table"] + '"'
        return self._query(
            "SELECT coalesce(json_agg(id::text), '[]'::json) FROM " + table +
            " WHERE rel_module=" + str(module["moduleID"]) +
            " AND rel_namespace=" + self.namespace_id + " AND deleted_at IS NULL "
            "AND \"values\"->'network_id'->>0='" + identifier(network_id) + "' "
            "AND \"values\"->'code'->>0='" + code + "' "
            "AND \"values\"->'active'->>0 IN ('true','1')")

    def client(self, network_id: str, record_id: str) -> dict | None:
        return self._record("clients", network_id, record_id, {
            "networkId": "\"values\"->'network_id'->>0",
            "active": "\"values\"->'active'->>0",
            "mergedIntoId": "\"values\"->'merged_into_id'->>0",
            "fullName": "\"values\"->'full_name'->>0",
        })

    def mapping(self, network_id: str, source_tenant: str,
                source_key: str, entity_kind: str = "clients") -> list[str]:
        if (source_tenant not in BRANCH_IDS or
                entity_kind not in {"branches", "legacy_visits", "clients"} or
                (source_key != source_tenant if entity_kind == "branches" else
                 not HASH.fullmatch(source_key))):
            raise ValueError("LINK_MAPPING_LOOKUP_INVALID")
        module = self.registry["modules"]["external_ids"]
        table = '"' + module["table"] + '"'
        rows = self._query(
            "SELECT coalesce(json_agg(\"values\"->'target_record_id'->>0), '[]'::json) "
            "FROM " + table + " WHERE rel_module=" + str(module["moduleID"]) +
            " AND rel_namespace=" + self.namespace_id + " AND deleted_at IS NULL "
            "AND \"values\"->'network_id'->>0='" + network_id + "' "
            "AND \"values\"->'source_system'->>0='yclients' "
            + ("" if entity_kind == "branches" else
               "AND \"values\"->'source_tenant'->>0='" + source_tenant + "' ") +
            "AND \"values\"->'entity_kind'->>0='" + entity_kind + "' "
            "AND \"values\"->'target_module'->>0='" + entity_kind + "' "
            "AND \"values\"->'external_id'->>0='" + source_key + "'")
        return rows

    def phone_owners(self, network_id: str, number: str) -> list[str]:
        from scripts.migration.yclients.resolve_legacy_visits import phone
        module = self.registry["modules"]["client_contacts"]
        table = '"' + module["table"] + '"'
        if not PHONE.fullmatch(number):
            raise ValueError("LINK_PHONE_LOOKUP_INVALID")
        rows = self._query(
            "SELECT coalesce(json_agg(json_build_object("
            "'clientId',\"values\"->'client_id'->>0,"
            "'normalizedValue',\"values\"->'normalized_value'->>0)), '[]'::json) "
            "FROM " + table + " WHERE rel_module=" + str(module["moduleID"]) +
            " AND rel_namespace=" + self.namespace_id + " AND deleted_at IS NULL "
            "AND \"values\"->'network_id'->>0='" + network_id + "' "
            "AND \"values\"->'kind'->>0='phone' "
            "AND regexp_replace(\"values\"->'normalized_value'->>0,"
            "'[^0-9]','','g')=ANY(ARRAY['" + number + "','8" + number[1:] + "']) "
            "AND \"values\"->'active'->>0 IN ('true','1')")
        if any(phone(row.get("normalizedValue")) != number or
               not isinstance(row.get("clientId"), str) or
               not ID.fullmatch(row["clientId"]) for row in rows):
            raise ValueError("LINK_PHONE_CONTACT_INVALID")
        return sorted({row["clientId"] for row in rows}, key=int)

    def audits(self, network_id: str, visit_id: str, operation_id: str) -> list[dict]:
        module = self.registry["modules"]["audit_events"]
        table = '"' + module["table"] + '"'
        rows = self._query(
            "SELECT coalesce(json_agg(json_build_object("
            "'networkId',\"values\"->'network_id'->>0,"
            "'actorId',\"values\"->'actor_id'->>0,"
            "'entityKind',\"values\"->'entity_kind'->>0,"
            "'recordId',\"values\"->'record_id'->>0,"
            "'actionCode',\"values\"->'action_code'->>0,"
            "'reason',\"values\"->'reason'->>0,"
            "'before',\"values\"->'before_json'->>0,"
            "'after',\"values\"->'after_json'->>0)), '[]'::json) "
            "FROM " + table + " WHERE rel_module=" + str(module["moduleID"]) +
            " AND rel_namespace=" + self.namespace_id + " AND deleted_at IS NULL "
            "AND \"values\"->'network_id'->>0='" + network_id + "' "
            "AND \"values\"->'record_id'->>0='" + visit_id + "' "
            "AND \"values\"->'operation_id'->>0='" + operation_id + "' "
            "AND \"values\"->'action_code'->>0='operator_correct'")
        for row in rows:
            for field in ("before", "after"):
                row[field] = json.loads(row[field]) if isinstance(row[field], str) else row[field]
        return rows

    def receipt(self, network_id: str, key: str) -> dict | None:
        if not KEY.fullmatch(key):
            raise ValueError("LINK_RECEIPT_KEY_INVALID")
        rows = self._query(
            "SELECT coalesce(json_agg(json_build_object("
            "'operationKey',operation_key,'actorId',actor_id::text,"
            "'command',command,'requestHash',request_hash,"
            "'status',status,'response',response)), '[]'::json) "
            "FROM epilaniya_command_receipts WHERE network_id=" + network_id +
            " AND operation_key='" + key + "'")
        if len(rows) > 1:
            raise ValueError("LINK_DUPLICATE_DURABLE_RECEIPT")
        return rows[0] if rows else None

    def _get(self, path: str) -> dict:
        url = f"http://127.0.0.1:{self.configuration['domain_port']}" + path
        request = urllib.request.Request(url, headers={
            "Authorization": "Bearer " + self.token, "Accept": "application/json"})
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)

    def actor_id(self) -> str:
        return identifier(str(self._get("/v1/me").get("userId") or ""))

    def check_native(self) -> None:
        from scripts.config.common import api
        module = self.registry["modules"]["legacy_visits"]
        field = next((item for item in module["fields"]
                      if item.get("name") == "operator_correction_json"), None)
        if not field or not ID.fullmatch(str(field.get("fieldID") or "")):
            raise ValueError("LINK_WF34_FIELD_NOT_PROVISIONED")
        native = api("/compose/namespace/" + self.namespace_id +
                     "/module/" + str(module["moduleID"]))
        found = next((item for item in native.get("fields", [])
                      if item.get("name") == "operator_correction_json"), None)
        if (native.get("handle") != "legacy_visits" or not found or
                str(found.get("fieldID")) != str(field["fieldID"])):
            raise ValueError("LINK_WF34_NATIVE_FIELD_MISMATCH")
        workflow_id = str(self.registry["workflows"]["WF-34"]["workflowID"])
        wf = api("/automation/workflows/" + workflow_id)
        if wf.get("handle") != "epilaniya_wf_34" or not wf.get("enabled") or wf.get("issues"):
            raise ValueError("LINK_WF34_NATIVE_WORKFLOW_MISMATCH")

    def command(self, key: str, body: dict) -> dict:
        url = f"http://127.0.0.1:{self.configuration['domain_port']}/v1/actions/WF-34"
        data = canonical({"operationKey": key, "request": body})
        request = urllib.request.Request(url, data=data, method="POST", headers={
            "Authorization": "Bearer " + self.token,
            "Content-Type": "application/json", "Accept": "application/json"})
        try:
            response = urllib.request.urlopen(request, timeout=130)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return {"httpStatus": response.status, "body": json.load(response)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", required=True, type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--inspect", action="store_true", help="Read-only default")
    mode.add_argument("--apply", action="store_true", help="Submit journaled WF-34 calls")
    parser.add_argument("--ledger-dir", type=Path,
                        help="Private checkpoint; defaults to a tenant-specific directory")
    parser.add_argument("--backup-reference", type=Path)
    parser.add_argument("--max-new-commands", type=int)
    args = parser.parse_args()
    if ROOT != Path("/srv/epilaniya"):
        raise ValueError("LINK_CRM_HOST_PATH_REQUIRED")
    if args.apply and args.backup_reference is None:
        raise ValueError("LINK_BACKUP_REFERENCE_REQUIRED")
    if args.max_new_commands is not None and (not args.apply or args.max_new_commands < 1):
        raise ValueError("LINK_COMMAND_LIMIT_INVALID")
    plan, raw_hash, plan_hash, rows_hash = load_plan(args.plan)
    ledger_dir = args.ledger_dir or default_ledger_dir(plan["sourceBranchYclientsId"])
    if not ledger_dir.resolve().is_relative_to((ROOT / ".runtime").resolve()):
        raise ValueError("LINK_LEDGER_OUTSIDE_RUNTIME")
    if args.apply:
        require_apply_evidence(plan)
    adapter = LiveAdapter()
    actor_id = adapter.actor_id()
    adapter.check_native()
    state_path = ledger_dir / "ledger.json"
    if not args.apply:
        if state_path.exists():
            state = read_ledger(state_path)
            expected = expected_ledger(plan, args.plan, raw_hash, plan_hash,
                                       rows_hash, actor_id,
                                       state.get("backupReference"), state.get("backupSha256"))
            validate_ledger(state, expected, plan)
        else:
            state = None
        print(json.dumps(run(adapter, plan, state, state_path if state else None,
                             apply=False, plan_hash=raw_hash,
                             progress=lambda phase, done, total: print(json.dumps(
                                 {"event": "progress", "phase": phase, "completed": done,
                                  "total": total}, sort_keys=True), flush=True)), sort_keys=True))
        return
    reference, backup_hashes = backup(args.backup_reference)
    _private_dir(ledger_dir, create=True)
    lock_path = ledger_dir / ".lock"
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        if stat.S_IMODE(os.fstat(lock_fd).st_mode) & 0o077:
            raise ValueError("LINK_LEDGER_LOCK_NOT_PRIVATE")
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        expected = expected_ledger(plan, args.plan, raw_hash, plan_hash,
                                   rows_hash, actor_id, reference, backup_hashes)
        state = read_ledger(state_path) if state_path.exists() else expected
        validate_ledger(state, expected, plan)
        if not state_path.exists():
            atomic_json(state_path, state)
        result = run(adapter, plan, state, state_path, apply=True, plan_hash=raw_hash,
                     max_new_commands=args.max_new_commands,
                     progress=lambda phase, done, total: print(json.dumps(
                         {"event": "progress", "phase": phase, "completed": done,
                          "total": total}, sort_keys=True), flush=True))
    finally:
        os.close(lock_fd)
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Do not emit HTTP bodies, source evidence, tokens or PII in a traceback.
        code = str(error) if isinstance(error, ValueError) and re.fullmatch(
            r"LINK_[A-Z0-9_]+", str(error)) else type(error).__name__
        print(json.dumps({"ok": False, "error": code}), file=sys.stderr)
        raise SystemExit(1) from None
