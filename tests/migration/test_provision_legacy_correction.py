"""Fail-closed gates for the targeted WF-34 native provisioner."""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts.migration.yclients import provision_legacy_correction as provision


class ProvisionLegacyCorrectionTests(unittest.TestCase):
    def test_apply_stops_on_changed_baseline_before_backup(self) -> None:
        old = {"target": {"namespaceID": "1"}, "module": {"fields": []}}
        current = {"target": {"namespaceID": "2"}, "module": {"fields": []}}
        with patch.object(provision, "collect", return_value=current), \
             patch.object(provision, "backup") as backup:
            with self.assertRaisesRegex(RuntimeError, "baseline changed"):
                provision.apply(old, argparse.Namespace())
            backup.assert_not_called()

    def test_setup_view_creates_only_legacy_visit_metadata(self) -> None:
        registry = provision.read_json(provision.REGISTRY)
        template = provision.read_json(provision.TEMPLATE_DEFAULT)
        blueprint = {"module_definitions": [template["legacyModule"]]}
        legacy = next(module for module in blueprint["module_definitions"]
                      if module["handle"] == "legacy_visits")
        snapshot = {"setup": {"network": {"recordID": "100"}, "view": None, "fields": []},
                    "legacyPages": {"list": "200", "record": "300"}}
        calls = []

        def create(_registry, handle, values, _json_fields, existing):
            self.assertIsNone(existing)
            calls.append((handle, values))
            return "400" if handle == "ui_views" else str(500 + len(calls))

        rows = [{"values": {"field_name": [field["name"]]}}
                for field in legacy["fields"]]
        with patch.object(provision, "ensure_metadata_record", side_effect=create), \
             patch.object(provision, "setup_field_rows", return_value=rows):
            self.assertEqual(provision.ensure_setup_view(snapshot, registry, blueprint), "400")

        self.assertEqual([handle for handle, _ in calls],
                         ["ui_views"] + ["ui_fields"] * len(legacy["fields"]))
        self.assertEqual([values["field_name"] for _, values in calls[1:]],
                         [f["name"] for f in legacy["fields"]])
        self.assertEqual(calls[0][1]["layout_json"],
                         {"nativeListPageID": "200", "nativeRecordPageID": "300"})
        self.assertEqual(calls[-1][1]["field_name"], "operator_correction_json")

    def test_setup_network_read_uses_registered_native_table(self) -> None:
        registry = {"modules": {"networks": {"moduleID": "12", "table": "epilaniya_networks"}}}
        queries = []

        def read(sql):
            queries.append(sql)
            return "[]"

        with patch.object(provision, "query", side_effect=read):
            self.assertEqual(provision.setup_data(registry),
                             {"network": None, "view": None, "fields": [], "action": None})
        self.assertEqual(len(queries), 1)
        self.assertIn("FROM epilaniya_networks WHERE rel_module=12", queries[0])

    def test_secret_is_injected_into_only_the_bridge_argument(self) -> None:
        template = provision.read_json(provision.TEMPLATE_DEFAULT)
        blueprint = {"workflowNative": template["workflowNative"]}
        payload = provision.workflow_payload(blueprint, "private-runtime-secret")
        self.assertIn("private-runtime-secret", json.dumps(payload))
        self.assertNotIn("private-runtime-secret", json.dumps(template))
        self.assertEqual(payload["handle"], "epilaniya_wf_34")

    def test_native_workflow_readback_defaults_do_not_hide_graph_or_secret_drift(self) -> None:
        template = provision.read_json(provision.TEMPLATE_DEFAULT)
        expected = provision.workflow_payload({"workflowNative": template["workflowNative"]},
                                              "private-runtime-secret")
        native = copy.deepcopy(expected)
        native["ownedBy"] = "123"
        for step in native["steps"]:
            step["meta"]["description"] = ""
            step.setdefault("arguments", None)
            step.setdefault("results", None)
            step.setdefault("ref", None)
        for path in native["paths"]:
            path["meta"] = {"name": "", "description": "", "visual": None}
            path.setdefault("expr", None)
        self.assertEqual(provision.workflow_semantics(native),
                         provision.workflow_semantics(expected))
        bridge = next(step for step in native["steps"] if step["stepID"] == "20")
        next(arg for arg in bridge["arguments"] if arg["target"] == "headerAuthBearer")["value"] = "different"
        self.assertNotEqual(provision.workflow_semantics(native),
                            provision.workflow_semantics(expected))

    def test_native_field_defaults_keep_dal_and_validators_strict(self) -> None:
        template = provision.read_json(provision.TEMPLATE_DEFAULT)
        expected = template["correctionField"]
        native = {**copy.deepcopy(expected), "fieldID": "123"}
        native["config"].update({"privacy": {"usageDisclosure": ""},
                                 "recordRevisions": {"enabled": False}})
        native["expressions"] = {}
        self.assertTrue(provision.correction_field_matches(native, expected))
        native["config"]["dal"]["encodingStrategy"]["json"]["ident"] = "other"
        self.assertFalse(provision.correction_field_matches(native, expected))

    def test_manual_trigger_native_owner_and_start_step_defaults(self) -> None:
        expected = provision.trigger_payload("100", {"title": "WF-34"},
                                             {"namespace_handle": "epilaniya"})
        native = {**copy.deepcopy(expected), "workflowStepID": None,
                  "ownedBy": "123"}
        self.assertTrue(provision.trigger_matches(native, expected))
        native["eventType"] = "onRecordCreate"
        self.assertFalse(provision.trigger_matches(native, expected))

    def test_registry_update_preserves_unrelated_resources(self) -> None:
        template = provision.read_json(provision.TEMPLATE_DEFAULT)
        blueprint = {"registryCorrectionField": template["registryCorrectionField"],
                     "registryWorkflowTemplate": template["registryWorkflowTemplate"]}
        initial = {"modules": {"legacy_visits": {"moduleID": "11", "fields": [{"name": "source_key", "fieldID": "12"}]},
                               "clients": {"moduleID": "13", "fields": []}},
                   "workflows": {"WF-01": {"workflowID": "14"}},
                   "pages": {"operations": "15"}}
        with tempfile.TemporaryDirectory() as folder:
            registry_path = Path(folder) / "registry.json"
            registry_path.write_text(json.dumps(initial) + "\n")
            original = registry_path.stat()
            snapshot = {"registry": initial,
                        "registrySHA256": hashlib.sha256(registry_path.read_bytes()).hexdigest(),
                        "target": {"moduleID": "11"},
                        "legacyPages": {"list": "16", "record": "17"}}
            with patch.object(provision, "REGISTRY", registry_path):
                provision.set_registry(snapshot, blueprint, "18", "19", "20")
            saved = json.loads(registry_path.read_text())
            self.assertEqual(registry_path.stat().st_uid, original.st_uid)
            self.assertEqual(registry_path.stat().st_gid, original.st_gid)
            self.assertEqual(registry_path.stat().st_mode & 0o777, original.st_mode & 0o777)
        self.assertEqual(saved["modules"]["clients"], initial["modules"]["clients"])
        self.assertEqual(saved["workflows"]["WF-01"], initial["workflows"]["WF-01"])
        self.assertEqual(saved["pages"]["operations"], "15")
        self.assertEqual(saved["workflows"]["WF-34"]["workflowID"], "19")
        self.assertEqual(saved["modules"]["legacy_visits"]["fields"][-1]["fieldID"], "18")


if __name__ == "__main__":
    unittest.main()
