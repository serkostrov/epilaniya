"""WF-36 materialization and unknown-outcome replay tests (no CRM writes)."""
from __future__ import annotations

from copy import deepcopy
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.migration.yclients import run_yclients_retail_metadata as runner


def encoded(**values):
    return {key: value if isinstance(value, list) else [value]
            for key, value in values.items()}


def private_source_paths() -> dict[str, Path]:
    index = json.loads((ROOT / ".runtime/migration-files/index.json").read_text())
    source_710247 = None
    def find(value):
        nonlocal source_710247
        if isinstance(value, dict):
            if value.get("sha256") == runner.products.SOURCE_SHA256:
                source_710247 = Path(value["source"])
            for item in value.values():
                find(item)
        elif isinstance(value, list):
            for item in value:
                find(item)
    find(index)
    if source_710247 is None:
        raise ValueError("TEST_710247_SOURCE_MISSING")
    rest = ROOT / ".runtime/yclients-products-multibranch-20260926"
    return {tenant: (source_710247 if tenant == "710247"
                     else rest / tenant / "source.xls")
            for tenant in runner.TENANTS}


def synthetic_snapshot(source: dict) -> dict:
    branches = []
    products = []
    mappings = []
    next_id = 1000000000000000000
    for tenant in runner.TENANTS:
        branch_id = str(8000000000000000000 + list(runner.TENANTS).index(tenant))
        branches.append({"id": branch_id,
                         "values": encoded(network_id=runner.NETWORK_ID,
                                           code=f"YC-{tenant}", active=True)})
        mappings.append({"id": str(next_id), "values": encoded(
            network_id=runner.NETWORK_ID, source_system="yclients",
            source_tenant="branch-import", entity_kind="branches",
            external_id=tenant, target_module="branches",
            target_record_id=branch_id)})
        next_id += 1
        for row in source[tenant]["rows"]:
            product_id = row["sourceProductId"]
            target_id = str(next_id)
            next_id += 1
            baseline = source[tenant]["baselines"][product_id]
            products.append({"id": target_id, "revision": 1,
                             "values": encoded(network_id=runner.NETWORK_ID,
                                               code=baseline["code"],
                                               name=baseline["name"],
                                               price_minor=baseline["priceMinor"],
                                               branch_ids=[branch_id],active=False)})
            mappings.append({"id": str(next_id), "values": encoded(
                network_id=runner.NETWORK_ID, source_system="yclients",
                source_tenant=tenant, entity_kind="retail_items",
                external_id=product_id, target_module="retail_items",
                target_record_id=target_id)})
            next_id += 1
    return {"networks": [{"id": runner.NETWORK_ID,
                          "values": encoded(code=runner.NETWORK_CODE,active=True)}],
            "branches": branches, "retail_items": products,
            "external_ids": mappings}


class ReceiptAdapter:
    def __init__(self, wanted):
        self.wanted = wanted
        self.saved = None
        self.posts = 0

    def receipt(self, network_id, key):
        return self.saved

    def command(self, code, key, body):
        self.posts += 1
        self.saved = {"operationKey": key, "actorId": "7", "command": code,
                      "requestHash": self.wanted["requestHash"], "status": 200,
                      "response": {"ok": True,
                                   "result": {"previewHash": "a" * 64,
                                              "verified": 1, "planned": 1,
                                              "skipped": 0, "applied": 0}}}
        raise TimeoutError("transport uncertain after committed receipt")


