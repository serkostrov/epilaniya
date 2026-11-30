#!/usr/bin/env python3
"""Read-only, private source-key/revision snapshot for YCLIENTS visit reconciliation.

Run on the CRM host or stream to ``python3 -`` over SSH. Output deliberately
omits names, phones, emails, free-text corrections and provider credentials.
It is non-atomic reconnaissance, not authorization to write.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import re
import sys


def field(row: dict, name: str):
    return next(iter(row["values"].get(name, [])), None)


def correction_client_id(row: dict) -> str | None:
    raw = field(row, "operator_correction_json")
    if raw is None:
        return None
    correction = json.loads(raw) if isinstance(raw, str) else raw
    if not isinstance(correction, dict):
        raise ValueError("CORRECTION_FORMAT_INVALID")
    value = correction.get("clientId")
    if value is not None and not re.fullmatch(r"[0-9]+", str(value)):
        raise ValueError("CORRECTION_CLIENT_INVALID")
    return str(value) if value is not None else None


def snapshot(network_id: str, records: list[dict]) -> dict:
    if not re.fullmatch(r"[0-9]+", network_id):
        raise ValueError("NETWORK_ID_INVALID")
    if any(field(row, "network_id") != network_id for row in records):
        raise ValueError("SNAPSHOT_NETWORK_MISMATCH")
    visits = [{"id": row["id"], "revision": row["revision"],
               "branchId": field(row, "branch_id"),
               "sourceKey": field(row, "source_key"),
               "clientSourceKey": field(row, "client_source_key"),
               "reviewState": field(row, "review_state"),
               "correctedClientId": correction_client_id(row)}
              for row in records]
    if len({row["sourceKey"] for row in visits}) != len(visits) or any(
            not re.fullmatch(r"[a-f0-9]{64}", row["sourceKey"] or "") or
            not re.fullmatch(r"[0-9]+", str(row["id"])) or
            not isinstance(row["revision"], int) or row["revision"] < 1
            for row in visits):
        raise ValueError("VISIT_IDENTITY_INVALID")
    return {"format": "epilaniya.yclients-visit-link-snapshot.v1",
            "networkId": network_id,
            "capturedAt": datetime.now(timezone.utc).isoformat(),
            "atomic": False, "count": len(visits), "visits": visits}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--network-id", required=True)
    args = parser.parse_args()
    sys.path.insert(0, "/srv/epilaniya")
    from scripts.migration.yclients.live_catalog import in_network

    print(json.dumps(snapshot(args.network_id, in_network("legacy_visits", args.network_id)),
                     ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
