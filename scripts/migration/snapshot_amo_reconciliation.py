#!/usr/bin/env python3
"""Read-only, non-atomic CRM snapshot for offline amoCRM reconciliation.

Run on the CRM host or stream this script to `python3 -` over SSH. It reads
native/domain records and emits one JSON document to stdout; it does not write
to the CRM. The output contains normalized client contacts and must be saved
only to a private 0600 file. Because each module is queried separately, the
snapshot is reconnaissance, never an apply-time consistency or authorization
check. WF-27 preview and command validation must recheck current state.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import re
import sys


FORMAT = "epilaniya.amocrm-reconciliation-snapshot.v1"
HANDLES = ("clients", "client_contacts", "external_ids", "leads", "touchpoints",
           "lifecycle_states", "lifecycle_transitions", "channels", "branches")


def field(row: dict, name: str):
    return next(iter(row["values"].get(name, [])), None)


def build_snapshot(network_id: str, records: dict[str, list[dict]], captured_at: str) -> dict:
    if not re.fullmatch(r"[0-9]+", network_id) or any(handle not in records for handle in HANDLES):
        raise ValueError("SNAPSHOT_INPUT_INVALID")
    for handle, rows in records.items():
        if any(field(row, "network_id") != network_id for row in rows):
            raise ValueError("SNAPSHOT_NETWORK_MISMATCH")
    clients = [{"id": row["id"], "active": field(row, "active"),
                "mergedIntoId": field(row, "merged_into_id"),
                "fullName": field(row, "full_name")}
               for row in records["clients"]]
    contacts = [{"id": row["id"], "clientId": field(row, "client_id"),
                 "kind": field(row, "kind"), "normalizedValue": field(row, "normalized_value"),
                 "active": field(row, "active")}
                for row in records["client_contacts"]]
    external_all = [{"id": row["id"], "sourceSystem": field(row, "source_system"),
                 "sourceTenant": field(row, "source_tenant"), "entityKind": field(row, "entity_kind"),
                 "externalId": field(row, "external_id"), "targetModule": field(row, "target_module"),
                 "targetRecordId": field(row, "target_record_id")}
                for row in records["external_ids"]]
    external = [row for row in external_all if row["entityKind"] == "clients"]
    lead_external = [row for row in external_all if row["entityKind"] == "leads"]
    leads = [{"id": row["id"], "clientId": field(row, "client_id"),
              "branchId": field(row, "branch_id"), "stageId": field(row, "stage_id"),
              "sourceId": field(row, "source_id"),
              "sourceSystem": field(row, "source_system"),
              "sourceTenant": field(row, "source_tenant"),
              "sourceRecordId": field(row, "source_record_id")}
             for row in records["leads"]]
    touchpoints = [{"id": row["id"], "sourceSystem": field(row, "source_system"),
                    "externalEventId": field(row, "external_event_id"),
                    "leadId": field(row, "lead_id"), "clientId": field(row, "client_id")}
                   for row in records["touchpoints"]
                   if field(row, "source_system") == "amocrm"]
    states = [{"id": row["id"], "entityKind": field(row, "entity_kind"),
               "code": field(row, "code"), "name": field(row, "name"),
               "initial": field(row, "is_initial"), "terminal": field(row, "is_terminal"),
               "active": field(row, "active")}
              for row in records["lifecycle_states"]]
    transitions = [{"id": row["id"], "fromStateId": field(row, "from_state_id"),
                    "toStateId": field(row, "to_state_id"), "actionCode": field(row, "action_code"),
                    "active": field(row, "active")}
                   for row in records["lifecycle_transitions"]
                   if field(row, "entity_kind") == "lead"]
    channels = [{"id": row["id"], "code": field(row, "code"),
                 "name": field(row, "name"), "active": field(row, "active")}
                for row in records["channels"]]
    branches = [{"id": row["id"], "code": field(row, "code"),
                 "active": field(row, "active")}
                for row in records["branches"]]
    return {"format": FORMAT, "networkId": network_id, "capturedAt": captured_at,
            "atomic": False, "containsPrivateContacts": True,
            "counts": {handle: len(records[handle]) for handle in HANDLES},
            "clients": clients, "clientContacts": contacts,
            "clientExternalIds": external, "leadExternalIds": lead_external,
            "leads": leads, "amoTouchpoints": touchpoints,
            "lifecycleStates": states, "leadTransitions": transitions,
            "channels": channels, "branches": branches}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--network-id", required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9]+", args.network_id):
        raise ValueError("NETWORK_ID_INVALID")
    # On the CRM host this project is installed at /srv/epilaniya. The import
    # also works when run as a normal file within that checkout.
    sys.path.insert(0, "/srv/epilaniya")
    from scripts.migration.yclients.live_catalog import in_network
    from scripts.config.common import query
    records = {handle: in_network(handle, args.network_id) for handle in HANDLES}
    receipt_rows = json.loads(query("SELECT coalesce(json_agg(json_build_object("
        "'operationKey',operation_key,'actorId',actor_id,'command',command,"
        "'requestHash',request_hash,'status',status,'ok',response->>'ok',"
        "'clientId',response#>>'{result,client,recordID}')), '[]'::json) "
        "FROM epilaniya_command_receipts WHERE network_id=" + args.network_id +
        " AND operation_key LIKE 'amocrm:client:epilaniya:amocrm:main:%'"))
    snapshot = build_snapshot(args.network_id, records,
                              datetime.now(timezone.utc).isoformat())
    snapshot["clientCommandReceipts"] = receipt_rows
    print(json.dumps(snapshot,
                     ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    main()
