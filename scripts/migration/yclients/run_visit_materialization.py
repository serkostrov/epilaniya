#!/usr/bin/env python3
"""Inspect, preview or resume the reviewed Krasnoarmeyskiy WF-37 materialization.

Default inspect is read-only and creates no journal. --preview invokes native
WF-37 previews (operation receipts are written) and saves private plans.
--apply creates/verifies a real backup, takes a fresh preview for each batch,
submits only native actions, independently reads back, then runs WF-12 once per
linked client. An uncertain command is resumed only with its saved envelope.
--backup-reference reuses a restorable private backup after the same verification;
its canonical reference and file hashes are pinned before commands and on resume.
The whole source cohort must contain 3769 rows. The pinned evidence excludes
exactly five disputed logical records (one old/new source-key alternative per
pair), leaving 3764 selected rows. Completion is explicitly partial.
No source uploads, direct database writes or financial facts are synthesized.
"""
from __future__ import annotations

import argparse
from collections import Counter
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from typing import Any
from uuid import uuid4
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from scripts.migration.yclients import run_yclients_products as common

NETWORK_ID = "515236727552475137"
BRANCH_ID = "8000000000000001341"
SOURCE_TENANT = "710247"
NETWORK_CODE = "EPILANIYA_MIGRATION_20260925"
BRANCH_CODE = "YC-710247"
TIMEZONE = "Europe/Volgograd"
EXPECTED_ROWS = 3769
EXPECTED_EXCLUDED = 5
EXCLUSION_EVIDENCE_SHA256 = "d572063a86b3189e1d7afede64b81ce9117a1deac897030af6b19d2984652dd5"
BATCH_SIZE = 100
FORMAT = "epilaniya.visit-materialization-runner.v1"
STATES = {"Ожидание клиента": "booked", "Клиент подтвердил": "confirmed",
          "Клиент пришёл": "arrived", "Клиент не пришёл": "no_show"}
HANDLES = ("networks", "branches", "legacy_visits", "external_ids", "import_runs",
           "lifecycle_states", "visits", "visit_items", "client_metrics")
SOURCE_METADATA_FIELDS = ("network_id", "branch_id", "source_key", "content_hash", "source_file_sha256", "visit_id")
VISIT_METADATA_FIELDS = ("network_id", "branch_id", "source_legacy_visit_id", "source_key", "source_file_sha256", "source_content_hash")
digest = common.digest
save_state = common.save_state
verify_backup = common.verify_backup


def require(condition: Any, code: str) -> None:
    if not condition:
        raise ValueError(code)


def load_exclusions(path: Path) -> list[dict]:
    common._private_path(path)
    body = path.read_bytes()
    require(hashlib.sha256(body).hexdigest() == EXCLUSION_EVIDENCE_SHA256, "EXCLUSION_EVIDENCE_CHANGED")
    evidence = json.loads(body)
    pairs = evidence.get("changes", [])
    require(evidence.get("format") == "epilaniya.kras-five-changed-visits-local-audit.v1"
            and len(pairs) == EXPECTED_EXCLUDED, "EXCLUSION_EVIDENCE_INVALID")
    result = []
    for pair in pairs:
        alternatives = [{"sourceKey": pair[prefix + "SourceKey"], "contentHash": pair[prefix + "ContentHash"],
                         "fileSha256": evidence[prefix + "FileSha256"]} for prefix in ("old", "future")]
        require(all(common.SHA_RE.fullmatch(value) for alternative in alternatives for value in alternative.values()),
                "EXCLUSION_EVIDENCE_INVALID")
        result.append(alternatives)
    require(len({v["sourceKey"] for pair in result for v in pair}) == EXPECTED_EXCLUDED * 2, "EXCLUSION_EVIDENCE_DUPLICATE")
    return result


def select_sources(inv: dict, pairs: list[list[dict]]) -> dict:
    by_key = {row["source_key"]: row for row in inv["sources"]}
    excluded = []
    for pair in pairs:
        present = [proof for proof in pair if proof["sourceKey"] in by_key]
        require(len(present) == 1, "EXCLUSION_PAIR_MEMBERSHIP_INVALID")
        proof = present[0]
        row = by_key[proof["sourceKey"]]
        require(row.get("withheld") is True and row["content_hash"] == proof["contentHash"] and row["source_file_sha256"] == proof["fileSha256"],
                "EXCLUSION_SOURCE_PROOF_CHANGED")
        excluded.append({"id": row["recordID"], "sourceKey": row["source_key"], "contentHash": row["content_hash"],
                         "fileSha256": row["source_file_sha256"], "revision": row["revision"]})
    excluded_ids = {row["id"] for row in excluded}
    selected = [row for row in inv["sources"] if row["recordID"] not in excluded_ids]
    require(len(excluded_ids) == EXPECTED_EXCLUDED and len(selected) == EXPECTED_ROWS - EXPECTED_EXCLUDED,
            "SELECTED_COHORT_COUNT_CHANGED")
    return {"rows": selected, "excluded": excluded, "ids": [row["recordID"] for row in selected]}


def decode(row: dict, fields: list[dict], *, metadata_fields: tuple[str, ...] | None = None) -> dict:
    """Match domain decode, including JSON values and omitted nulls."""
    result = {"recordID": str(row["id"]), "revision": int(row["revision"])}
    if row.get("withheld") is True:
        result["withheld"] = True
        require(metadata_fields is not None and set(row.get("values", {})) <= set(metadata_fields),
                "WITHHELD_PAYLOAD_FORBIDDEN")
        # Domain decoding defaults absent multi fields to []; that default must
        # not widen this deliberately restricted projection.
        fields = [field for field in fields if field["name"] in metadata_fields]
    for field in fields:
        values = row.get("values", {}).get(field["name"]) or []
        multi = field.get("multi") or field["logical_type"].startswith("RS:") or field["logical_type"] == "FS"
        def one(value: Any) -> Any:
            if value is None:
                return None
            if field["logical_type"] == "B":
                require(common._bool(value) is not None, "NATIVE_BOOLEAN_INVALID")
                return common._bool(value)
            if field["logical_type"] == "J":
                return json.loads(value) if isinstance(value, str) else value
            return str(value)
        value = [one(v) for v in values] if multi else one(values[0] if values else None)
        if value is not None:
            result[field["name"]] = value
    return result


