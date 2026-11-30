#!/usr/bin/env python3
"""Read-only, non-atomic source-ID readback for the amoCRM migration ledger.

Stream this file to python3 on the CRM host. It prints private JSON to stdout
and never writes to CRM. Save the output to a 0600 local file.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import re
import sys


FORMAT = "epilaniya.amocrm-import-ledger-snapshot.v1"
TENANT = "epilaniya:amocrm:main"
LEAD_FIELDS = (
    "network_id", "client_id", "branch_id", "stage_id", "source_id", "origin",
    "source_system", "source_tenant", "source_record_id", "source_pipeline",
    "source_stage", "source_channel_raw", "source_company_yclients_id",
    "source_created_at_local", "source_updated_at_local",
    "source_file_sha256", "source_csv_record_ordinal", "source_row_sha256",
)


def field(row: dict, name: str):
    return next(iter(row["values"].get(name, [])), None)


def build_snapshot(network_id: str, records: dict[str, list[dict]],
                   captured_at: str) -> dict:
    if not re.fullmatch(r"[0-9]+", network_id) or set(records) != {"leads", "external_ids"}:
        raise ValueError("LEDGER_SNAPSHOT_INPUT_INVALID")
    if any(field(row, "network_id") != network_id for rows in records.values() for row in rows):
        raise ValueError("LEDGER_SNAPSHOT_NETWORK_MISMATCH")
    leads = [{"id": row["id"], "fields": {key: field(row, key) for key in LEAD_FIELDS}}
             for row in records["leads"]
             if field(row, "source_system") == "amocrm" and field(row, "source_tenant") == TENANT]
    links = [{"id": row["id"], **{key: field(row, key) for key in
              ("source_system", "source_tenant", "entity_kind", "external_id",
               "target_module", "target_record_id")}}
             for row in records["external_ids"]
             if field(row, "source_system") == "amocrm" and field(row, "source_tenant") == TENANT
             and field(row, "entity_kind") in {"clients", "leads"}]
    return {"format": FORMAT, "networkId": network_id, "sourceTenant": TENANT,
            "capturedAt": captured_at, "atomic": False,
            "leads": leads, "externalIds": links}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--network-id", required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9]+", args.network_id):
        raise ValueError("NETWORK_ID_INVALID")
    sys.path.insert(0, "/srv/epilaniya")
    from scripts.migration.yclients.live_catalog import in_network
    records = {handle: in_network(handle, args.network_id)
               for handle in ("leads", "external_ids")}
    print(json.dumps(build_snapshot(args.network_id, records,
                                    datetime.now(timezone.utc).isoformat()),
                     ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
