#!/usr/bin/env python3
"""Inspect the three reviewed Kras category assignments; explicit preview/apply only.

Run on the CRM host as the existing service user. No credentials are issued.
Preview uploads only the exact three-row JSON packet and calls native WF-27.
Apply requires the pinned restorable backup and a fresh native preview. Unknown
commands resume only their saved envelopes. An uncertain upload requires review.
All SQL reads project metadata only; no client names, contacts or visits are read.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from typing import Any
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from scripts.migration.yclients import run_yclients_products as common
from scripts.migration.yclients.run_yclients_client_reconcile import LiveAdapter
from scripts.migration.yclients.run_visit_materialization import decode, receipt_result

NETWORK_ID = "515236727552475137"
BRANCH_ID = "8000000000000001341"
SOURCE_ID = "515292688140992513"
SOURCE_SHA = "2359a37a7e07b252db7cf3161b9e3b8c43d0381dbd7c930be444ec4052dc863b"
STAGE_SHA = "0da3d5b1cee6aa9a73f24d236137650d1f1bc177f971fc9d55afa13e4cbd16e5"
MODULE = "yclients_client_category_links"
VERSION = "yclients-client-categories-710247-v1"
FORMAT = "epilaniya.client-categories-runner.v1"
BACKUP = str(ROOT / ".runtime/backups/20260928T045034Z")
ASSIGNMENTS = ((956, "Клиент с абонементом", "8000000000000201641", "8000000000000016635"),
               (1941, "Клиент с абонементом", "8000000000000201641", "8000000000000019610"),
               (1960, "Клиент новый", "8000000000000201643", "8000000000000019667"))
FIELDS = {
    "networks": ("code", "active"),
    "branches": ("network_id", "code", "active", "timezone"),
    "clients": ("network_id", "active", "merged_into_id"),
    "client_categories": ("network_id", "name", "code", "active"),
    "external_ids": ("network_id", "source_system", "source_tenant", "entity_kind", "external_id", "target_module", "target_record_id", "import_run_id"),
    "client_category_links": ("network_id", "client_id", "category_id", "origin", "rule_id", "assigned_at", "revoked_at"),
    "import_runs": ("network_id", "source_system", "source_files", "source_checksums_json", "mapping_version", "state", "mode", "started_at", "finished_at", "backup_reference", "approved_by"),
}
digest = common.digest
save = common.save_state
verify_backup = common.verify_backup


def require(condition: Any, code: str) -> None:
    if not condition:
        raise ValueError(code)


def load_source(path: Path | None = None) -> list[dict]:
    path = path or ROOT / ".runtime/yclients-client-phone-subset-20260927/stages/710247.jsonl"
    for entry in (path.parent, path):
        common._private_path(entry)
        require(entry.stat().st_uid == os.geteuid(), "SOURCE_OWNER_INVALID")
    require(path.is_file() and path.parent.is_dir() and path.stat().st_size <= 16*1024*1024, "SOURCE_FILE_INVALID")
    body = path.read_bytes()
    require(hashlib.sha256(body).hexdigest() == STAGE_SHA, "SOURCE_STAGE_CHANGED")
    lines = body.splitlines()
    require(len(lines) == 3879 and body.endswith(b"\n"), "SOURCE_COHORT_INVALID")
    selected = []
    expected = {number: (name, category, client) for number, name, category, client in ASSIGNMENTS}
    for number, line in enumerate(lines, 2):
        row = json.loads(line)
        require(row.get("sourceKind") == "yclients_client_report" and row.get("sourceIdKind") == "synthetic_file_row"
                and row.get("sourceBranchYclientsId") == "710247" and row.get("sourceFileSha256") == SOURCE_SHA
                and row.get("excelRow") == number and row.get("sourceKey") == digest(["yclients-xls-v1", "client", "710247", SOURCE_SHA, number])
                and row.get("contentHash") == digest(row.get("fields")), "SOURCE_ROW_INVALID")
        category_name = row["fields"].get("categories")
        if category_name in (None, ""):
            continue
        require(number in expected and category_name == expected[number][0], "SOURCE_CATEGORY_COHORT_INVALID")
        name, category, client = expected[number]
        selected.append({"sourceKey": row["sourceKey"], "sourceRow": number, "contentHash": row["contentHash"],
                         "categoryName": name, "categoryId": category, "clientId": client,
                         "externalId": digest(["yclients-client-category-v1", row["sourceKey"], name])})
    require(len(selected) == 3, "SOURCE_CATEGORY_COHORT_INVALID")
    return selected


def records(source: list[dict]) -> list[dict]:
    return [{"module": MODULE, "externalId": row["externalId"],
             "data": {"client_source_key": row["sourceKey"], "category_id": row["categoryId"]}} for row in source]


class CategoryAdapter(LiveAdapter):
    def snapshot(self, source: list[dict], extra_run_id: str | None = None) -> dict:
        from scripts.config.common import query, read_json
        registry = read_json(ROOT / "config/generated/registry.json")
        namespace = str(registry["namespaceID"])
        require(common.ID_RE.fullmatch(namespace), "REGISTRY_INVALID")
        require(extra_run_id is None or common.ID_RE.fullmatch(extra_run_id), "RUN_ID_INVALID")
        keys = [r["sourceKey"] for r in source] + [r["externalId"] for r in source]
        require(len(source) == 3 and all(common.SHA_RE.fullmatch(k) for k in keys), "SOURCE_QUERY_INVALID")
        client_ids = ",".join("'" + r[3] + "'" for r in ASSIGNMENTS)
        category_ids = ",".join(sorted({r[2] for r in ASSIGNMENTS}))
        names = ",".join("'" + name.replace("'", "''") + "'" for name in sorted({r[1] for r in ASSIGNMENTS}))
        def scope(handle):
            module = registry["modules"][handle]
            require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", module["table"]) and common.ID_RE.fullmatch(str(module["moduleID"])), "REGISTRY_INVALID")
            return module["table"], (f"rel_module={module['moduleID']} AND rel_namespace={namespace} AND deleted_at IS NULL AND "
                    + (f"id={NETWORK_ID}" if handle == "networks" else f"\"values\"->'network_id'->>0='{NETWORK_ID}'"))
        table, where = scope("external_ids")
        cte = (f'WITH selected_mappings AS (SELECT id,"values" FROM "{table}" WHERE {where} '
               f'AND "values"->\'source_system\'->>0=\'yclients\' AND "values"->\'source_tenant\'->>0=\'710247\' '
               f'AND "values"->\'entity_kind\'->>0 IN (\'clients\',\'{MODULE}\') '
               'AND "values"->\'external_id\'->>0 IN (' + ",".join("'" + key + "'" for key in keys) + ')) ')
        parts = []
        for handle, fields in FIELDS.items():
            table, where = scope(handle)
            if handle == "branches":
                where += f" AND id={BRANCH_ID}"
            if handle == "clients":
                where += f" AND id::text IN ({client_ids})"
            if handle == "client_categories":
                where += f" AND (id IN ({category_ids}) OR \"values\"->'name'->>0 IN ({names}))"
            if handle == "external_ids":
                where += " AND id IN (SELECT id FROM selected_mappings)"
            if handle == "client_category_links":
                where += f" AND \"values\"->'client_id'->>0 IN ({client_ids})"
            if handle == "import_runs":
                where += " AND (id::text IN (SELECT \"values\"->'import_run_id'->>0 FROM selected_mappings)"
                where += (f" OR id={extra_run_id}" if extra_run_id else "") + ")"
            projection = "jsonb_build_object(" + ",".join(f"'{field}',\"values\"->'{field}'" for field in fields) + ")"
            parts.append(f"'{handle}',(SELECT coalesce(json_agg(json_build_object('id',id::text,'revision',revision,"
                         f"'createdAt',created_at,'values',{projection}) ORDER BY id),'[]'::json) FROM \"{table}\" WHERE {where})")
        raw = json.loads(query(cte + "SELECT json_build_object(" + ",".join(parts) + ")"))
        result = {}
        for handle, fields in FIELDS.items():
            definition = [f for f in registry["modules"][handle]["fields"] if f["name"] in fields]
            result[handle] = [{**decode(r, definition), "createdAt": r.get("createdAt")} for r in raw[handle]]
        return result


def index(rows: list[dict]) -> dict:
    result = {row["recordID"]: row for row in rows}
    require(len(result) == len(rows), "NATIVE_RECORD_DUPLICATE")
    return result


def timestamp(run: dict) -> tuple[str, str]:
    from datetime import datetime, timezone
    field = "finished_at" if run.get("finished_at") else "createdAt"
    value = run.get(field)
    require(isinstance(value, str), "SOURCE_IMPORT_TIMESTAMP_INVALID")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        require(parsed.utcoffset() is not None, "SOURCE_IMPORT_TIMESTAMP_INVALID")
        result = parsed.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except (ValueError, TypeError):
        raise ValueError("SOURCE_IMPORT_TIMESTAMP_INVALID") from None
    return result, "source_import_finished_at" if field == "finished_at" else "source_import_created_at"


def verify_run(run: dict, version: str) -> None:
    require(run.get("source_system") == "yclients" and run.get("state") == "succeeded" and run.get("mode") == "apply"
            and run.get("mapping_version") == version and SOURCE_ID in run.get("source_files", [])
            and run.get("source_checksums_json", {}).get(SOURCE_ID) == SOURCE_SHA, "IMPORT_RUN_PROOF_INVALID")


def inspect_snapshot(snapshot: dict, source: list[dict]) -> dict:
    require(set(snapshot) == set(FIELDS), "SNAPSHOT_INCOMPLETE")
    for handle, rows in snapshot.items():
        index(rows)
        require(all(set(r) <= set(FIELDS[handle]) | {"recordID", "revision", "createdAt"}
                    and common.ID_RE.fullmatch(str(r.get("recordID", ""))) and type(r.get("revision")) is int and r["revision"] > 0
                    and (handle == "networks" or r.get("network_id") == NETWORK_ID) for r in rows), "SNAPSHOT_SCOPE_INVALID")
    network = snapshot["networks"]
    require(len(network) == 1 and network[0]["recordID"] == NETWORK_ID and network[0].get("code") == "EPILANIYA_MIGRATION_20260925" and network[0].get("active") is True, "NETWORK_CHANGED")
    branches = snapshot["branches"]
    require(len(branches) == 1 and branches[0]["recordID"] == BRANCH_ID and branches[0].get("code") == "YC-710247"
            and branches[0].get("active") is True and branches[0].get("timezone") == "Europe/Volgograd", "BRANCH_CHANGED")
    clients, categories, runs = (index(snapshot[h]) for h in ("clients", "client_categories", "import_runs"))
    require(set(clients) == {r["clientId"] for r in source} and set(categories) == {r["categoryId"] for r in source}, "TARGET_COHORT_CHANGED")
    plans, context = [], []
    for proof in source:
        mapping = [m for m in snapshot["external_ids"] if m.get("entity_kind") == "clients" and m.get("external_id") == proof["sourceKey"]]
        require(len(mapping) == 1 and mapping[0].get("source_system") == "yclients" and mapping[0].get("source_tenant") == "710247"
                and mapping[0].get("target_module") == "clients" and mapping[0].get("target_record_id") == proof["clientId"], "SOURCE_MAPPING_CHANGED")
        client, category = clients[proof["clientId"]], categories[proof["categoryId"]]
        require(client.get("active") is True and not client.get("merged_into_id") and category.get("active") is True
                and category.get("name") == proof["categoryName"], "TARGET_CHANGED")
        run = runs.get(mapping[0].get("import_run_id"), {})
        verify_run(run, "legacy-clients-visits-v1")
        assigned, origin = timestamp(run)
        links = [m for m in snapshot["external_ids"] if m.get("entity_kind") == MODULE and m.get("external_id") == proof["externalId"]]
        require(len(links) <= 1, "CATEGORY_MAPPING_DUPLICATE")
        existing = None
        if links:
            require(links[0].get("target_module") == "client_category_links", "CATEGORY_MAPPING_INVALID")
            existing = index(snapshot["client_category_links"]).get(links[0].get("target_record_id"))
            require(existing and existing.get("client_id") == proof["clientId"] and existing.get("category_id") == proof["categoryId"]
                    and existing.get("origin") == "import" and not existing.get("rule_id") and existing.get("assigned_at") == assigned, "CATEGORY_MAPPING_INVALID")
            verify_run(runs.get(links[0].get("import_run_id"), {}), VERSION)
        require(not any(r.get("client_id") == proof["clientId"] and r.get("category_id") == proof["categoryId"] and r.get("origin") == "import"
                        and r["recordID"] != (existing or {}).get("recordID") for r in snapshot["client_category_links"]), "UNMAPPED_IMPORT_CATEGORY_LINK")
        plans.append({**proof, "assignedAt": assigned, "assignedAtSource": origin, "clientRevision": client["revision"],
                      "status": "mapped_revoked" if existing and existing.get("revoked_at") else "mapped" if existing else "new",
                      "linkId": existing["recordID"] if existing else None})
        context.append({"sourceMapping": mapping[0], "sourceRun": run, "clientId": client["recordID"], "category": category})
    return {"plans": plans, "contextHash": digest(context), "mapped": sum(p["status"] != "new" for p in plans)}


def check_result(result: dict, before: dict, *, applied: bool = False) -> None:
    require(common.SHA_RE.fullmatch(str(result.get("previewHash", ""))) and result.get("issues") == [] and result.get("counts") == {MODULE: 3}
            and result.get("supportedModules") == [MODULE] and result.get("skipped") == before["mapped"]
            and result.get("inserted") == (3 - before["mapped"] if applied else 0), "NATIVE_RESULT_INVALID")
    rows = result.get("rows")
    require(isinstance(rows, list) and len(rows) == 3, "NATIVE_RESULT_ROWS_INVALID")
    for expected, row in zip(before["plans"], rows):
        fields = ("sourceKey", "sourceRow", "contentHash", "externalId", "clientId", "categoryId", "assignedAt", "assignedAtSource", "status")
        require(all(row.get(k) == expected[k] for k in fields), "NATIVE_RESULT_PLAN_CHANGED")
        require(row.get("clientRevision") == expected["clientRevision"] + int(applied and expected["status"] == "new"), "NATIVE_RESULT_REVISION_CHANGED")
        require(common.ID_RE.fullmatch(str(row.get("linkId", ""))) if applied else row.get("linkId") == expected["linkId"], "NATIVE_RESULT_LINK_INVALID")


def readback(snapshot: dict, source: list[dict], before_snapshot: dict, before: dict, result: dict, request: dict, actor: str) -> None:
    current = inspect_snapshot(snapshot, source)
    require(current["mapped"] == 3 and current["contextHash"] == before["contextHash"], "READBACK_SCOPE_CHANGED")
    check_result(result, before, applied=True)
    require(result.get("run", {}).get("recordID"), "READBACK_RUN_MISSING")
    run = index(snapshot["import_runs"]).get(result["run"]["recordID"], {})
    verify_run(run, VERSION)
    require(run.get("approved_by") == actor and run.get("backup_reference") == request["backupReference"]
            and run.get("source_files") == request["sourceFileIds"] and run.get("source_checksums_json") == request["checksums"], "READBACK_RUN_CHANGED")
    prior_links = index(before_snapshot["client_category_links"])
    actual_links = index(snapshot["client_category_links"])
    for ident, prior in prior_links.items():
        require(actual_links.get(ident) == prior, "INDEPENDENT_CATEGORY_LINK_CHANGED")
    new_ids = set()
    clients = index(snapshot["clients"])
    for expected, row in zip(before["plans"], result["rows"]):
        link = actual_links.get(row["linkId"], {})
        require(link.get("client_id") == expected["clientId"] and link.get("category_id") == expected["categoryId"]
                and link.get("origin") == "import" and not link.get("rule_id") and link.get("assigned_at") == expected["assignedAt"], "READBACK_LINK_CHANGED")
        if expected["status"] == "new":
            require(not link.get("revoked_at"), "READBACK_LINK_CHANGED")
            new_ids.add(row["linkId"])
            maps = [m for m in snapshot["external_ids"] if m.get("entity_kind") == MODULE and m.get("external_id") == expected["externalId"]]
            require(len(maps) == 1 and maps[0].get("target_record_id") == row["linkId"] and maps[0].get("import_run_id") == run["recordID"], "READBACK_MAPPING_CHANGED")
        require(clients[expected["clientId"]]["revision"] == row["clientRevision"], "READBACK_CLIENT_REVISION_CHANGED")
    require(set(actual_links) == set(prior_links) | new_ids, "READBACK_LINK_COHORT_CHANGED")


def execute(adapter, state, path, command, recheck):
    saved = command["envelope"]
    require(not command.get("rejectedWithoutReceipt") and saved.get("code") == "WF-27" and common.KEY_RE.fullmatch(saved["operationKey"])
            and saved["requestHash"] == digest({"code": "WF-27", "request": saved["request"]})
            and saved["request"]["networkId"] == NETWORK_ID and saved["request"]["records"] == state["records"], "JOURNAL_ENVELOPE_INVALID")
    request = saved["request"]
    expected = {"networkId": NETWORK_ID, "sourceSystem": "yclients", "sourceTenant": "710247", "mappingVersion": VERSION,
                "sourceFileIds": [SOURCE_ID, state["packetAttachment"]["id"]],
                "checksums": {SOURCE_ID: SOURCE_SHA, state["packetAttachment"]["id"]: state["packetSha256"]},
                "records": state["records"], "mode": request.get("mode")}
    require(request.get("mode") in ("preview", "apply"), "JOURNAL_ENVELOPE_INVALID")
    if request["mode"] == "apply":
        expected.update(confirm=True, previewHash=state["previews"][-1]["result"]["previewHash"], backupReference=state["backup"]["reference"])
    require(request == expected, "JOURNAL_ENVELOPE_INVALID")
    while True:
        status, result = receipt_result(adapter.receipt(NETWORK_ID, saved["operationKey"]), saved, state["actorId"])
        if status == "success":
            command["result"] = result
            save(path, state)
            return result
        if status == "concurrent":
            require(command.get("concurrentRetries", 0) < 2, "CONCURRENT_UPDATE_REVIEW_REQUIRED")
            command["concurrentRetries"] = command.get("concurrentRetries", 0) + 1
        recheck()
        command["attempts"] = command.get("attempts", 0) + 1
        save(path, state)
        try:
            response = adapter.command("WF-27", saved["operationKey"], saved["request"])
        except Exception as error:
            command["lastTransportError"] = type(error).__name__
            save(path, state)
            raise RuntimeError("COMMAND_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE") from None
        receipt = adapter.receipt(NETWORK_ID, saved["operationKey"])
        if receipt is None:
            if isinstance(response, dict) and response.get("ok") is False:
                command["rejectedWithoutReceipt"] = True
                save(path, state)
                raise ValueError("COMMAND_REJECTED_WITHOUT_RECEIPT")
            raise RuntimeError("COMMAND_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE")


def command(request: dict) -> dict:
    return {"envelope": {"code": "WF-27", "operationKey": "client-categories:710247:" + uuid4().hex,
                         "request": request, "requestHash": digest({"code": "WF-27", "request": request})}, "attempts": 0}


def run(path: Path, *, mode="inspect", adapter=None, source_path=None, backup_reference=BACKUP):
    require(mode in ("inspect", "preview", "apply"), "MODE_INVALID")
    source = load_source(source_path)
    packet = records(source)
    body = common.prepared.json_bytes(packet)
    packet_sha = hashlib.sha256(body).hexdigest()
    adapter = adapter or CategoryAdapter()
    actor = adapter.actor_id()
    require(common.ID_RE.fullmatch(actor), "ACTOR_INVALID")
    source_attachment = adapter.attachment(SOURCE_ID, actor)
    require(source_attachment["sha256"] == SOURCE_SHA, "SOURCE_ATTACHMENT_CHANGED")
    snapshot = adapter.snapshot(source)
    inspected = inspect_snapshot(snapshot, source)
    summary = lambda current: {"rows": 3, "mapped": current["mapped"], "pending": 3-current["mapped"]}
    if mode == "inspect":
        return {"mode": mode, **summary(inspected)}
    require(backup_reference == BACKUP, "BACKUP_REFERENCE_NOT_PINNED")
    ref, hashes = verify_backup(backup_reference)
    common._private_directory(path.parent)
    lock_path = path.with_name(path.name + ".lock")
    require(not lock_path.is_symlink(), "JOURNAL_LOCK_INVALID")
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        common._private_path(lock_path)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        ctx = {"format": FORMAT, "actorId": actor, "networkId": NETWORK_ID, "branchId": BRANCH_ID, "stageSha256": STAGE_SHA,
               "sourceAttachment": source_attachment, "source": source, "records": packet, "packetSha256": packet_sha,
               "contextHash": inspected["contextHash"], "backup": {"reference": ref, "sha256": hashes}}
        if path.exists() or path.is_symlink():
            common._private_path(path)
            state = json.loads(path.read_bytes())
            require(all(state.get(k) == v for k, v in ctx.items()), "JOURNAL_CONTEXT_DRIFT")
        else:
            state = {**ctx, "previews": []}
            save(path, state)
        if "apply" in state:
            require(mode == "apply", "APPLY_PENDING_RESUME_APPLY_REQUIRED")
        def fresh():
            require(adapter.actor_id() == actor, "ACTOR_CHANGED")
            require(load_source(source_path) == source and adapter.attachment(SOURCE_ID, actor) == source_attachment, "SOURCE_PROOF_CHANGED")
            if state.get("packetAttachment"):
                require(adapter.attachment(state["packetAttachment"]["id"], actor) == state["packetAttachment"], "PACKET_ATTACHMENT_CHANGED")
            snap = adapter.snapshot(source)
            current = inspect_snapshot(snap, source)
            require(current["contextHash"] == state["contextHash"], "JOURNAL_CONTEXT_DRIFT")
            return snap, current
        if not state.get("packetAttachment"):
            require(not state.get("upload"), "UPLOAD_OUTCOME_UNKNOWN_REVIEW_REQUIRED")
            fresh()
            state["upload"] = {"name": "client-categories-710247-" + packet_sha[:16] + ".json", "bytes": len(body), "sha256": packet_sha}
            save(path, state)
            try:
                ident, checksum = adapter.upload(body, state["upload"]["name"])
            except Exception as error:
                state["upload"]["lastTransportError"] = type(error).__name__
                save(path, state)
                raise RuntimeError("UPLOAD_OUTCOME_UNKNOWN_REVIEW_REQUIRED") from None
            require(common.ID_RE.fullmatch(str(ident)) and checksum == packet_sha, "UPLOAD_PROOF_MISMATCH")
            state["packetAttachment"] = {"id": str(ident), "sha256": checksum, "bytes": len(body)}
            save(path, state)
            fresh()
        # Revalidate the exact uploaded bytes even when a saved receipt will
        # avoid another native send (including an already committed apply).
        fresh()
        base = {"networkId": NETWORK_ID, "sourceSystem": "yclients", "sourceTenant": "710247", "mappingVersion": VERSION,
                "sourceFileIds": [SOURCE_ID, state["packetAttachment"]["id"]],
                "checksums": {SOURCE_ID: SOURCE_SHA, state["packetAttachment"]["id"]: packet_sha}, "records": packet}
        def recheck():
            fresh()
            require(verify_backup(state["backup"]["reference"], state["backup"]["sha256"])[0] == ref, "BACKUP_REFERENCE_CHANGED")
        if "apply" in state:
            saved = state["apply"]
            result = execute(adapter, state, path, saved, recheck)
        else:
            prior = state["previews"][-1] if state["previews"] else None
            if prior and "result" not in prior:
                preview = execute(adapter, state, path, prior, recheck)
            else:
                preview = None
            if mode == "preview" and prior:
                current = fresh()[1]
                preview = preview or execute(adapter, state, path, prior, recheck)
                check_result(preview, current)
                return {"mode": mode, **summary(current), "previewed": 3}
            snap, current = fresh()
            pending = command({**base, "mode": "preview"})
            state["previews"].append(pending)
            save(path, state)
            preview = execute(adapter, state, path, pending, recheck)
            check_result(preview, current)
            if mode == "preview":
                return {"mode": mode, **summary(current), "previewed": 3}
            state["beforeSnapshot"], state["before"] = snap, current
            state["apply"] = command({**base, "mode": "apply", "confirm": True, "previewHash": preview["previewHash"], "backupReference": ref})
            save(path, state)
            result = execute(adapter, state, path, state["apply"], recheck)
        fresh()
        snap = adapter.snapshot(source, result.get("run", {}).get("recordID"))
        readback(snap, source, state["beforeSnapshot"], state["before"], result, state["apply"]["envelope"]["request"], actor)
        state["verified"] = True
        save(path, state)
        return {"mode": mode, "rows": 3, "mapped": 3, "pending": 0, "verified": True,
                "inserted": result["inserted"], "skipped": result["skipped"]}
    finally:
        os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state", type=Path, default=ROOT / ".runtime/client-categories-710247/journal.json")
    parser.add_argument("--source-stage", type=Path)
    parser.add_argument("--backup-reference", default=BACKUP)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--preview", action="store_true")
    modes.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    try:
        result = run(args.state, mode="apply" if args.apply else "preview" if args.preview else "inspect",
                     source_path=args.source_stage, backup_reference=args.backup_reference)
        print(json.dumps(result, ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"error": str(error) if isinstance(error, (ValueError, RuntimeError)) else type(error).__name__}), file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