class VisitAdapter(common.LiveAdapter):
    def metric_snapshot(self, network_id: str, client_id: str) -> dict:
        """Independent per-client readback without loading any source/visit rows."""
        from scripts.config.common import query, read_json
        require(network_id == NETWORK_ID and isinstance(client_id, str)
                and common.ID_RE.fullmatch(client_id), "METRIC_QUERY_SCOPE_INVALID")
        registry = read_json(ROOT / "config/generated/registry.json")
        namespace = str(registry["namespaceID"])
        require(common.ID_RE.fullmatch(namespace), "REGISTRY_NAMESPACE_INVALID")
        parts = []
        handles = ("networks", "branches", "client_metrics")
        for handle in handles:
            module = registry["modules"][handle]
            require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", module["table"]) and
                    common.ID_RE.fullmatch(str(module["moduleID"])), "REGISTRY_MODULE_INVALID")
            where = (f"rel_module={module['moduleID']} AND rel_namespace={namespace} AND deleted_at IS NULL AND "
                     + (f"id={network_id}" if handle == "networks" else
                        f"\"values\"->'network_id'->>0='{network_id}'"))
            if handle == "branches":
                where += f" AND id={BRANCH_ID}"
            if handle == "client_metrics":
                where += f" AND \"values\"->'client_id'->>0='{client_id}'"
            parts.append(f"'{handle}',(SELECT coalesce(json_agg(json_build_object("
                         f"'id',id::text,'revision',revision,'values',\"values\") ORDER BY id),'[]'::json) "
                         f"FROM \"{module['table']}\" WHERE {where})")
        raw = json.loads(query("SELECT json_build_object(" + ",".join(parts) + ")"))
        return {handle: [decode(row, registry["modules"][handle]["fields"]) for row in raw[handle]]
                for handle in handles}

    def snapshot(self, network_id: str = NETWORK_ID) -> dict:
        """One SQL snapshot; network/namespace predicates, no UI pagination cap."""
        from scripts.config.common import query, read_json
        require(network_id == NETWORK_ID, "NETWORK_SCOPE_INVALID")
        registry = read_json(ROOT / "config/generated/registry.json")
        namespace = str(registry["namespaceID"])
        require(common.ID_RE.fullmatch(namespace), "REGISTRY_NAMESPACE_INVALID")
        keys = getattr(self, "withheld_keys", ())
        require(len(keys) == EXPECTED_EXCLUDED * 2 and len(set(keys)) == len(keys)
                and all(common.SHA_RE.fullmatch(key) for key in keys), "EXCLUSION_QUERY_KEYS_INVALID")
        key_sql = ",".join("'" + key + "'" for key in keys) or "NULL"
        def scope(handle: str) -> str:
            module = registry["modules"][handle]
            require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", module["table"]) and
                    common.ID_RE.fullmatch(str(module["moduleID"])), "REGISTRY_MODULE_INVALID")
            return (f"rel_module={module['moduleID']} AND rel_namespace={namespace} AND deleted_at IS NULL AND "
                    + (f"id={network_id}" if handle == "networks" else f"\"values\"->'network_id'->>0='{network_id}'"))
        source_scope, visit_scope = scope("legacy_visits"), scope("visits")
        source_table, visit_table = registry["modules"]["legacy_visits"]["table"], registry["modules"]["visits"]["table"]
        cte = (f'WITH cohort_sources AS (SELECT id::text AS id,"values"->\'source_key\'->>0 AS source_key,'
               f'"values"->\'visit_id\'->>0 AS visit_id FROM "{source_table}" WHERE {source_scope} '
               f'AND "values"->\'branch_id\'->>0=\'{BRANCH_ID}\'), '
               f'withheld_sources AS (SELECT id,visit_id FROM cohort_sources WHERE source_key IN ({key_sql})), '
               f'cohort_visits AS (SELECT id::text AS id FROM "{visit_table}" WHERE {visit_scope} AND '
               f'("values"->\'source_legacy_visit_id\'->>0 IN (SELECT id FROM cohort_sources) OR '
               f'"values"->\'source_key\'->>0 IN (SELECT source_key FROM cohort_sources) OR '
               f'id::text IN (SELECT visit_id FROM cohort_sources))), '
               f'withheld_visits AS (SELECT id::text AS id FROM "{visit_table}" WHERE {visit_scope} AND '
               f'("values"->\'source_legacy_visit_id\'->>0 IN (SELECT id FROM withheld_sources) OR '
               f'"values"->\'source_key\'->>0 IN ({key_sql}) OR id::text IN (SELECT visit_id FROM withheld_sources))) ')
        parts = []
        for handle in HANDLES:
            module = registry["modules"][handle]
            where, table = scope(handle), module["table"]
            withheld, values = "false", '"values"'
            if handle in ("legacy_visits", "visits"):
                withheld = "id::text IN (SELECT id FROM " + ("withheld_sources" if handle == "legacy_visits" else "withheld_visits") + ")"
                fields = SOURCE_METADATA_FIELDS if handle == "legacy_visits" else VISIT_METADATA_FIELDS
                metadata = "jsonb_build_object(" + ",".join(f"'{field}',\"values\"->'{field}'" for field in fields) + ")"
                values = f'CASE WHEN {withheld} THEN {metadata} ELSE "values" END'
            if handle == "legacy_visits":
                where += f' AND "values"->\'branch_id\'->>0=\'{BRANCH_ID}\''
            if handle == "visits":
                where += ' AND id::text IN (SELECT id FROM cohort_visits)'
            if handle == "visit_items":
                where += (' AND "values"->\'visit_id\'->>0 IN (SELECT id FROM cohort_visits)'
                          ' AND ("values"->\'visit_id\'->>0) NOT IN (SELECT id FROM withheld_visits)')
            if handle == "import_runs":
                # Provenance validation never needs source issue payloads.
                fields = ("network_id", "state", "source_system", "source_files", "source_checksums_json", "mapping_version")
                values = "jsonb_build_object(" + ",".join(f"'{field}',\"values\"->'{field}'" for field in fields) + ")"
            if handle == "client_metrics":
                client_id = getattr(self, "metric_client_id", None)
                require(client_id is None or common.ID_RE.fullmatch(client_id), "METRIC_QUERY_SCOPE_INVALID")
                where += " AND " + (f'"values"->\'client_id\'->>0=\'{client_id}\'' if client_id else "false")
            parts.append(f"'{handle}',(SELECT coalesce(json_agg(json_build_object("
                         f"'id',id::text,'revision',revision,'withheld',{withheld},'values',{values}) ORDER BY id),'[]'::json) "
                         f'FROM "{table}" WHERE {where})')
        raw = json.loads(query(cte + "SELECT json_build_object(" + ",".join(parts) + ")"))
        metadata = {"legacy_visits": SOURCE_METADATA_FIELDS, "visits": VISIT_METADATA_FIELDS}
        return {handle: [decode(row, registry["modules"][handle]["fields"], metadata_fields=metadata.get(handle)) for row in raw[handle]]
                for handle in HANDLES}


