#!/usr/bin/env python3
"""Independent aggregate readback of the pinned WF-39 YCLIENTS source ledgers."""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "scripts/config"))
import common  # noqa: E402

NETWORK = "515236727552475137"
TENANT = "624783"
OPERATIONS_SHA = "02abdd6fd0a2d501e5af3569c2bf0a7e73e56474f0b74ba1bb6cd6ba1bd8eeb0"
ACCOUNTS_SHA = "0aeb890a36d57c8bbdb3ba64dcb9e10deb1a4180088e0bf571b30b8b403c0e4d"
EVENTS = "epilaniya_source_client_account_events"
SNAPSHOTS = "epilaniya_source_client_account_snapshots"


def result(sql: str) -> dict:
    return json.loads(common.query("SELECT row_to_json(t) FROM (" + sql + ") AS t"))


def check() -> dict:
    registry = common.read_json(common.REGISTRY)
    for handle, table in (("source_client_account_events", EVENTS),
                          ("source_client_account_snapshots", SNAPSHOTS)):
        mapped = registry["modules"][handle]
        if mapped["table"] != table or not str(mapped.get("moduleID", "")).isdigit():
            raise ValueError("SOURCE_MODULE_REGISTRY_INVALID")
    ev = result(f"""
      SELECT count(*)::int AS rows,
        count(DISTINCT "values"->'source_fingerprint'->>0)::int AS fingerprints,
        count(DISTINCT "values"->'normalized_phone'->>0)::int AS phones,
        count(*) FILTER (WHERE "values"->'kind'->>0='open')::int AS openings,
        count(*) FILTER (WHERE "values"->'kind'->>0='topup')::int AS topups,
        count(*) FILTER (WHERE "values"->'kind'->>0='debit')::int AS debits,
        coalesce(sum(("values"->'amount_minor'->>0)::bigint)
          FILTER (WHERE "values"->'kind'->>0='topup'),0)::bigint AS topup_minor,
        coalesce(sum(("values"->'amount_minor'->>0)::bigint)
          FILTER (WHERE "values"->'kind'->>0='debit'),0)::bigint AS debit_minor,
        count(*) FILTER (WHERE deleted_at IS NOT NULL
          OR "values"->'network_id'->>0!='{NETWORK}'
          OR "values"->'source_system'->>0!='yclients'
          OR "values"->'source_file_sha256'->>0!='{OPERATIONS_SHA}')::int AS invalid
      FROM {EVENTS}
    """)
    sn = result(f"""
      SELECT count(*)::int AS rows,
        count(DISTINCT "values"->'source_key'->>0)::int AS keys,
        count(DISTINCT "values"->'normalized_phone'->>0)::int AS phones,
        coalesce(sum(("values"->'topups_minor'->>0)::bigint),0)::bigint AS topup_minor,
        coalesce(sum(("values"->'debits_minor'->>0)::bigint),0)::bigint AS debit_minor,
        coalesce(sum(("values"->'balance_minor'->>0)::bigint),0)::bigint AS balance_minor,
        count(*) FILTER (WHERE deleted_at IS NOT NULL
          OR "values"->'network_id'->>0!='{NETWORK}'
          OR "values"->'source_system'->>0!='yclients'
          OR "values"->'source_file_sha256'->>0!='{ACCOUNTS_SHA}'
          OR "values"->'account_type'->>0!='Депозит')::int AS invalid
      FROM {SNAPSHOTS}
    """)
    by_phone = common.query(f"""
      WITH e AS (
        SELECT "values"->'normalized_phone'->>0 AS phone,
          count(*) FILTER (WHERE "values"->'kind'->>0='open') AS openings,
          coalesce(sum(("values"->'amount_minor'->>0)::bigint)
            FILTER (WHERE "values"->'kind'->>0='topup'),0) AS topup,
          coalesce(sum(("values"->'amount_minor'->>0)::bigint)
            FILTER (WHERE "values"->'kind'->>0='debit'),0) AS debit
        FROM {EVENTS} WHERE deleted_at IS NULL GROUP BY 1
      ), s AS (
        SELECT "values"->'normalized_phone'->>0 AS phone,
          count(*) AS accounts,
          sum(("values"->'topups_minor'->>0)::bigint) AS topup,
          sum(("values"->'debits_minor'->>0)::bigint) AS debit,
          sum(("values"->'balance_minor'->>0)::bigint) AS balance
        FROM {SNAPSHOTS} WHERE deleted_at IS NULL GROUP BY 1
      )
      SELECT count(*) FROM e FULL JOIN s USING (phone)
      WHERE e.phone IS NULL OR s.phone IS NULL OR e.openings!=s.accounts
        OR e.topup!=s.topup OR e.debit!=s.debit
        OR e.topup-e.debit!=s.balance
    """)
    links = result(f"""
      WITH facts AS (
        SELECT id::text AS id, 'source_client_account_events' AS handle,
          ("values"->'source_snapshot_json'->>0)::jsonb->>'sourceKey' AS source_key
        FROM {EVENTS} WHERE deleted_at IS NULL
        UNION ALL
        SELECT id::text, 'source_client_account_snapshots',
          ("values"->'source_snapshot_json'->>0)::jsonb->>'sourceKey'
        FROM {SNAPSHOTS} WHERE deleted_at IS NULL
      ), links AS (
        SELECT "values"->'target_record_id'->>0 AS target_id,
          "values"->'entity_kind'->>0 AS handle,
          "values"->'external_id'->>0 AS source_key
        FROM epilaniya_external_ids WHERE deleted_at IS NULL
          AND "values"->'network_id'->>0='{NETWORK}'
          AND "values"->'source_system'->>0='yclients'
          AND "values"->'source_tenant'->>0='{TENANT}'
          AND "values"->'entity_kind'->>0 IN
            ('source_client_account_events','source_client_account_snapshots')
      )
      SELECT (SELECT count(*) FROM links)::int AS rows,
        (SELECT count(*) FROM facts f LEFT JOIN links l
          ON l.target_id=f.id AND l.handle=f.handle AND l.source_key=f.source_key
          WHERE l.target_id IS NULL)::int AS missing
    """)
    client_links = result(f"""
      SELECT
        (SELECT count(*) FROM {EVENTS}
          WHERE "values"->'client_id'->>0 IS NOT NULL)::int AS events_linked,
        (SELECT count(*) FROM {SNAPSHOTS}
          WHERE "values"->'client_id'->>0 IS NOT NULL)::int AS snapshots_linked,
        (SELECT count(DISTINCT "values"->'normalized_phone'->>0) FROM {SNAPSHOTS}
          WHERE "values"->'link_status'->>0='multi_account')::int AS multi_account_phones,
        (SELECT count(*) FROM {EVENTS}
          WHERE ("values"->'link_status'->>0='missing')
            != ("values"->'client_id'->>0 IS NULL)
            OR "values"->'link_status'->>0 NOT IN
              ('matched','missing','multi_account'))::int
        + (SELECT count(*) FROM {SNAPSHOTS}
          WHERE ("values"->'link_status'->>0='missing')
            != ("values"->'client_id'->>0 IS NULL)
            OR "values"->'link_status'->>0 NOT IN
              ('matched','missing','multi_account'))::int AS invalid
    """)
    expected_events = {"rows": 17524, "fingerprints": 17524, "phones": 2417,
                       "openings": 2424, "topups": 7732, "debits": 7368,
                       "topup_minor": 2790960484, "debit_minor": 2712077401,
                       "invalid": 0}
    expected_snapshots = {"rows": 2424, "keys": 2424, "phones": 2417,
                          "topup_minor": 2790960484, "debit_minor": 2712077401,
                          "balance_minor": 78883083, "invalid": 0}
    if (ev != expected_events or sn != expected_snapshots or by_phone != "0"
            or links != {"rows": 19948, "missing": 0}
            or client_links != {"events_linked": 16126, "snapshots_linked": 2227,
                                "multi_account_phones": 7, "invalid": 0}):
        raise ValueError("SOURCE_LEDGER_READBACK_MISMATCH")
    return {"ok": True, "events": ev, "snapshots": sn,
            "perPhoneMismatches": 0, "externalLinks": links["rows"],
            "clientLinks": client_links}


if __name__ == "__main__":
    try:
        print(json.dumps(check(), ensure_ascii=False, sort_keys=True))
    except Exception:
        print('{"ok":false,"error":"SOURCE_LEDGER_READBACK_MISMATCH"}', file=sys.stderr)
        raise SystemExit(1)
