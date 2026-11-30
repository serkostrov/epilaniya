import json
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[2]


class Wf35Template(unittest.TestCase):
    def test_template_tracks_blueprint_and_contains_no_live_secret(self):
        template_path = ROOT / "scripts/migration/wf35-template.json"
        raw = template_path.read_text(encoding="utf-8")
        template = json.loads(raw)
        blueprint = json.loads((ROOT / "config/design/04-configuration-blueprint.json").read_text())
        native = json.loads((ROOT / "config/generated/native-api.json").read_text())
        lead = next(module for module in blueprint["module_definitions"]
                    if module["handle"] == "leads")
        field = next(field for field in lead["fields"]
                     if field["name"] == "source_planned_budget_minor")
        workflow = next(item for item in blueprint["workflows"]
                        if item["code"] == "WF-35")
        self.assertEqual(template["format"], "epilaniya-wf35-template-v1")
        self.assertEqual(template["leadField"], field)
        self.assertEqual(template["workflowDefinition"], workflow)
        self.assertEqual(template["nativeLeadField"], next(
            item for item in native["modules"]["leads"]["fields"]
            if item["name"] == field["name"]))
        self.assertEqual(template["workflowNative"], native["workflows"]["WF-35"])
        self.assertEqual(template["registryWorkflowTemplate"]["stepID"], "10")
        self.assertEqual(template["registryWorkflowTemplate"]["executePolicySource"], "corteza")
        self.assertIn("10", {step["stepID"] for step in template["workflowNative"]["steps"]})
        self.assertEqual(next(step for step in template["workflowNative"]["steps"]
                              if step["stepID"] == "10")["kind"], "gateway")
        self.assertEqual(next(step for step in template["workflowNative"]["steps"]
                              if step["stepID"] == "20")["ref"], "httpRequestSend")
        self.assertEqual(raw.count("__RUNTIME_DOMAIN_WORKFLOW_SECRET__"), 1)
        self.assertIn("http://127.0.0.1:18083/internal/workflows/WF-35", raw)
        self.assertEqual(set(template["allowedRoleHandles"]),
                         {"epilaniya-migration-operator", "epilaniya-configurator"})


if __name__ == "__main__":
    unittest.main()