def rubles(value: Any) -> str | None:
    if value is None or value == "":
        return None
    require(type(value) in (str, int, float), "SOURCE_AMOUNT_INVALID")
    text = re.sub(r"\s", "", str(value)).replace(",", ".")
    require(re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.[0-9]{1,2})?", text), "SOURCE_AMOUNT_INVALID")
    whole, _, fraction = text.partition(".")
    amount = int(whole) * 100 + int(fraction.ljust(2, "0"))
    require(amount <= 2**53 - 1, "SOURCE_AMOUNT_INVALID")
    return str(amount)


def instant(value: str) -> str:
    require(isinstance(value, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}", value),
            "SOURCE_TIME_INVALID")
    wall = datetime.fromisoformat(value)
    zone = ZoneInfo(TIMEZONE)
    choices = {wall.replace(tzinfo=zone, fold=fold).astimezone(timezone.utc) for fold in (0, 1)
               if wall.replace(tzinfo=zone, fold=fold).astimezone(timezone.utc).astimezone(zone).replace(tzinfo=None) == wall}
    require(len(choices) == 1, "SOURCE_TIME_AMBIGUOUS")
    return next(iter(choices)).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def source_digest(row: dict) -> str:
    return digest({k: v for k, v in row.items() if k not in ("revision", "visit_id")})


def unique(rows: list[dict], key: str = "recordID") -> dict:
    result = {row[key]: row for row in rows}
    require(len(result) == len(rows), "DUPLICATE_NATIVE_RECORD")
    return result


def check_working_scope(snapshot: dict) -> None:
    require(len(snapshot["networks"]) == 1 and snapshot["networks"][0]["recordID"] == NETWORK_ID
            and snapshot["networks"][0].get("code") == NETWORK_CODE and snapshot["networks"][0].get("active") is True,
            "WORKING_NETWORK_INVALID")
    branch = unique(snapshot["branches"]).get(BRANCH_ID, {})
    require(branch.get("code") == BRANCH_CODE and branch.get("timezone") == TIMEZONE and branch.get("active") is True,
            "WORKING_BRANCH_INVALID")


def check_metric_snapshot(snapshot: dict, client_id: str) -> None:
    require(set(snapshot) == {"networks", "branches", "client_metrics"}, "METRIC_SNAPSHOT_INCOMPLETE")
    for handle, rows in snapshot.items():
        require(isinstance(rows, list), "METRIC_SNAPSHOT_INVALID")
        unique(rows)
        require(all(common.ID_RE.fullmatch(str(row.get("recordID", "")))
                    and type(row.get("revision")) is int and row["revision"] > 0
                    and (handle == "networks" or row.get("network_id") == NETWORK_ID) for row in rows),
                "METRIC_SNAPSHOT_SCOPE_INVALID")
    check_working_scope(snapshot)
    require(len(snapshot["branches"]) == 1, "METRIC_SNAPSHOT_SCOPE_INVALID")
    metrics = snapshot["client_metrics"]
    require(all(row.get("client_id") == client_id for row in metrics), "METRIC_CLIENT_SCOPE_CHANGED")
    require(len(metrics) <= 1, "METRICS_READBACK_DUPLICATE")


