#!/usr/bin/env python3
"""Review-gated, resume-safe WF-01/WF-27 runner for the approved amoCRM CSV.

Default mode is read-only dry-run. ``--apply`` writes only through WF-01 and
WF-27 (plus required WF-27 native attachments). Never create approval files
with this program. Run on the CRM host with the migration superuser token.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import urllib.error
import urllib.request
import uuid
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from audit_amocrm_leads import active, digest, file_sha256, name_tokens
from materialize_amocrm_lead_packets import APPROVAL_FORMAT, PACKET_FORMAT, materialize
from prepare_amocrm_new_clients import APPROVED_SOURCE_TENANT, PLAN_FORMAT, wf01_operation_key
from reconcile_amocrm_import_ledger import reconcile, verify_packet_sources
from scripts.migration.yclients.resolve_legacy_visits import phone
from snapshot_amo_reconciliation import FORMAT as CLIENT_SNAPSHOT_FORMAT
from snapshot_amocrm_import_ledger import FORMAT as LEAD_SNAPSHOT_FORMAT


LIVE_APPROVAL_FORMAT = "epilaniya.amocrm-live-command-approval.v1"
STATE_FORMAT = "epilaniya.amocrm-live-command-ledger.v1"
DOMAIN_FILES = (
    "modules/domain/clients.mjs",
    "modules/domain/contracts.mjs",
    "modules/domain/command-schema.mjs",
    "modules/domain/operations.mjs",
)

# Stable proof keys are independent of the local source layout.
DOMAIN_SOURCE_PATHS = {
    'modules/domain/clients.mjs': 'modules/domain/crm/clients.mjs',
    'modules/domain/command-schema.mjs': 'modules/domain/operations/command-schema.mjs',
    'modules/domain/operations.mjs': 'modules/domain/operations/operations.mjs',
}
SOURCE_RE = re.compile(r"^[a-f0-9]{64}$")
KEY_RE = re.compile(r"^[A-Za-z0-9:._-]+$")


def _read(path: Path) -> dict:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError("JSON_OBJECT_REQUIRED")
    return value


def _time(value: Any) -> datetime:
    try:
        result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (TypeError, AttributeError, ValueError) as exc:
        raise ValueError("APPROVAL_TIME_INVALID") from exc
    if result.utcoffset() is None:
        raise ValueError("APPROVAL_TIME_INVALID")
    return result


def validate_inputs(source: Path, plan_path: Path, identity_path: Path,
                    live_path: Path, phase: str, packet_path: Path | None = None,
                    root: Path = ROOT) -> tuple[dict, dict, dict, dict | None]:
    """Pure approval/fingerprint gate; never infer approval from row counts."""
    if (stat.S_IMODE(identity_path.stat().st_mode) & 0o077 or
            stat.S_IMODE(live_path.stat().st_mode) & 0o077):
        raise ValueError("PRIVATE_APPROVAL_FILES_REQUIRED")
    plan, identity, live = _read(plan_path), _read(identity_path), _read(live_path)
    source_hash, plan_hash = file_sha256(source), file_sha256(plan_path)
    identity_hash = file_sha256(identity_path)
    clients = plan.get("clients")
    if (plan.get("format") != PLAN_FORMAT or plan.get("mode") != "offline_review_only" or
            plan.get("sourceSystem") != "amocrm" or
            plan.get("sourceTenant") != APPROVED_SOURCE_TENANT or
            plan.get("sourceTenantKind") != "project_approved_namespace_not_provider_account_id" or
            plan.get("sourceFileSha256") != source_hash or
            not re.fullmatch(r"[0-9]+", str(plan.get("networkId", ""))) or
            not isinstance(clients, list) or len(clients) != plan.get("clientCount") or
            sum(len(item["leadTemplates"]) for item in clients) != plan.get("leadCount")):
        raise ValueError("PLAN_CONTEXT_INVALID")
    client_ids = [item["sourceYclientsClientId"] for item in clients]
    if len(set(client_ids)) != len(client_ids):
        raise ValueError("PLAN_DUPLICATE_CLIENT_ID")
    for item in clients:
        request = item["wf01Request"]
        client_id = item["sourceYclientsClientId"]
        if (item["wf01OperationKey"] != wf01_operation_key(source_hash, client_id) or
                item["wf01RequestSha256"] != digest(request) or
                item["sourceExternalId"] != "yc-client-id-from-amo:" + client_id or
                request.get("networkId") != plan["networkId"] or
                request.get("mode") != "amocrm_import_client" or
                request.get("sourceTenant") != APPROVED_SOURCE_TENANT or
                request.get("sourceFileSha256") != source_hash or
                request.get("sourceYclientsClientId") != client_id or
                request.get("sourceSystem") != "amocrm" or "sourceId" in request):
            raise ValueError("WF01_PLAN_ENVELOPE_INVALID")
    approved_ids = identity.get("approvedSourceYclientsClientIds")
    if (identity.get("format") != APPROVAL_FORMAT or
            identity.get("planSha256") != plan_hash or
            identity.get("networkId") != plan["networkId"] or
            identity.get("sourceTenant") != APPROVED_SOURCE_TENANT or
            identity.get("sourceFileSha256") != source_hash or
            identity.get("confirmNewClientIdentityReview") is not True or
            not str(identity.get("approvedBy", "")).strip() or
            not isinstance(approved_ids, list) or len(approved_ids) != len(set(approved_ids)) or
            set(approved_ids) != set(client_ids)):
        raise ValueError("IDENTITY_APPROVAL_INCOMPLETE_OR_DRIFTED")
    _time(identity.get("approvedAtUtc"))
    if (live.get("format") != LIVE_APPROVAL_FORMAT or live.get("phase") != phase or
            live.get("planSha256") != plan_hash or
            live.get("identityApprovalSha256") != identity_hash or
            live.get("sourceFileSha256") != source_hash or
            live.get("networkId") != plan["networkId"] or
            live.get("sourceTenant") != APPROVED_SOURCE_TENANT or
            live.get("approvedClientCount") != plan["clientCount"] or
            live.get("approvedLeadCount") != plan["leadCount"] or
            live.get("authorizeCommandWrites") is not True or
            not str(live.get("reviewedBy", "")).strip() or
            live.get("domainFileSha256", {}).keys() != set(DOMAIN_FILES)):
        raise ValueError("LIVE_APPROVAL_CONTEXT_INVALID")
    if _time(live.get("approvedAtUtc")) < _time(identity["approvedAtUtc"]):
        raise ValueError("LIVE_APPROVAL_PRECEDES_IDENTITY_REVIEW")
    for filename in DOMAIN_FILES:
        expected = live["domainFileSha256"][filename]
        code_path = root / DOMAIN_SOURCE_PATHS.get(filename, filename)
        if not code_path.exists():
            code_path = root / filename
        if not SOURCE_RE.fullmatch(str(expected)) or file_sha256(code_path) != expected:
            raise ValueError("REVIEWED_DOMAIN_CODE_DRIFT")
    backup = Path(str(live.get("backupReference", "")))
    if (not backup.is_absolute() or not backup.is_dir() or
            not (backup / "database.dump").is_file() or
            not (backup / "runtime-private.tar.gz").is_file()):
        raise ValueError("VERIFIED_BACKUP_REFERENCE_REQUIRED")
    manifest = None
    if phase == "leads":
        if packet_path is None:
            raise ValueError("PACKET_MANIFEST_REQUIRED")
        manifest = _read(packet_path)
        if (manifest.get("format") != PACKET_FORMAT or
                manifest.get("sourceSystem") != "amocrm" or
                manifest.get("sourceTenant") != APPROVED_SOURCE_TENANT or
                manifest.get("networkId") != plan["networkId"] or
                manifest.get("sourceFileSha256") != source_hash or
                manifest.get("planSha256") != plan_hash or
                manifest.get("approvalSha256") != identity_hash or
                manifest.get("clientCount") != plan["clientCount"] or
                manifest.get("leadCount") != plan["leadCount"] or
                live.get("packetManifestSha256") != file_sha256(packet_path)):
            raise ValueError("REVIEWED_PACKET_MANIFEST_DRIFT")
        verified = verify_packet_sources(source, packet_path)
        if verified["packetLeadRows"] != plan["leadCount"]:
            raise ValueError("PACKET_SOURCE_ROWS_INCOMPLETE")
    elif live.get("packetManifestSha256") is not None:
        raise ValueError("CLIENT_APPROVAL_CANNOT_PIN_UNKNOWN_PACKETS")
    return plan, identity, live, manifest


def preflight_schema(registry: dict, blueprint: dict, native: dict,
                     index_ready: bool) -> dict[str, Any]:
    from sync_amocrm_lead_schema import SOURCE_FIELDS, SOURCE_KEY
    definitions = [row for row in blueprint["module_definitions"] if row["handle"] == "leads"]
    if len(definitions) != 1:
        raise ValueError("LEAD_BLUEPRINT_NOT_UNIQUE")
    module = registry["modules"]["leads"]
    names = [field["name"] for field in definitions[0]["fields"]]
    if (len(names) != 27 or names[-len(SOURCE_FIELDS):] != list(SOURCE_FIELDS) or
            definitions[0]["unique_keys"] != [SOURCE_KEY] or
            [field["name"] for field in module["fields"]] != names or
            module.get("uniqueKeys") != [SOURCE_KEY] or
            [field["name"] for field in native["fields"]] != names or
            not all(re.fullmatch(r"[0-9]+", str(field.get("fieldID", "")))
                    for field in module["fields"]) or
            not index_ready):
        raise ValueError("LIVE_LEAD_SCHEMA_OR_INDEX_DRIFT")
    return {"leadFields": len(names), "sourceUniqueIndex": True,
            "moduleId": str(module["moduleID"])}


def preflight_clients(plan: dict, snapshot: dict) -> dict[str, int]:
    if (snapshot.get("format") != CLIENT_SNAPSHOT_FORMAT or
            snapshot.get("networkId") != plan["networkId"] or
            snapshot.get("atomic") is not False):
        raise ValueError("CLIENT_SNAPSHOT_CONTEXT_INVALID")
    clients = {row["id"]: row for row in snapshot["clients"]}
    names: dict[tuple[str, ...], set[str]] = {}
    for row in snapshot["clients"]:
        if active(row["active"]) and not row.get("mergedIntoId"):
            names.setdefault(name_tokens(row["fullName"]), set()).add(row["id"])
    phones: dict[str, set[str]] = {}
    for row in snapshot["clientContacts"]:
        if row["kind"] == "phone" and active(row["active"]):
            number = phone(row["normalizedValue"])
            if number:
                phones.setdefault(number, set()).add(row["clientId"])
    links: dict[str, list[dict]] = {}
    for row in snapshot["clientExternalIds"]:
        if row["sourceSystem"] == "amocrm" and row["sourceTenant"] == APPROVED_SOURCE_TENANT:
            links.setdefault(row["externalId"], []).append(row)
    stages = {row["id"]: row for row in snapshot["lifecycleStates"]}
    channels = {row["id"]: row for row in snapshot["channels"]}
    branches = {row["id"]: row for row in snapshot["branches"]}
    already_linked = 0
    for item in plan["clients"]:
        request = item["wf01Request"]
        number = phone(request["contacts"][0]["value"])
        if not number:
            raise ValueError("PLAN_PHONE_INVALID")
        mapped = links.get(item["sourceExternalId"], [])
        if len(mapped) > 1:
            raise ValueError("CLIENT_EXTERNAL_MAPPING_CONFLICT")
        if mapped:
            link = mapped[0]
            owner = clients.get(link["targetRecordId"])
            if (link["targetModule"] != "clients" or not owner or
                    not active(owner["active"]) or owner.get("mergedIntoId") or
                    owner["fullName"] != request["fullName"] or
                    phones.get(number) != {owner["id"]}):
                raise ValueError("CLIENT_EXTERNAL_MAPPING_DRIFT")
            already_linked += 1
        elif phones.get(number) or names.get(name_tokens(request["fullName"])):
            raise ValueError("NEW_CLIENT_LIVE_CONTACT_OR_NAME_COLLISION")
        for template in item["leadTemplates"]:
            data = template["dataWithoutClientId"]
            branch = branches.get(data["branch_id"])
            stage = stages.get(data["stage_id"])
            channel = channels.get(data["source_id"])
            if (not branch or not active(branch["active"]) or
                    branch["code"] != "YC-" + data["source_company_yclients_id"] or
                    not stage or not active(stage["active"]) or
                    stage["entityKind"] != "lead" or stage["name"] != data["source_stage"] or
                    not channel or not active(channel["active"]) or
                    channel["code"] != "amocrm_import"):
                raise ValueError("LIVE_LEAD_TARGET_DRIFT")
    return {"newClientCandidates": len(plan["clients"]) - already_linked,
            "alreadyLinkedExactClients": already_linked,
            "leadTemplates": plan["leadCount"]}


def _private_dir(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.stat().st_mode & 0o077:
        raise ValueError("PRIVATE_STATE_DIRECTORY_REQUIRED")


def _atomic_json(path: Path, value: dict) -> None:
    _private_dir(path.parent)
    temp = path.with_name(path.name + ".tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if temp.exists():
            temp.unlink()


def _save_snapshot(path: Path, snapshot: dict) -> None:
    _atomic_json(path, snapshot)


def _new_state(plan: dict, plan_path: Path, identity_path: Path, source: Path,
               actor_id: str) -> dict:
    return {"format": STATE_FORMAT, "networkId": plan["networkId"],
            "sourceTenant": APPROVED_SOURCE_TENANT,
            "sourceFileSha256": file_sha256(source),
            "planSha256": file_sha256(plan_path),
            "identityApprovalSha256": file_sha256(identity_path),
            "actorId": actor_id, "clients": {}, "packets": {}}


def validate_state(state: dict, expected: dict) -> None:
    for key in ("format", "networkId", "sourceTenant", "sourceFileSha256",
                "planSha256", "identityApprovalSha256", "actorId"):
        if state.get(key) != expected[key]:
            raise ValueError("DURABLE_LEDGER_CONTEXT_DRIFT")
    if not isinstance(state.get("clients"), dict) or not isinstance(state.get("packets"), dict):
        raise ValueError("DURABLE_LEDGER_INVALID")


def validate_client_ledger(plan: dict, state: dict) -> None:
    if (state.get("clientsVerified") is not True or
            not SOURCE_RE.fullmatch(str(state.get("clientsLiveApprovalSha256", ""))) or
            len(state["clients"]) != plan["clientCount"]):
        raise ValueError("WF01_LEDGER_NOT_FULLY_VERIFIED")
    for item in plan["clients"]:
        key = item["wf01OperationKey"]
        entry = state["clients"].get(key)
        expected = _envelope("WF-01", key, item["wf01Request"])
        if not entry or entry.get("envelope") != expected or \
                not _receipt_success(entry.get("receipt"), expected, state["actorId"]):
            raise ValueError("WF01_LEDGER_NOT_FULLY_VERIFIED")


def _envelope(code: str, key: str, request: dict) -> dict:
    if code not in {"WF-01", "WF-27"} or not KEY_RE.fullmatch(key):
        raise ValueError("COMMAND_KEY_INVALID")
    return {"code": code, "operationKey": key, "request": request,
            "requestHash": digest({"code": code, "request": request})}


def _entry(state: dict, collection: str, name: str, expected: dict,
           state_path: Path) -> dict:
    entries = state[collection]
    if name not in entries:
        entries[name] = {"envelope": expected, "attempts": 0}
        _atomic_json(state_path, state)
    elif entries[name].get("envelope") != expected:
        raise ValueError("SAVED_COMMAND_ENVELOPE_DRIFT")
    return entries[name]


def _receipt_success(receipt: dict | None, envelope: dict, actor_id: str) -> bool:
    if receipt is None:
        return False
    if (receipt.get("operationKey") != envelope["operationKey"] or
            receipt.get("actorId") != actor_id or
            receipt.get("command") != envelope["code"] or
            receipt.get("requestHash") != envelope["requestHash"]):
        raise ValueError("DURABLE_COMMAND_RECEIPT_CONFLICT")
    if receipt.get("status") != 200 or receipt.get("response", {}).get("ok") is not True:
        raise ValueError("DURABLE_COMMAND_REJECTED_REVIEW_REQUIRED")
    return True


def execute_command(adapter: Any, state: dict, state_path: Path,
                    entry: dict, envelope: dict) -> dict:
    """Journal exact body first; unknown outcome is replayed only with it."""
    receipt = adapter.receipt(state["networkId"], envelope["operationKey"])
    if _receipt_success(receipt, envelope, state["actorId"]):
        entry["receipt"] = receipt
        _atomic_json(state_path, state)
        return receipt["response"]["result"]
    if "receipt" in entry:
        raise ValueError("SAVED_SUCCESS_WITHOUT_DURABLE_RECEIPT")
    entry["attempts"] += 1
    _atomic_json(state_path, state)
    try:
        response = adapter.command(envelope["code"], envelope["operationKey"],
                                   envelope["request"])
    except Exception as exc:
        entry["lastTransportError"] = type(exc).__name__
        _atomic_json(state_path, state)
        # No replacement key/body: next invocation queries receipt and replays.
        raise RuntimeError("COMMAND_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE") from exc
    entry["response"] = response
    _atomic_json(state_path, state)
    receipt = adapter.receipt(state["networkId"], envelope["operationKey"])
    if _receipt_success(receipt, envelope, state["actorId"]):
        entry["receipt"] = receipt
        _atomic_json(state_path, state)
        return receipt["response"]["result"]
    raise ValueError("COMMAND_RESPONSE_WITHOUT_SUCCESS_RECEIPT_REVIEW_REQUIRED")


class LiveAdapter:
    """Small host-local read/write boundary; tests use a deterministic fake."""

    def __init__(self) -> None:
        from scripts.config.common import config, read_json
        self.configuration = config()
        self.token = read_json(ROOT / ".runtime/admin-token.json")["access_token"]

    def actor_id(self) -> str:
        url = f"http://127.0.0.1:{self.configuration['domain_port']}/v1/me"
        request = urllib.request.Request(url, headers={"Authorization": "Bearer " + self.token,
                                                       "Accept": "application/json"})
        with urllib.request.urlopen(request, timeout=30) as response:
            value = json.load(response)
        actor_id = str(value.get("userId", ""))
        if not actor_id.isdigit():
            raise ValueError("MIGRATION_ACTOR_INVALID")
        return actor_id

    def schema(self) -> dict:
        from scripts.config.common import api, read_json
        from sync_amocrm_lead_schema import check_index
        registry = read_json(ROOT / "config/generated/registry.json")
        blueprint = read_json(ROOT / "config/design/04-configuration-blueprint.json")
        module = registry["modules"]["leads"]
        native = api(f"/compose/namespace/{registry['namespaceID']}/module/{module['moduleID']}")
        return preflight_schema(registry, blueprint, native,
                                check_index(str(module["moduleID"]), str(registry["namespaceID"])))

    def client_snapshot(self, network_id: str) -> dict:
        from scripts.config.common import query
        from scripts.migration.yclients.live_catalog import in_network
        from snapshot_amo_reconciliation import HANDLES, build_snapshot
        records = {handle: in_network(handle, network_id) for handle in HANDLES}
        result = build_snapshot(network_id, records, datetime.now(timezone.utc).isoformat())
        result["clientCommandReceipts"] = json.loads(query(
            "SELECT coalesce(json_agg(json_build_object("
            "'operationKey',operation_key,'actorId',actor_id::text,'command',command,"
            "'requestHash',request_hash,'status',status,'ok',response->>'ok',"
            "'clientId',response#>>'{result,client,recordID}')), '[]'::json) "
            "FROM epilaniya_command_receipts WHERE network_id=" + network_id +
            " AND operation_key LIKE 'amocrm:client:epilaniya:amocrm:main:%'"))
        return result

    def lead_snapshot(self, network_id: str) -> dict:
        from scripts.migration.yclients.live_catalog import in_network
        from snapshot_amocrm_import_ledger import build_snapshot
        rows = {handle: in_network(handle, network_id)
                for handle in ("leads", "external_ids")}
        return build_snapshot(network_id, rows, datetime.now(timezone.utc).isoformat())

    def receipt(self, network_id: str, key: str) -> dict | None:
        from scripts.config.common import query
        if not network_id.isdigit() or not KEY_RE.fullmatch(key):
            raise ValueError("RECEIPT_QUERY_CONTEXT_INVALID")
        rows = json.loads(query(
            "SELECT coalesce(json_agg(json_build_object("
            "'operationKey',operation_key,'actorId',actor_id::text,'command',command,"
            "'requestHash',request_hash,'status',status,'response',response)), '[]'::json) "
            "FROM epilaniya_command_receipts WHERE network_id=" + network_id +
            " AND operation_key='" + key + "'"))
        if len(rows) > 1:
            raise ValueError("DUPLICATE_DURABLE_COMMAND_RECEIPT")
        return rows[0] if rows else None

    def command(self, code: str, key: str, body: dict) -> dict:
        url = f"http://127.0.0.1:{self.configuration['domain_port']}/v1/actions/{code}"
        data = json.dumps({"operationKey": key, "request": body},
                          ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        request = urllib.request.Request(url, data=data, method="POST", headers={
            "Authorization": "Bearer " + self.token,
            "Content-Type": "application/json", "Accept": "application/json"})
        try:
            response = urllib.request.urlopen(request, timeout=130)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return json.load(response)

    def upload(self, body: bytes, name: str) -> tuple[str, str]:
        from scripts.migration.yclients.live_catalog import upload
        return upload(body, name)


def _materialized_exact(plan_path: Path, identity_path: Path, source: Path,
                        snapshot: dict, reviewed_manifest: dict | None,
                        snapshot_dir: Path | None = None) -> dict:
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        snapshot_path = root / "readback.json"
        _save_snapshot(snapshot_path, snapshot)
        packet_dir = root / "packets"
        summary = materialize(plan_path, identity_path, snapshot_path, source, packet_dir)
        if reviewed_manifest is not None:
            generated = _read(packet_dir / "manifest.json")
            for key in ("clientCount", "leadCount", "mappingVersion", "networkId",
                        "sourceFileSha256", "planSha256", "approvalSha256"):
                if generated[key] != reviewed_manifest[key]:
                    raise ValueError("REVIEWED_PACKET_CONTEXT_DRIFT")
            if generated["packets"] != reviewed_manifest["packets"]:
                raise ValueError("REVIEWED_PACKET_BYTES_DRIFT")
        if snapshot_dir is not None:
            _save_snapshot(snapshot_dir / "client-readback.json", snapshot)
        return summary


def _phase_binding(state: dict, phase: str, live_path: Path, state_path: Path) -> None:
    key = "clientsLiveApprovalSha256" if phase == "clients" else "leadsLiveApprovalSha256"
    actual = file_sha256(live_path)
    if key in state and state[key] != actual:
        raise ValueError("PHASE_APPROVAL_CHANGED_AFTER_FIRST_WRITE")
    if key not in state:
        state[key] = actual
        _atomic_json(state_path, state)


def _run_clients(adapter: Any, plan: dict, source: Path, plan_path: Path,
                 identity_path: Path, state: dict | None, state_path: Path | None,
                 apply: bool) -> dict:
    snapshot = adapter.client_snapshot(plan["networkId"])
    preflight = preflight_clients(plan, snapshot)
    if not apply:
        return {"phase": "clients", "mode": "dry-run", **preflight,
                "durableSuccess": sum(bool(item.get("receipt")) for item in
                                      (state or {}).get("clients", {}).values())}
    assert state is not None and state_path is not None
    for item in plan["clients"]:
        key = item["wf01OperationKey"]
        envelope = _envelope("WF-01", key, item["wf01Request"])
        entry = _entry(state, "clients", key, envelope, state_path)
        execute_command(adapter, state, state_path, entry, envelope)
    readback = adapter.client_snapshot(plan["networkId"])
    summary = _materialized_exact(plan_path, identity_path, source, readback, None,
                                  state_path.parent)
    if (summary["clientCount"] != plan["clientCount"] or
            summary["leadCount"] != plan["leadCount"] or
            summary["pendingApprovedClientCount"] != 0):
        raise ValueError("WF01_CLIENT_READBACK_INCOMPLETE")
    state["clientsVerified"] = True
    state["clientReadbackSha256"] = file_sha256(state_path.parent / "client-readback.json")
    _atomic_json(state_path, state)
    return {"phase": "clients", "mode": "apply", "durableSuccess": len(state["clients"]),
            "verifiedClients": summary["clientCount"], "readyLeadTemplates": summary["leadCount"]}


def _packet_rows(path: Path, manifest: dict) -> list[tuple[dict, list[dict], bytes]]:
    result = []
    for info in manifest["packets"]:
        name = info["name"]
        if Path(name).name != name:
            raise ValueError("PACKET_FILENAME_INVALID")
        body = (path.parent / name).read_bytes()
        if len(body) != info["bytes"] or hashlib.sha256(body).hexdigest() != info["sha256"]:
            raise ValueError("PACKET_CHECKSUM_DRIFT")
        rows = json.loads(body)
        if len(rows) != info["count"]:
            raise ValueError("PACKET_COUNT_DRIFT")
        result.append((info, rows, body))
    return result


def _lead_request(plan: dict, manifest: dict, rows: list[dict],
                  source_id: str, packet_id: str, source_hash: str,
                  packet_hash: str) -> dict:
    return {"networkId": plan["networkId"], "mode": "preview",
            "sourceSystem": "amocrm", "sourceTenant": APPROVED_SOURCE_TENANT,
            "sourceFileIds": [source_id, packet_id],
            "checksums": {source_id: source_hash, packet_id: packet_hash},
            "mappingVersion": manifest["mappingVersion"], "records": rows}


def _reconcile_packet(adapter: Any, source: Path, packet_path: Path,
                      packet_info: dict, state_path: Path, migration_index: Path | None) -> dict:
    stamp = packet_info["sha256"] + "-" + uuid.uuid4().hex
    snapshot_path = state_path.parent / "readbacks" / (stamp + ".json")
    _save_snapshot(snapshot_path, adapter.lead_snapshot(_read(packet_path)["networkId"]))
    output_dir = state_path.parent / "row-ledgers" / stamp
    report = reconcile(source, packet_path, snapshot_path, output_dir)
    verified_rows = [json.loads(line) for line in
                     (output_dir / "verified-rows.jsonl").read_text(encoding="utf-8").splitlines()]
    actual = {row["sourceLeadId"] for row in verified_rows if row["planned"]}
    expected = {row["externalId"] for row in
                json.loads((packet_path.parent / packet_info["name"]).read_text(encoding="utf-8"))}
    if (not expected.issubset(actual) or
            report["verifiedImportedLeadCount"] != report["verifiedPlannedLeadCount"]):
        raise ValueError("WF27_PACKET_READBACK_INCOMPLETE_OR_UNREVIEWED")
    if migration_index is not None:
        report = reconcile(source, packet_path, snapshot_path, output_dir, migration_index)
    return {**report, "readbackSnapshotSha256": file_sha256(snapshot_path),
            "readbackSnapshotPath": str(snapshot_path),
            "rowLedgerPath": str(output_dir / "ledger.json")}


def _run_leads(adapter: Any, plan: dict, identity_path: Path, source: Path,
               plan_path: Path, manifest: dict, packet_path: Path,
               backup_reference: str, state: dict | None, state_path: Path | None,
               apply: bool, migration_index: Path | None) -> dict:
    snapshot = adapter.client_snapshot(plan["networkId"])
    _materialized_exact(plan_path, identity_path, source, snapshot, manifest)
    packets = _packet_rows(packet_path, manifest)
    if not apply:
        return {"phase": "leads", "mode": "dry-run",
                "packetCount": len(packets), "reviewedLeadRows": sum(row[0]["count"] for row in packets),
                "durableAppliedPackets": sum(bool(item.get("apply", {}).get("receipt")) for item in
                                             (state or {}).get("packets", {}).values())}
    assert state is not None and state_path is not None
    validate_client_ledger(plan, state)
    from scripts.migration.yclients.live_catalog import sha
    source_body = source.read_bytes()
    if sha(source_body) != plan["sourceFileSha256"]:
        raise ValueError("SOURCE_BYTES_CHANGED_BEFORE_ATTACHMENT")
    for info, rows, packet_body in packets:
        packet_key = info["sha256"]
        entry = state["packets"].get(packet_key)
        if entry is None:
            entry = {"packetName": info["name"], "packetSha256": packet_key,
                     "packetCount": info["count"]}
            state["packets"][packet_key] = entry
            _atomic_json(state_path, state)
        elif (entry.get("packetName") != info["name"] or
              entry.get("packetCount") != info["count"] or
              entry.get("packetSha256") != packet_key):
            raise ValueError("SAVED_PACKET_CONTEXT_DRIFT")
        if entry.get("verified"):
            report = _reconcile_packet(adapter, source, packet_path, info,
                                       state_path, migration_index)
            entry["readbackSnapshotSha256"] = report["readbackSnapshotSha256"]
            entry["readbackSnapshotPath"] = report["readbackSnapshotPath"]
            entry["rowLedgerPath"] = report["rowLedgerPath"]
            _atomic_json(state_path, state)
            continue
        if "sourceAttachmentId" not in entry:
            attachment_id, checksum = adapter.upload(source_body, source.name)
            if checksum != plan["sourceFileSha256"]:
                raise ValueError("SOURCE_ATTACHMENT_CHECKSUM_INVALID")
            entry["sourceAttachmentId"] = attachment_id
            _atomic_json(state_path, state)
        if "packetAttachmentId" not in entry:
            attachment_id, checksum = adapter.upload(packet_body, info["name"])
            if checksum != packet_key:
                raise ValueError("PACKET_ATTACHMENT_CHECKSUM_INVALID")
            entry["packetAttachmentId"] = attachment_id
            _atomic_json(state_path, state)
        preview_request = _lead_request(plan, manifest, rows,
                                        entry["sourceAttachmentId"],
                                        entry["packetAttachmentId"],
                                        plan["sourceFileSha256"], packet_key)
        key_base = f"amocrm:leads:{file_sha256(packet_path)}:{packet_key}"
        preview_envelope = _envelope("WF-27", key_base + ":preview", preview_request)
        preview = entry.get("preview")
        if preview is None:
            entry["preview"] = {"envelope": preview_envelope, "attempts": 0}
            _atomic_json(state_path, state)
            preview = entry["preview"]
        elif preview.get("envelope") != preview_envelope:
            raise ValueError("SAVED_PREVIEW_ENVELOPE_DRIFT")
        preview_result = execute_command(adapter, state, state_path, preview, preview_envelope)
        if (preview_result.get("issues") != [] or
                preview_result.get("counts", {}).get("leads") != info["count"] or
                not SOURCE_RE.fullmatch(str(preview_result.get("previewHash", "")))):
            raise ValueError("WF27_PREVIEW_NOT_CLEAN")
        apply_request = {**preview_request, "mode": "apply", "confirm": True,
                         "previewHash": preview_result["previewHash"],
                         "backupReference": backup_reference}
        apply_envelope = _envelope("WF-27", key_base + ":apply", apply_request)
        applied = entry.get("apply")
        if applied is None:
            entry["apply"] = {"envelope": apply_envelope, "attempts": 0}
            _atomic_json(state_path, state)
            applied = entry["apply"]
        elif applied.get("envelope") != apply_envelope:
            raise ValueError("SAVED_APPLY_ENVELOPE_DRIFT")
        result = execute_command(adapter, state, state_path, applied, apply_envelope)
        if (result.get("issues") != [] or
                result.get("counts", {}).get("leads") != info["count"] or
                result.get("inserted", -1) + result.get("skipped", -1) != info["count"]):
            raise ValueError("WF27_APPLY_RESULT_NOT_CLEAN")
        report = _reconcile_packet(adapter, source, packet_path, info,
                                   state_path, migration_index)
        entry["verified"] = True
        entry["readbackSnapshotSha256"] = report["readbackSnapshotSha256"]
        entry["readbackSnapshotPath"] = report["readbackSnapshotPath"]
        entry["rowLedgerPath"] = report["rowLedgerPath"]
        _atomic_json(state_path, state)
    return {"phase": "leads", "mode": "apply", "verifiedPackets": len(packets),
            "reviewedLeadRows": manifest["leadCount"],
            "verifiedImportedLeadRows": report["verifiedImportedLeadCount"],
            "sourceFileStatus": report["status"]}


def run(args: argparse.Namespace, adapter: Any | None = None) -> dict:
    plan, _identity, live, manifest = validate_inputs(
        args.source_csv, args.plan, args.identity_approval, args.live_approval,
        args.phase, args.packet_manifest)
    adapter = adapter or LiveAdapter()
    actor_id = adapter.actor_id()
    if not re.fullmatch(r"[0-9]+", str(actor_id)):
        raise ValueError("MIGRATION_ACTOR_INVALID")
    schema = adapter.schema()
    expected = _new_state(plan, args.plan, args.identity_approval, args.source_csv, actor_id)
    state_path = args.state_dir / "ledger.json"
    if args.apply:
        _private_dir(args.state_dir)
        lock = os.open(args.state_dir / ".lock", os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            state = _read(state_path) if state_path.exists() else expected
            validate_state(state, expected)
            _phase_binding(state, args.phase, args.live_approval, state_path)
            if args.phase == "clients":
                result = _run_clients(adapter, plan, args.source_csv, args.plan,
                                      args.identity_approval, state, state_path, True)
            else:
                result = _run_leads(adapter, plan, args.identity_approval, args.source_csv,
                                    args.plan, manifest, args.packet_manifest,
                                    live["backupReference"], state, state_path, True,
                                    args.migration_index)
        finally:
            os.close(lock)
    else:
        state = _read(state_path) if state_path.exists() else None
        if state is not None:
            validate_state(state, expected)
        if args.phase == "clients":
            result = _run_clients(adapter, plan, args.source_csv, args.plan,
                                  args.identity_approval, state, None, False)
        else:
            result = _run_leads(adapter, plan, args.identity_approval, args.source_csv,
                                args.plan, manifest, args.packet_manifest,
                                live["backupReference"], state, None, False, None)
    return {**result, **schema, "networkId": plan["networkId"],
            "sourceFileSha256": plan["sourceFileSha256"], "actorId": actor_id}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--phase", choices=("clients", "leads"), required=True)
    parser.add_argument("--source-csv", type=Path, required=True)
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--identity-approval", type=Path, required=True)
    parser.add_argument("--live-approval", type=Path, required=True)
    parser.add_argument("--packet-manifest", type=Path,
                        help="Required for lead phase; pinned by lead live approval")
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--migration-index", type=Path,
                        help="Only after verified WF-27 apply: local source status index")
    parser.add_argument("--apply", action="store_true", help="Actually upload/submit commands")
    args = parser.parse_args()
    print(json.dumps(run(args), ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
