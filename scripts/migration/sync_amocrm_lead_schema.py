#!/usr/bin/env python3
"""Targeted, restart-safe Corteza/registry sync for amoCRM lead provenance.

Run on the CRM host after a verified database backup. This intentionally does
not reapply the full blueprint, workflows, pages, or live access matrix.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "config"))
from common import BLUEPRINT, REGISTRY, api, grant, query, read_json, rule  # noqa: E402
from generate import native_field  # noqa: E402

SOURCE_FIELDS = (
    "source_system", "source_tenant", "source_record_id", "source_pipeline",
    "source_stage", "source_channel_raw", "source_company_yclients_id",
    "source_created_at_local", "source_updated_at_local", "source_file_sha256",
    "source_csv_record_ordinal", "source_row_sha256",
)
SOURCE_KEY = ["network_id", "source_system", "source_tenant", "source_record_id"]
INDEX_NAME = "epi_uq_leads_amocrm_source_0"


def lead(blueprint: dict) -> dict:
    rows = [row for row in blueprint["module_definitions"] if row["handle"] == "leads"]
    if len(rows) != 1:
        raise RuntimeError("LEAD_MODULE_NOT_UNIQUE")
    return rows[0]


def names(fields: list[dict]) -> list[str]:
    return [field["name"] for field in fields]


def private_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())


def atomic_json(path: Path, value: object) -> None:
    original = path.stat()
    mode = original.st_mode & 0o777
    fd, temporary = tempfile.mkstemp(prefix=path.name + ".", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.chown(temporary, original.st_uid, original.st_gid)
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def index_sql(module_id: str, namespace_id: str) -> str:
    if not (module_id.isdigit() and namespace_id.isdigit()):
        raise RuntimeError("NATIVE_ID_INVALID")
    value = lambda field: f'(("values"->\'{field}\')->>0)'
    columns = ", ".join(value(field) for field in SOURCE_KEY)
    return (
        f"CREATE UNIQUE INDEX IF NOT EXISTS {INDEX_NAME} ON public.compose_record "
        f"({columns}) WHERE deleted_at IS NULL AND rel_module={module_id} "
        f"AND rel_namespace={namespace_id} AND {value('source_system')}='amocrm' "
        f"AND {value('source_tenant')} IS NOT NULL "
        f"AND {value('source_record_id')} IS NOT NULL"
    )


def check_index(module_id: str, namespace_id: str) -> bool:
    rows = json.loads(query(
        "SELECT coalesce(json_agg(indexdef), '[]'::json) FROM pg_indexes "
        f"WHERE schemaname='public' AND indexname='{INDEX_NAME}'"
    ))
    if not rows:
        return False
    if len(rows) != 1 or not all(
        term in rows[0] for term in (
            "CREATE UNIQUE INDEX", "ON public.compose_record", module_id,
            namespace_id, "source_system", "source_tenant", "source_record_id",
            "deleted_at IS NULL",
        )
    ):
        raise RuntimeError("LEAD_SOURCE_INDEX_CONFLICT")
    return True


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate-blueprint", required=True, type=Path)
    parser.add_argument("--candidate-sha256", required=True)
    parser.add_argument("--release-dir", required=True, type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()

    raw = args.candidate_blueprint.read_bytes()
    if hashlib.sha256(raw).hexdigest() != args.candidate_sha256:
        raise RuntimeError("CANDIDATE_BLUEPRINT_HASH_MISMATCH")
    candidate = json.loads(raw)
    current = read_json(BLUEPRINT)
    registry = read_json(REGISTRY)
    target, old = lead(candidate), lead(current)
    registry_lead = registry["modules"]["leads"]
    expected = names(target["fields"])
    if names(target["fields"][-len(SOURCE_FIELDS):]) != list(SOURCE_FIELDS) or \
            target["unique_keys"] != [SOURCE_KEY]:
        raise RuntimeError("CANDIDATE_LEAD_SCHEMA_INVALID")
    base = expected[:-len(SOURCE_FIELDS)]
    if names(old["fields"]) not in (base, expected) or \
            names(registry_lead["fields"]) not in (base, expected) or \
            old["fields"] != target["fields"][:len(old["fields"])]:
        raise RuntimeError("LIVE_LEAD_SCHEMA_DRIFT")
    if names(registry_lead["fields"]) == base and \
            registry_lead["fields"] != target["fields"][:len(base)]:
        # fieldID is a runtime attribute absent from the design blueprint.
        for prior, source in zip(registry_lead["fields"], target["fields"][:len(base)]):
            if {k: v for k, v in prior.items() if k != "fieldID"} != source:
                raise RuntimeError("LIVE_LEAD_REGISTRY_DRIFT")
    module_id = str(registry_lead["moduleID"])
    namespace_id = str(registry["namespaceID"])
    path = f"/compose/namespace/{namespace_id}/module/{module_id}"
    native = api(path)
    if names(native["fields"]) not in (base, expected):
        raise RuntimeError("LIVE_NATIVE_LEAD_FIELDS_DRIFT")
    index_ready = check_index(module_id, namespace_id)
    summary = {
        "mode": "apply" if args.apply else "dry_run",
        "blueprintFields": len(old["fields"]),
        "registryFields": len(registry_lead["fields"]),
        "nativeFields": len(native["fields"]),
        "expectedFields": len(target["fields"]),
        "sourceUniqueIndex": index_ready,
    }
    if not args.apply:
        print(json.dumps(summary, sort_keys=True))
        return

    release = args.release_dir.resolve()
    if not release.is_dir() or release.stat().st_mode & 0o077:
        raise RuntimeError("PRIVATE_RELEASE_DIR_REQUIRED")
    if not (release / "verified-database-backup.txt").is_file():
        raise RuntimeError("VERIFIED_BACKUP_REFERENCE_REQUIRED")
    for path_to_save, name in ((BLUEPRINT, "previous-blueprint.json"),
                               (REGISTRY, "previous-registry.json")):
        saved = release / name
        if not saved.exists():
            private_json(saved, read_json(path_to_save))
    if not (release / "previous-native-leads.json").exists():
        private_json(release / "previous-native-leads.json", native)

    if names(native["fields"]) == base:
        ids = {field["name"]: field["fieldID"] for field in native["fields"]}
        payload = {"handle": native["handle"], "name": native["name"],
                   "meta": native.get("meta", {}), "config": native.get("config", {}),
                   "fields": []}
        if native.get("updatedAt"):
            payload["updatedAt"] = native["updatedAt"]
        prepared = copy.deepcopy(registry)
        prepared["modules"]["leads"]["fields"] = copy.deepcopy(target["fields"])
        for field in target["fields"]:
            result = native_field(field, prepared)
            if field["name"] in ids:
                result["fieldID"] = ids[field["name"]]
            payload["fields"].append(result)
        # Corteza's compose module update route is POST /module/{id}; PUT is 405.
        native = api(path, "POST", payload)
        if native.get("issues") or names(native["fields"]) != expected:
            raise RuntimeError("NATIVE_LEAD_SCHEMA_UPDATE_FAILED")

    field_ids = {field["name"]: field["fieldID"] for field in native["fields"]}
    merged_registry = copy.deepcopy(registry)
    merged_registry["modules"]["leads"]["fields"] = copy.deepcopy(target["fields"])
    for field in merged_registry["modules"]["leads"]["fields"]:
        field["fieldID"] = field_ids[field["name"]]
    merged_registry["modules"]["leads"]["uniqueKeys"] = [SOURCE_KEY]
    merged_registry["modules"]["leads"]["checks"] = target["checks"]
    merged_blueprint = copy.deepcopy(current)
    merged = lead(merged_blueprint)
    merged["fields"] = copy.deepcopy(target["fields"])
    merged["unique_keys"] = [SOURCE_KEY]
    merged["checks"] = copy.deepcopy(target["checks"])
    merged_blueprint["stats"]["fields"] += len(expected) - len(old["fields"])
    atomic_json(REGISTRY, merged_registry)
    atomic_json(BLUEPRINT, merged_blueprint)

    if not index_ready:
        query(index_sql(module_id, namespace_id) + ";")
    if not check_index(module_id, namespace_id):
        raise RuntimeError("LEAD_SOURCE_INDEX_MISSING")
    for role_id in registry["roles"].values():
        grants = [rule(role_id,
                       f"corteza::compose:module-field/{namespace_id}/{module_id}/{field_ids[name]}",
                       "record.value.update", "deny") for name in SOURCE_FIELDS]
        grant(role_id, grants)
    print(json.dumps({**summary, "nativeFields": len(native["fields"]),
                      "registryFields": len(merged_registry["modules"]["leads"]["fields"]),
                      "blueprintFields": len(merged["fields"]), "sourceUniqueIndex": True},
                     sort_keys=True))


if __name__ == "__main__":
    main()