def inventory(snapshot: dict) -> dict:
    require(set(snapshot) == set(HANDLES), "SNAPSHOT_INCOMPLETE")
    for handle, rows in snapshot.items():
        unique(rows)
        require(all(common.ID_RE.fullmatch(row["recordID"]) and type(row["revision"]) is int and row["revision"] > 0
                    and (handle == "networks" or row.get("network_id") == NETWORK_ID) for row in rows), "SNAPSHOT_SCOPE_INVALID")
    check_working_scope(snapshot)
    states = {}
    for code in STATES.values():
        matches = [row for row in snapshot["lifecycle_states"] if row.get("entity_kind") == "visit"
                   and row.get("active") is True and row.get("code") == code]
        require(len(matches) == 1 and matches[0].get("counts_as_attended") is (code == "arrived")
                and matches[0].get("occupies_slot") is (code in ("booked", "confirmed")), "VISIT_STATE_INVALID")
        states[code] = matches[0]["recordID"]
    sources = sorted((row for row in snapshot["legacy_visits"] if row.get("branch_id") == BRANCH_ID), key=lambda row: int(row["recordID"]))
    require(len(sources) == EXPECTED_ROWS, "SOURCE_ROW_COUNT_CHANGED")
    withheld_sources = [row for row in sources if row.get("withheld") is True]
    full_sources = [row for row in sources if row.get("withheld") is not True]
    require(len(withheld_sources) == EXPECTED_EXCLUDED and len(full_sources) == EXPECTED_ROWS - EXPECTED_EXCLUDED,
            "SOURCE_PROJECTION_COUNT_CHANGED")
    require(all(set(row) <= set(SOURCE_METADATA_FIELDS) | {"recordID", "revision", "withheld"} for row in withheld_sources)
            and all(set(row) <= set(VISIT_METADATA_FIELDS) | {"recordID", "revision", "withheld"}
                    for row in snapshot["visits"] if row.get("withheld") is True), "WITHHELD_PAYLOAD_FORBIDDEN")
    require(len({row.get("source_key") for row in sources}) == len(sources), "SOURCE_KEY_DUPLICATE")
    status_counts = Counter(row.get("operator_correction_json", {}).get("status", row.get("status")) for row in full_sources)
    require(set(status_counts) <= set(STATES), "SOURCE_STATE_VARIANTS_CHANGED")
    runs, visits = unique(snapshot["import_runs"]), unique(snapshot["visits"])
    source_candidates = {}
    key_candidates = {}
    for visit in snapshot["visits"]:
        source_candidates.setdefault(visit.get("source_legacy_visit_id"), []).append(visit)
        key_candidates.setdefault(visit.get("source_key"), []).append(visit)
    links = {}
    for row in snapshot["external_ids"]:
        if (row.get("source_system") == "yclients" and row.get("source_tenant") == SOURCE_TENANT
                and row.get("entity_kind") in ("legacy_visits", "visits")):
            key = (row["entity_kind"], row.get("external_id"))
            require(key not in links, "SOURCE_MAPPING_DUPLICATE")
            links[key] = row
    imported = {}
    for source in sources:
        require(all(common.SHA_RE.fullmatch(str(source.get(field, ""))) for field in
                    ("source_key", "source_file_sha256", "content_hash")), "SOURCE_PROVENANCE_INVALID")
        mapping = links.get(("legacy_visits", source["source_key"]), {})
        run = runs.get(mapping.get("import_run_id"), {})
        require(mapping.get("target_module") == "legacy_visits" and mapping.get("target_record_id") == source["recordID"]
                and run.get("source_system") == "yclients" and run.get("state") == "succeeded"
                and run.get("source_files") and source["source_file_sha256"] in run.get("source_checksums_json", {}).values(),
                "SOURCE_IMPORT_UNVERIFIED")
        mapping = links.get(("visits", source["source_key"]))
        target_id = source.get("visit_id")
        candidates = list({v["recordID"]: v for v in source_candidates.get(source["recordID"], []) +
                           key_candidates.get(source["source_key"], [])}.values())
        if not target_id and not mapping:
            require(not candidates, "UNMAPPED_NATIVE_VISIT")
            continue
        visit = visits.get(target_id, {})
        run = runs.get((mapping or {}).get("import_run_id"), {})
        require(mapping and mapping.get("target_module") == "visits" and mapping.get("target_record_id") == target_id
                and len(candidates) == 1 and candidates[0]["recordID"] == target_id
                and visit.get("branch_id") == BRANCH_ID and visit.get("source_legacy_visit_id") == source["recordID"]
                and visit.get("source_key") == source["source_key"] and visit.get("source_content_hash") == source["content_hash"]
                and visit.get("source_file_sha256") == source["source_file_sha256"]
                and run.get("mapping_version") == "ordinary-visits-v1" and run.get("state") == "succeeded"
                and run.get("source_system") == "yclients" and run.get("source_files")
                and source["source_file_sha256"] in run.get("source_checksums_json", {}).values(), "VISIT_PROVENANCE_CONFLICT")
        imported[source["recordID"]] = visit
    source_keys = {r["source_key"] for r in sources}
    require(not any(key[0] == "visits" and key[1] not in source_keys for key in links),
            "EXTRA_SOURCE_VISIT_MAPPING")
    source_info = [{"id": row["recordID"], "revision": row["revision"], "sourceHash": source_digest(row),
                    "sourceKey": row["source_key"], "fileSha256": row["source_file_sha256"],
                    "visitId": row.get("visit_id")} for row in sources]
    amounts = [rubles(item.get("final_price_rub")) for row in full_sources for item in row["services_json"]]
    return {"sources": sources, "states": states, "imported": imported, "sourceInfo": source_info,
            "sourceHash": digest([{k: v for k, v in row.items() if k not in ("revision", "visitId")} for row in source_info]),
            "counts": {"sourceRows": len(sources), "alreadyImported": len(imported), "pending": len(sources) - len(imported),
                       "selectedSourceItems": len(amounts), "knownFinalAmountMinor": str(sum(int(x) for x in amounts if x is not None)),
                       "unknownAmountCount": amounts.count(None), "stateCounts": {STATES[k]: v for k, v in status_counts.items()}}}


def expected_source_plan(source: dict, states: dict) -> tuple[dict, list[dict]]:
    correction, raw = source.get("operator_correction_json", {}), source.get("source_visit_json", {})
    names = correction.get("serviceNames")
    require(names is None or len(names) == len(source["services_json"]), "SOURCE_ITEM_NAMES_CHANGED")
    visit = {"branch_id": BRANCH_ID, "starts_at": instant(correction.get("startsAtLocal", source["starts_at_local"])),
             "state_id": states[STATES[correction.get("status", source["status"])]],
             "client_name_snapshot": correction.get("clientName", source.get("client_name")),
             "employee_name_snapshot": correction.get("employeeName", source.get("employee_name")),
             "note": correction.get("note", raw.get("comment")), "origin": "import",
             "source_legacy_visit_id": source["recordID"], "source_key": source["source_key"],
             "source_file_sha256": source["source_file_sha256"], "source_content_hash": source["content_hash"],
             **{name: None for name in ("ends_at", "duration_minutes", "sum_durations", "booking_policy_id", "request_purpose", "payment_state")}}
    items = [{"line_number": str(i + 1), "name_snapshot": names[i] if names is not None else item["service_name"],
              "base_unit_price_minor": rubles(item.get("base_price_rub")), "final_amount_minor": rubles(item.get("final_price_rub")),
              "quantity": None, "discount_bps": None, "duration_minutes": None} for i, item in enumerate(source["services_json"])]
    return visit, items


