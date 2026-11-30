"""Address-only WF-36 native workflow/field ACL publication gates."""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from scripts.migration.yclients import provision_yclients_retail_metadata_wf36 as provision


class ProvisionRetailMetadataWf36Test(unittest.TestCase):
    def test_portable_template_matches_blueprint_and_contains_no_live_secret(self):
        raw = provision.TEMPLATE_DEFAULT.read_text()
        template = json.loads(raw)
        blueprint = json.loads(provision.BLUEPRINT.read_text())
        native = json.loads(provision.NATIVE_API.read_text())
        workflow = next(row for row in blueprint["workflows"] if row["code"] == "WF-36")
        retail = next(row for row in blueprint["module_definitions"]
                      if row["handle"] == "retail_items")
        fields = retail["fields"][len(provision.BASE_FIELDS):]
        self.assertEqual(template["workflowDefinition"], workflow)
        self.assertEqual(template["workflowNative"], native["workflows"]["WF-36"])
        self.assertEqual(template["metadataFields"], fields)
        self.assertEqual([field["name"] for field in fields], list(provision.METADATA_FIELDS))
        self.assertEqual(raw.count("__RUNTIME_DOMAIN_WORKFLOW_SECRET__"), 1)
        self.assertNotIn("PRIVATE_COST", raw)
        payload = provision.workflow_payload(template, "runtime-only-secret")
        self.assertIn("runtime-only-secret", json.dumps(payload))
        self.assertNotIn("runtime-only-secret", raw)
        changed = copy.deepcopy(template)
        changed["workflowNative"]["steps"][1]["arguments"][0]["value"] = "https://outside.example"
        with self.assertRaisesRegex(RuntimeError, "security drift"):
            provision.workflow_payload(changed, "runtime-only-secret")

    def test_changed_baseline_and_backup_window_abort_before_native_write(self):
        with patch.object(provision, "collect", return_value={"revision": 2}), \
             patch.object(provision.existing, "backup") as backup:
            with self.assertRaisesRegex(RuntimeError, "baseline changed"):
                provision.apply({"revision": 1}, argparse.Namespace())
            backup.assert_not_called()
        with patch.object(provision, "collect", side_effect=[{"revision": 1},
                                                               {"revision": 2}]), \
             patch.object(provision.existing, "backup", return_value={}) as backup, \
             patch.object(provision, "load_target") as load_target:
            with self.assertRaisesRegex(RuntimeError, "changed during backup"):
                provision.apply({"revision": 1}, argparse.Namespace())
            backup.assert_called_once()
            load_target.assert_not_called()

    def test_registry_update_preserves_retail_fields_other_workflows_and_mode(self):
        template = json.loads(provision.TEMPLATE_DEFAULT.read_text())
        registry = {"modules": {"retail_items": {"moduleID": "2", "fields":
                    [{"name": "source_category_id", "fieldID": "7"}]},
                    "clients": {"moduleID": "3", "fields": []}},
                    "workflows": {"WF-27": {"workflowID": "4"}},
                    "pages": {"operations": "5"}}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "registry.json"
            path.write_text(json.dumps(registry) + "\n")
            path.chmod(0o640)
            snapshot = {"registry": registry,
                        "registrySHA256": hashlib.sha256(path.read_bytes()).hexdigest()}
            with patch.object(provision, "REGISTRY", path), \
                 patch.object(provision.subprocess, "run") as run:
                provision.set_registry(snapshot, template, "101", "102", "epilaniya")
            saved = json.loads(path.read_text())
            self.assertEqual(path.stat().st_mode & 0o777, 0o640)
        self.assertEqual(saved["modules"], registry["modules"])
        self.assertEqual(saved["workflows"]["WF-27"], registry["workflows"]["WF-27"])
        self.assertEqual(saved["pages"], registry["pages"])
        self.assertEqual(saved["workflows"]["WF-36"]["workflowID"], "101")
        self.assertEqual(saved["workflows"]["WF-36"]["triggerID"], "102")
        self.assertEqual(run.call_args.args[0][:4], ["runuser", "-u", "epilaniya", "--"])

    def test_target_requires_all_native_field_ids_before_workflow_plan(self):
        args = argparse.Namespace(expect_database="epilaniya",
                                  expect_namespace_id="1", template=provision.TEMPLATE_DEFAULT,
                                  reader_user="epilaniya")
        fake_registry = json.loads(provision.REGISTRY.read_text())
        fake_registry["namespaceID"] = "1"
        fake_registry["modules"]["retail_items"]["fields"] = copy.deepcopy(
            json.loads(provision.BLUEPRINT.read_text())["module_definitions"][
                next(index for index, module in enumerate(json.loads(provision.BLUEPRINT.read_text())
                    ["module_definitions"]) if module["handle"] == "retail_items")]["fields"])
        for index, field in enumerate(fake_registry["modules"]["retail_items"]["fields"], 1):
            field["fieldID"] = str(index)
        fake_registry["modules"]["retail_items"]["fields"][-1].pop("fieldID")
        def read(path):
            return fake_registry if Path(path) == provision.REGISTRY else json.loads(Path(path).read_text())
        with patch.object(provision, "config", return_value={
            "project_root": str(provision.ROOT), "corteza_port": 18082,
            "database": "epilaniya", "domain_workflow_secret": "test-secret"}), \
             patch.object(provision.existing, "query", return_value="epilaniya"), \
             patch.object(provision, "read_json", side_effect=read), \
             patch.object(provision, "api", return_value={"namespaceID": "1",
                                                          "slug": "epilaniya"}):
            with self.assertRaisesRegex(RuntimeError, "retail field net_mass_g ID"):
                provision.load_target(args)


if __name__ == "__main__":
    unittest.main()
