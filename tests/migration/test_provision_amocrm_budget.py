"""Safety gates for address-only native WF-35 provisioning."""

from __future__ import annotations

import argparse
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts.migration import provision_amocrm_budget as provision


class ProvisionAmocrmBudgetTests(unittest.TestCase):
    def test_changed_baseline_aborts_before_backup(self) -> None:
        with patch.object(provision, "collect", return_value={"revision": 2}), \
             patch.object(provision, "backup") as backup:
            with self.assertRaisesRegex(RuntimeError, "baseline changed"):
                provision.apply({"revision": 1}, argparse.Namespace())
            backup.assert_not_called()

    def test_backup_window_drift_aborts_before_native_write(self) -> None:
        baseline = {"revision": 1}
        with patch.object(provision, "collect", side_effect=[baseline, {"revision": 2}]), \
             patch.object(provision, "backup", return_value={}) as backup, \
             patch.object(provision.subprocess, "run"), \
             patch.object(provision, "load_target") as load_target:
            with self.assertRaisesRegex(RuntimeError, "changed during backup"):
                provision.apply(baseline, argparse.Namespace(reader_user="epilaniya"))
            backup.assert_called_once()
            load_target.assert_not_called()

    def test_template_requires_corteza_execute_policy(self) -> None:
        template = provision.read_json(provision.TEMPLATE_DEFAULT)
        template["registryWorkflowTemplate"]["executePolicySource"] = "native_roles"
        args = argparse.Namespace(expect_database="epilaniya", template=provision.TEMPLATE_DEFAULT,
                                  reader_user="epilaniya")
        with patch.object(provision, "config", return_value={
            "project_root": str(provision.ROOT), "corteza_port": 18082,
            "database": "epilaniya", "domain_workflow_secret": "secret"}), \
             patch.object(provision, "query", return_value="epilaniya"), \
             patch.object(provision, "read_json", return_value=template), \
             patch.object(provision, "api") as api:
            with self.assertRaisesRegex(RuntimeError, "Corteza policy"):
                provision.load_target(args)
            api.assert_not_called()

    def test_template_bridge_secret_and_entry_are_exact(self) -> None:
        template = provision.read_json(provision.TEMPLATE_DEFAULT)
        payload = provision.workflow_payload(template, "private-runtime-secret")
        self.assertEqual(payload["handle"], "epilaniya_wf_35")
        self.assertIn("private-runtime-secret", json.dumps(payload))
        self.assertNotIn("private-runtime-secret", json.dumps(template))
        self.assertEqual(next(step for step in payload["steps"] if step["stepID"] == "10")["kind"], "gateway")
        self.assertEqual(next(step for step in payload["steps"] if step["stepID"] == "20")["ref"], "httpRequestSend")
        self.assertEqual(provision.trigger_payload("123", template)["workflowStepID"], "10")

    def test_native_number_field_must_match_template(self) -> None:
        template = provision.read_json(provision.TEMPLATE_DEFAULT)["nativeLeadField"]
        native = {**template, "fieldID": "123",
                  "config": {**template["config"], "privacy": {"usageDisclosure": ""}},
                  "expressions": {"validators": [], "sanitizers": [], "formatters": []}}
        self.assertTrue(provision.budget_field_matches(native, template))
        changed = {**native, "options": {"precision": 2, "step": "1"}}
        self.assertFalse(provision.budget_field_matches(changed, template))

    def test_explicit_field_read_rule_is_rejected(self) -> None:
        resource = "corteza::compose:module-field/1/2/3"
        with patch.object(provision, "query", return_value="1") as query:
            with self.assertRaisesRegex(RuntimeError, "read must inherit"):
                provision.no_explicit_field_read(resource)
            self.assertIn("operation='record.value.read'", query.call_args.args[0])

    def test_registry_write_preserves_other_resources_and_mode(self) -> None:
        template = provision.read_json(provision.TEMPLATE_DEFAULT)
        original = {"modules": {"leads": {"moduleID": "11", "fields": [{"name": "source_record_id", "fieldID": "12"}]},
                                "clients": {"moduleID": "13", "fields": []}},
                    "workflows": {"WF-01": {"workflowID": "14"}},
                    "pages": {"operations": "15"}}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "registry.json"
            path.write_text(json.dumps(original) + "\n")
            path.chmod(0o640)
            snapshot = {"registry": original,
                        "registrySHA256": hashlib.sha256(path.read_bytes()).hexdigest(),
                        "target": {"moduleID": "11"}}
            with patch.object(provision, "REGISTRY", path), \
                 patch.object(provision.subprocess, "run") as run:
                provision.set_registry(snapshot, template, "16", "17", "18", "epilaniya")
            saved = json.loads(path.read_text())
            self.assertEqual(path.stat().st_mode & 0o777, 0o640)
        self.assertEqual(saved["modules"]["clients"], original["modules"]["clients"])
        self.assertEqual(saved["workflows"]["WF-01"], original["workflows"]["WF-01"])
        self.assertEqual(saved["pages"], original["pages"])
        self.assertEqual(saved["modules"]["leads"]["fields"][-1]["fieldID"], "16")
        self.assertEqual(saved["workflows"]["WF-35"]["workflowID"], "17")
        self.assertEqual(run.call_args.args[0][:4], ["runuser", "-u", "epilaniya", "--"])


if __name__ == "__main__":
    unittest.main()