def validate_preview(result: dict, rows: list[dict], inv: dict) -> dict:
    require(common.SHA_RE.fullmatch(str(result.get("previewHash", ""))), "PREVIEW_HASH_INVALID")
    plans = result.get("visits")
    require(isinstance(plans, list) and [r.get("legacyVisitId") for r in plans] == [r["recordID"] for r in rows], "PREVIEW_ROWS_CHANGED")
    counts = dict(requested=len(rows), alreadyImported=0, visits=0, items=0, unlinkedClients=0,
                  unlinkedEmployees=0, knownFinalAmountMinor="0", unknownAmountCount=0)
    total = 0
    for source, plan in zip(rows, plans):
        if source["recordID"] in inv["imported"]:
            require(plan.get("visitId") == inv["imported"][source["recordID"]]["recordID"] and plan.get("visit") is None
                    and plan.get("items") == [], "PREVIEW_EXISTING_VISIT_CHANGED")
            counts["alreadyImported"] += 1
            continue
        expected, items = expected_source_plan(source, inv["states"])
        visit = plan.get("visit")
        require(plan.get("visitId") is None and isinstance(visit, dict)
                and set(visit) == set(expected) | {"client_id", "employee_id"}
                and all(visit.get(k) == v for k, v in expected.items()), "PREVIEW_SOURCE_PLAN_CHANGED")
        require(all(visit.get(k) is None or common.ID_RE.fullmatch(visit[k]) for k in ("client_id", "employee_id")), "PREVIEW_IDENTITY_INVALID")
        require(len(plan.get("items", [])) == len(items), "PREVIEW_ITEMS_CHANGED")
        for expected_item, item in zip(items, plan["items"]):
            require(set(item) == set(expected_item) | {"service_id"} and all(item.get(k) == v for k, v in expected_item.items())
                    and (item.get("service_id") is None or common.ID_RE.fullmatch(item["service_id"])), "PREVIEW_ITEM_CHANGED")
            amount = item["final_amount_minor"]
            total += int(amount) if amount is not None else 0
            counts["unknownAmountCount"] += amount is None
        counts["visits"] += 1
        counts["items"] += len(items)
        counts["unlinkedClients"] += visit["client_id"] is None
        counts["unlinkedEmployees"] += visit["employee_id"] is None
    counts["knownFinalAmountMinor"] = str(total)
    require(result.get("counts") == counts, "PREVIEW_COUNTS_CHANGED")
    return counts


def envelope(code: str, request: dict) -> dict:
    key = "visits:710247:" + code.lower() + ":" + uuid4().hex
    return {"code": code, "operationKey": key, "request": request,
            "requestHash": digest({"code": code, "request": request})}


def receipt_result(receipt: dict | None, saved: dict, actor_id: str) -> tuple[str, dict | None]:
    if receipt is None:
        return "missing", None
    require(receipt.get("operationKey") == saved["operationKey"] and receipt.get("actorId") == actor_id
            and receipt.get("command") == saved["code"] and receipt.get("requestHash") == saved["requestHash"], "RECEIPT_CONTEXT_CONFLICT")
    response = receipt.get("response", {})
    if receipt.get("status") == 409 and response.get("ok") is False and response.get("error", {}).get("code") == "CONCURRENT_UPDATE":
        return "concurrent", None
    require(receipt.get("status") == 200 and response.get("ok") is True and isinstance(response.get("result"), dict), "COMMAND_REJECTED")
    return "success", response["result"]


def execute(adapter: Any, state: dict, path: Path, command: dict, recheck: Any) -> dict:
    saved = command["envelope"]
    require(not command.get("rejectedWithoutReceipt"), "COMMAND_REJECTED_WITHOUT_RECEIPT")
    require(saved["requestHash"] == digest({"code": saved["code"], "request": saved["request"]})
            and saved["request"].get("networkId") == NETWORK_ID
            and saved["code"] in ("WF-37", "WF-12") and common.KEY_RE.fullmatch(saved["operationKey"]), "JOURNAL_ENVELOPE_INVALID")
    request = saved["request"]
    if saved["code"] == "WF-37":
        require(request.get("branchId") == BRANCH_ID and request.get("sourceTenant") == SOURCE_TENANT
                and request.get("mode") in ("preview", "apply") and 0 < len(request.get("rows", [])) <= BATCH_SIZE
                and all(row.get("legacyVisitId") in state["selectedIds"] for row in request["rows"]), "JOURNAL_COMMAND_SCOPE_INVALID")
    else:
        require(request.get("clientId") in state["metricClientIds"], "JOURNAL_COMMAND_SCOPE_INVALID")
    while True:
        status, result = receipt_result(adapter.receipt(NETWORK_ID, saved["operationKey"]), saved, state["actorId"])
        if status == "success":
            command["result"] = result
            save_state(path, state)
            return result
        if status == "concurrent":
            retries = command.get("concurrentRetries", 0)
            require(type(retries) is int and 0 <= retries < 2, "CONCURRENT_UPDATE_REVIEW_REQUIRED")
            command["concurrentRetries"] = retries + 1
        recheck()
        command["attempts"] = command.get("attempts", 0) + 1
        save_state(path, state)  # Complete actor-bound envelope reaches disk before send.
        try:
            response = adapter.command(saved["code"], saved["operationKey"], saved["request"])
        except Exception as error:
            command["lastTransportError"] = type(error).__name__
            save_state(path, state)
            raise RuntimeError("COMMAND_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE") from None
        # Receipt, never a transport success alone, is authoritative.
        status, _ = receipt_result(adapter.receipt(NETWORK_ID, saved["operationKey"]), saved, state["actorId"])
        if status == "missing":
            if isinstance(response, dict) and response.get("ok") is False:
                command["rejectedWithoutReceipt"] = True
                save_state(path, state)
                raise ValueError("COMMAND_REJECTED_WITHOUT_RECEIPT")
            raise RuntimeError("COMMAND_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE")