class RetailMetadataRunnerTest(unittest.TestCase):
    def test_domain_backup_gate_rejects_unreadable_owner_before_command(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("database.dump", "runtime-private.tar.gz"):
                (root / name).write_bytes(b"fixture")
            with mock.patch.object(runner.pwd, "getpwnam",
                                   return_value=type("User", (), {"pw_uid": os.getuid()})()):
                runner.domain_backup_gate(str(root))
            with mock.patch.object(runner.pwd, "getpwnam",
                                   return_value=type("User", (), {"pw_uid": os.getuid() + 1})()):
                with self.assertRaisesRegex(ValueError,
                                            "WF36_BACKUP_NOT_READABLE_BY_DOMAIN"):
                    runner.domain_backup_gate(str(root))

    def test_unknown_command_outcome_reuses_exact_envelope_and_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "ledger.json"
            request = {"networkId": runner.NETWORK_ID,
                       "metadataUpdates": [{"sourceProductId": "123"}]}
            wanted = runner.envelope("yclients:retail-meta:test:preview", request)
            state = {"networkId": runner.NETWORK_ID, "actorId": "7",
                     "packets": {"packet.json": {}}}
            entry = runner.journal(state, path, "packet.json", "preview", wanted)
            adapter = ReceiptAdapter(wanted)
            with self.assertRaisesRegex(RuntimeError,
                                        "WF36_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE"):
                runner.execute(adapter, state, path, entry)
            saved = json.loads(path.read_text())
            self.assertEqual(saved["packets"]["packet.json"]["preview"]["envelope"],
                             wanted)
            self.assertEqual(saved["packets"]["packet.json"]["preview"]["attempts"], 1)
            result = runner.execute(adapter, saved, path,
                                    saved["packets"]["packet.json"]["preview"])
            self.assertEqual(result["verified"], 1)
            self.assertEqual(adapter.posts, 1)
            with self.assertRaisesRegex(ValueError, "WF36_SAVED_ENVELOPE_DRIFT"):
                runner.journal(saved, path, "packet.json", "preview",
                               runner.envelope(wanted["operationKey"],
                                               {**request, "networkId": "999"}))
            with self.assertRaisesRegex(ValueError, "WF36_RECEIPT_IDENTITY_CONFLICT"):
                runner.receipt_result({**adapter.saved, "actorId": "8"}, wanted, "7")

    @unittest.skipUnless(os.getenv("EPILANIYA_PRIVATE_XLS_TESTS") == "1",
                         "private pinned XLS inputs not requested")
    def test_four_pinned_xls_build_exact_private_packets_and_readback(self):
        sources = private_source_paths()
        review = ROOT / ".runtime/yclients-product-metadata-20260926/manifest.json"
        source = runner.source_bundle(review, sources)
        snapshot = synthetic_snapshot(source)
        class Adapter:
            def snapshot(self, network_id):
                self_id = runner.NETWORK_ID
                if network_id != self_id:
                    raise ValueError("TEST_NETWORK_INVALID")
                return snapshot
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "plan"
            result = runner.build_plan(review, sources, output, Adapter())
            self.assertEqual((result["planned"], result["packets"]), (1396, 16))
            plan, plan_hash, packets = runner.load_plan(output, source)
            self.assertEqual(plan_hash, result["planSha256"])
            self.assertEqual(sum(len(packet["rows"]) for packet in packets), 1396)
            packet = packets[0]
            runner.check_packet(snapshot, source, packet, applied=False)
            copied = deepcopy(snapshot)
            by_id = {row["id"]: row for row in copied["retail_items"]}
            for row in packet["rows"]:
                item = by_id[row["retailItemId"]]
                item["revision"] += 1
                item["values"].update(encoded(**source[packet["tenant"]]["baselines"]
                    [row["sourceProductId"]]["metadata"]))
            runner.check_packet(copied, source, packet, applied=True)
            by_id[packet["rows"][0]["retailItemId"]]["values"]["price_minor"] = ["1"]
            with self.assertRaisesRegex(ValueError, "WF36_PRODUCT_TARGET_DRIFT"):
                runner.check_packet(copied, source, packet, applied=True)
            serialized = b"".join(packet["body"] for packet in packets)
            self.assertNotIn(b"cost", serialized)
            self.assertNotIn(b"stock", serialized)
            with self.assertRaisesRegex(ValueError, "WF36_PLAN_PACKET_CHANGED"):
                (output / packet["name"]).write_bytes(packet["body"] + b" ")
                runner.load_plan(output, source)

    @unittest.skipUnless(os.getenv("EPILANIYA_PRIVATE_XLS_TESTS") == "1",
                         "private pinned XLS inputs not requested")
    def test_pilot_one_packet_then_restart_same_ledger_to_full_readback(self):
        sources = private_source_paths()
        review = ROOT / ".runtime/yclients-product-metadata-20260926/manifest.json"
        source = runner.source_bundle(review, sources)
        snapshot = synthetic_snapshot(source)

        class Adapter:
            def __init__(self):
                self.receipts = {}
                self.posts = 0
                self.uploads = 0

            def snapshot(self, network_id):
                if network_id != runner.NETWORK_ID:
                    raise ValueError("TEST_NETWORK_INVALID")
                return snapshot

            def actor_id(self):
                return "7"

            def upload(self, payload, name):
                self.uploads += 1
                return str(9000 + self.uploads), runner.sha(payload)

            def receipt(self, network_id, key):
                return self.receipts.get(key)

            def command(self, code, key, body):
                self.posts += 1
                rows = body["metadataUpdates"]
                result = {"previewHash": "a" * 64, "verified": len(rows),
                          "planned": len(rows), "skipped": 0,
                          "applied": len(rows) if body["mode"] == "apply" else 0}
                if body["mode"] == "apply":
                    by_id = {row["id"]: row for row in snapshot["retail_items"]}
                    for row in rows:
                        item = by_id[row["retailItemId"]]
                        item["revision"] += 1
                        item["values"].update(encoded(**source[body["sourceTenant"]]
                            ["baselines"][row["sourceProductId"]]["metadata"]))
                    result["runId"] = str(10000 + self.posts)
                self.receipts[key] = {"operationKey": key, "actorId": "7",
                    "command": code,
                    "requestHash": runner.envelope(key, body)["requestHash"],
                    "status": 200, "response": {"ok": True, "result": result}}

        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "plan"
            adapter = Adapter()
            runner.build_plan(review, sources, output, adapter)
            ledger = Path(directory) / "ledger.json"
            with (mock.patch.object(runner, "native_gate"),
                  mock.patch.object(runner.product_runner, "verify_backup",
                                    return_value=("/test/backup", {"database.dump": "1"})),
                  mock.patch.object(runner, "domain_backup_gate")):
                pilot = runner.apply_plan(output, sources, review,
                                          "/test/backup", ledger, adapter, 1)
                self.assertEqual((pilot["mode"], pilot["verifiedRows"],
                                  pilot["verifiedPackets"]), ("pilot", 100, 1))
                self.assertEqual(adapter.posts, 2)
                final = runner.apply_plan(output, sources, review,
                                          "/test/backup", ledger, adapter)
            self.assertEqual((final["verifiedRows"], final["packets"]),
                             (1396, 16))
            self.assertEqual(adapter.posts, 32)


if __name__ == "__main__":
    unittest.main()