def compare_native(actual: dict, expected: dict, *, text_fields: tuple[str, ...] = ()) -> None:
    nullable = lambda value: None if value is None or value == "" else value
    # An Excel comment can be an integer. Corteza encode() stores text fields
    # with String(value); compare those exact digits without weakening numeric,
    # boolean or missing-value checks on any other field.
    def persisted(key: str, value: Any) -> Any:
        return str(value) if key in text_fields and type(value) is int else value
    require(all(nullable(actual.get(k)) == nullable(persisted(k, v)) for k, v in expected.items()),
            "NATIVE_PLAN_READBACK_MISMATCH")


def readback(snapshot: dict, inv: dict, preview: dict, result: dict) -> None:
    require(result.get("previewHash") == preview["previewHash"] and result.get("counts") == preview["counts"], "APPLY_RESULT_CHANGED")
    run = result.get("run", {})
    require(run.get("mapping_version") == "ordinary-visits-v1" and run.get("state") == "succeeded", "APPLY_RUN_INVALID")
    returned = unique(result.get("visits", []))
    require(len(returned) == len(preview["visits"]), "APPLY_VISIT_COUNT_CHANGED")
    for plan in preview["visits"]:
        visit = inv["imported"].get(plan["legacyVisitId"])
        require(visit and visit["recordID"] in returned, "VISIT_READBACK_INCOMPLETE")
        if plan["visit"] is None:
            require(visit["recordID"] == plan["visitId"], "EXISTING_VISIT_CHANGED")
            continue  # Preserve all later edits to already materialized visits.
        compare_native(visit, plan["visit"], text_fields=("note",))
        source = next(row for row in inv["sources"] if row["recordID"] == plan["legacyVisitId"])
        links = [link for link in snapshot["external_ids"] if link.get("source_system") == "yclients"
                 and link.get("source_tenant") == SOURCE_TENANT and link.get("entity_kind") == "visits"
                 and link.get("external_id") == source["source_key"]]
        require(len(links) == 1 and links[0].get("import_run_id") == run.get("recordID"), "APPLY_RUN_READBACK_MISMATCH")
        items = sorted((item for item in snapshot["visit_items"] if item.get("visit_id") == visit["recordID"]), key=lambda item: int(item["line_number"]))
        require(len(items) == len(plan["items"]), "ITEM_READBACK_COUNT_MISMATCH")
        for actual, expected in zip(items, plan["items"]):
            compare_native(actual, expected)


def context(actor: str) -> dict:
    require(common.ID_RE.fullmatch(actor), "ACTOR_INVALID")
    return {"format": FORMAT, "actorId": actor, "networkId": NETWORK_ID, "branchId": BRANCH_ID,
            "sourceTenant": SOURCE_TENANT, "networkCode": NETWORK_CODE, "branchCode": BRANCH_CODE,
            "timezone": TIMEZONE, "expectedRows": EXPECTED_ROWS, "batchSize": BATCH_SIZE,
            "exclusionEvidenceSha256": EXCLUSION_EVIDENCE_SHA256, "expectedExcluded": EXPECTED_EXCLUDED,
            "expectedSelected": EXPECTED_ROWS - EXPECTED_EXCLUDED}


def check_state(state: dict, ctx: dict, inv: dict) -> None:
    require(all(state.get(k) == v for k, v in ctx.items()) and state.get("sourceHash") == inv["sourceHash"], "JOURNAL_CONTEXT_DRIFT")
    require(isinstance(state.get("batches"), dict) and isinstance(state.get("metrics"), dict), "JOURNAL_INVALID")
    original = {r["id"]: r for r in state["sources"]}
    require(set(original) == {r["recordID"] for r in inv["sources"]}, "JOURNAL_SOURCE_IDS_CHANGED")
    for row in inv["sources"]:
        before = original[row["recordID"]]
        expected_revision = before["revision"] + int(not before["visitId"] and bool(row.get("visit_id")))
        require(row["revision"] == expected_revision and source_digest(row) == before["sourceHash"]
                and (not before["visitId"] or row.get("visit_id") == before["visitId"]), "JOURNAL_SOURCE_REVISION_DRIFT")


def add_command(state: dict, path: Path, holder: dict, name: str, code: str, request: dict) -> dict:
    require(name not in holder, "COMMAND_ALREADY_JOURNALED")
    holder[name] = {"envelope": envelope(code, request), "attempts": 0}
    save_state(path, state)
    return holder[name]


def run(state_path: Path, *, mode: str = "inspect", adapter: Any | None = None,
        exclusion_path: Path | None = None, progress: Any = None,
        backup_reference: str | None = None) -> dict:
    require(mode in ("inspect", "preview", "apply"), "MODE_INVALID")
    supplied_backup = None
    if backup_reference is not None:
        ref, hashes = verify_backup(backup_reference)
        supplied_backup = {"reference": ref, "sha256": hashes}
    pairs = load_exclusions(exclusion_path or ROOT / ".runtime/kras-five-changed-visits-audit.json")
    adapter = adapter or VisitAdapter()
    adapter.withheld_keys = tuple(proof["sourceKey"] for pair in pairs for proof in pair)
    ctx = context(adapter.actor_id())
    inv = inventory(adapter.snapshot(NETWORK_ID))
    selection = select_sources(inv, pairs)
    def summary(current: dict) -> dict:
        selected_imported = sum(i in current["imported"] for i in selection["ids"])
        return {**current["counts"], "selectedRows": len(selection["ids"]), "excludedRows": EXPECTED_EXCLUDED,
                "selectedImported": selected_imported, "selectedPending": len(selection["ids"]) - selected_imported,
                "partial": bool(EXPECTED_EXCLUDED), "wholeCohortComplete": False if EXPECTED_EXCLUDED else selected_imported == EXPECTED_ROWS}
    if mode == "inspect":
        return {"mode": mode, **summary(inv)}
    common._private_directory(state_path.parent)
    lock_path = state_path.with_name(state_path.name + ".lock")
    require(not lock_path.is_symlink(), "LOCK_SYMLINK_FORBIDDEN")
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        common._private_path(lock_path)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if state_path.exists() or state_path.is_symlink():
            common._private_path(state_path)
            state = json.loads(state_path.read_bytes())
            check_state(state, ctx, inv)
        else:
            state = {**ctx, "sourceHash": inv["sourceHash"], "sources": inv["sourceInfo"],
                     "selectedIds": selection["ids"], "exclusions": selection["excluded"],
                     "partial": bool(EXPECTED_EXCLUDED), "exclusionPairs": pairs, "batches": {}, "metrics": {}}
            save_state(state_path, state)
        require(state.get("selectedIds") == selection["ids"] and state.get("exclusions") == selection["excluded"]
                and state.get("exclusionPairs") == pairs and state.get("partial") is bool(EXPECTED_EXCLUDED), "JOURNAL_EXCLUSIONS_CHANGED")
        if supplied_backup is not None:
            if "backup" in state:
                require(state["backup"]["reference"] == supplied_backup["reference"], "BACKUP_REFERENCE_DRIFT")
                require(state["backup"]["sha256"] == supplied_backup["sha256"], "BACKUP_BYTES_CHANGED")
            else:
                state["backup"] = supplied_backup
                save_state(state_path, state)
        if "backup" in state:
            # Reject a changed saved backup before even submitting a preview.
            ref, _ = verify_backup(state["backup"]["reference"], state["backup"]["sha256"])
            require(ref == state["backup"]["reference"], "BACKUP_REFERENCE_DRIFT")

        def fresh() -> tuple[dict, dict]:
            require(adapter.actor_id() == ctx["actorId"], "ACTOR_CHANGED")
            snapshot = adapter.snapshot(NETWORK_ID)
            current = inventory(snapshot)
            check_state(state, ctx, current)
            current_selection = select_sources(current, pairs)
            require(current_selection["ids"] == state["selectedIds"] and current_selection["excluded"] == state["exclusions"], "JOURNAL_EXCLUSIONS_CHANGED")
            return snapshot, current

        def backup_check() -> None:
            if "backup" not in state:
                ref, hashes = verify_backup(adapter.backup())
                state["backup"] = {"reference": ref, "sha256": hashes}
                save_state(state_path, state)
            ref, _ = verify_backup(state["backup"]["reference"], state["backup"]["sha256"])
            require(ref == state["backup"]["reference"], "BACKUP_REFERENCE_DRIFT")

        previews = []
        all_ids = selection["ids"]
        def report(phase: str, completed: int, total: int) -> None:
            if progress:
                progress({"phase": phase, "completed": completed, "total": total, "excludedRows": EXPECTED_EXCLUDED})
        for offset in range(0, len(all_ids), BATCH_SIZE):
            ids = all_ids[offset:offset + BATCH_SIZE]
            name = str(offset // BATCH_SIZE + 1)
            batch = state["batches"].setdefault(name, {"sourceIds": ids, "previews": []})
            require(batch["sourceIds"] == ids, "BATCH_IDS_CHANGED")
            snapshot, current = fresh()
            rows = [row for row in current["sources"] if row["recordID"] in ids]
            if batch.get("verified"):
                require(all(i in current["imported"] for i in ids), "VERIFIED_BATCH_INCOMPLETE")
                report("materialize", offset + len(ids), len(all_ids))
                continue
            # An apply with an unknown result owns the exact preceding plan.
            # --preview must not replay that mutating command.
            if "apply" in batch:
                require(mode == "apply", "APPLY_PENDING_RESUME_APPLY_REQUIRED")
                backup_check()
                result = execute(adapter, state, state_path, batch["apply"], fresh)
                snapshot, current = fresh()
                readback(snapshot, current, batch["applyPreview"], result)
                batch["verified"] = True
                save_state(state_path, state)
                report("materialize", offset + len(ids), len(all_ids))
                continue
            # Preview-only runs may reuse their successful receipts; applying
            # always adds a new preview unless a prior preview is uncertain.
            prior = batch["previews"][-1] if batch["previews"] else None
            if prior and prior.get("rejectedWithoutReceipt"):
                raise ValueError("COMMAND_REJECTED_WITHOUT_RECEIPT")
            if prior and "result" not in prior:
                preview_command = prior
            elif mode == "preview" and prior:
                preview_command = prior
            else:
                request = {"networkId": NETWORK_ID, "branchId": BRANCH_ID, "sourceTenant": SOURCE_TENANT,
                           "mode": "preview", "rows": [{"legacyVisitId": row["recordID"], "expectedRevision": row["revision"]} for row in rows]}
                preview_command = {"envelope": envelope("WF-37", request), "attempts": 0, "forApply": mode == "apply"}
                batch["previews"].append(preview_command)
                save_state(state_path, state)
            preview = execute(adapter, state, state_path, preview_command, fresh)
            if mode == "apply" and not preview_command.get("forApply"):
                # Finish recovery of an uncertain preview-only request first;
                # do not promote a previously committed preview into apply.
                _, current = fresh()
                rows = [row for row in current["sources"] if row["recordID"] in ids]
                request = {"networkId": NETWORK_ID, "branchId": BRANCH_ID, "sourceTenant": SOURCE_TENANT,
                           "mode": "preview", "rows": [{"legacyVisitId": row["recordID"], "expectedRevision": row["revision"]} for row in rows]}
                preview_command = {"envelope": envelope("WF-37", request), "attempts": 0, "forApply": True}
                batch["previews"].append(preview_command)
                save_state(state_path, state)
                preview = execute(adapter, state, state_path, preview_command, fresh)
            counts = validate_preview(preview, rows, current)
            previews.append(counts)
            if mode == "preview":
                report("preview", offset + len(ids), len(all_ids))
                continue
            if counts["visits"] == 0:
                batch["verified"] = True
                save_state(state_path, state)
                report("materialize", offset + len(ids), len(all_ids))
                continue
            backup_check()
            batch["applyPreview"] = preview
            request = {**preview_command["envelope"]["request"], "mode": "apply", "confirm": True,
                       "previewHash": preview["previewHash"], "backupReference": state["backup"]["reference"]}
            command = add_command(state, state_path, batch, "apply", "WF-37", request)
            result = execute(adapter, state, state_path, command, fresh)
            snapshot, current = fresh()
            readback(snapshot, current, preview, result)
            batch["verified"] = True
            save_state(state_path, state)
            report("materialize", offset + len(ids), len(all_ids))
        snapshot, final = fresh()
        if mode == "preview":
            return {"mode": mode, **summary(final), "previewedRows": sum(c["requested"] for c in previews),
                    "unlinkedClients": sum(c["unlinkedClients"] for c in previews),
                    "unlinkedEmployees": sum(c["unlinkedEmployees"] for c in previews),
                    "previewKnownFinalAmountMinor": str(sum(int(c["knownFinalAmountMinor"]) for c in previews)),
                    "previewUnknownAmountCount": sum(c["unknownAmountCount"] for c in previews)}
        require(all(i in final["imported"] for i in selection["ids"]), "MATERIALIZATION_INCOMPLETE")
        client_ids = sorted({final["imported"][i]["client_id"] for i in selection["ids"] if final["imported"][i].get("client_id")}, key=int)
        if "metricClientIds" not in state:
            state["metricClientIds"] = client_ids
            save_state(state_path, state)
        require(state["metricClientIds"] == client_ids, "METRIC_CLIENT_SCOPE_CHANGED")
        if client_ids:
            backup_check()
        def metric_fresh(client_id: str) -> list[dict]:
            require(adapter.actor_id() == ctx["actorId"], "ACTOR_CHANGED")
            metric_snapshot = adapter.metric_snapshot(NETWORK_ID, client_id)
            check_metric_snapshot(metric_snapshot, client_id)
            return metric_snapshot["client_metrics"]

        for client_index, client_id in enumerate(client_ids, 1):
            command = state["metrics"].get(client_id)
            if command is None:
                command = add_command(state, state_path, state["metrics"], client_id, "WF-12",
                                      {"networkId": NETWORK_ID, "clientId": client_id})
            if command.get("verified"):
                report("metrics", client_index, len(client_ids))
                continue
            result = execute(adapter, state, state_path, command, lambda: metric_fresh(client_id))
            metrics = metric_fresh(client_id)
            require(len(metrics) == 1 and metrics[0]["recordID"] == result.get("metrics", {}).get("recordID"), "METRICS_READBACK_MISSING")
            compare_native(metrics[0], {k: v for k, v in result["metrics"].items()
                                       if k not in ("module", "createdAt", "updatedAt", "ownedBy", "_branchIds")})
            command["verified"] = True
            save_state(state_path, state)
            report("metrics", client_index, len(client_ids))
        # Metrics never replace the final full source/provenance/cohort check,
        # including on resume when every metric already has verified readback.
        _, final = fresh()
        require(all(i in final["imported"] for i in selection["ids"]), "MATERIALIZATION_INCOMPLETE")
        final_client_ids = sorted({final["imported"][i]["client_id"] for i in selection["ids"]
                                   if final["imported"][i].get("client_id")}, key=int)
        require(final_client_ids == state["metricClientIds"], "METRIC_CLIENT_SCOPE_CHANGED")
        state["selectedComplete"] = True
        state["wholeCohortComplete"] = False if EXPECTED_EXCLUDED else True
        save_state(state_path, state)
        return {"mode": mode, **summary(final), "selectedComplete": True,
                "verifiedRows": len(selection["ids"]), "refreshedClients": len(client_ids)}
    finally:
        os.close(fd)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state", type=Path, default=ROOT / ".runtime/visit-materialization-710247/journal.json")
    parser.add_argument("--exclusion-evidence", type=Path, default=ROOT / ".runtime/kras-five-changed-visits-audit.json")
    parser.add_argument("--backup-reference", help="reuse a verified private backup; its reference cannot change on resume")
    modes = parser.add_mutually_exclusive_group()
    for mode in ("inspect", "preview", "apply"):
        modes.add_argument("--" + mode, action="store_true")
    args = parser.parse_args()
    try:
        result = run(args.state, mode="apply" if args.apply else "preview" if args.preview else "inspect",
                     exclusion_path=args.exclusion_evidence,
                     backup_reference=args.backup_reference,
                     progress=lambda counts: print(json.dumps(counts, sort_keys=True), flush=True))
    except Exception as error:
        # Database/HTTP exception text can contain private source content.
        code = str(error) if re.fullmatch(r"[A-Z][A-Z0-9_]+", str(error)) else "RUNNER_FAILED_PRIVATE_DIAGNOSTIC_REQUIRED"
        print(json.dumps({"ok": False, "code": code}), file=sys.stderr)
        raise SystemExit(1) from None
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
