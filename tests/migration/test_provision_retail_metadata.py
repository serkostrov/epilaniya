"""Local-only contract tests for the isolated native retail metadata gate."""
from copy import deepcopy
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/config"))
import apply as provision
from generate import native_field


class RetailMetadataProvisionTests(unittest.TestCase):
    def setUp(self):
        self.blueprint = json.loads((ROOT / "config/design/04-configuration-blueprint.json").read_text())
        registry = json.loads((ROOT / "config/generated/registry.json").read_text())
        self.registry = {
            "namespaceID": registry["namespaceID"],
            "modules": {handle: deepcopy(registry["modules"][handle])
                        for handle in ("retail_items", "networks", "branches")},
            "roles": {"owner": "5001", "manager": "5002"},
        }
        self.module = provision.retail_definition(self.blueprint)
        # Model the pre-provision native registry explicitly. The checked-in
        # registry may already contain the newly generated metadata fields and
        # deliberately has no live native field IDs.
        self.base_fields = [{**deepcopy(field), "fieldID": str(6000 + index)}
                            for index, field in enumerate(self.module["fields"])
                            if field["name"] in provision.RETAIL_BASE_FIELDS]
        self.registry["modules"]["retail_items"]["fields"] = self.base_fields
        self.live = {
            "moduleID": self.registry["modules"]["retail_items"]["moduleID"],
            "handle": "retail_items", "name": self.module["label"], "meta": {},
            "config": {"dal": {"ident": self.registry["modules"]["retail_items"]["table"]},
                       "recordRevisions": {"enabled": False}},
            "fields": [{**native_field(f, self.registry), "fieldID": registered["fieldID"]}
                       for f, registered in zip(self.module["fields"][:6], self.base_fields)],
        }
        self.posts = []
        self.grants = []
        self.writes = []

    def api(self, path, method="GET", body=None):
        self.assertEqual(path, "/compose/namespace/" + self.registry["namespaceID"]
                         + "/module/" + self.live["moduleID"])
        if body is None:
            return deepcopy(self.live)
        self.assertEqual(method, "POST")
        self.posts.append(deepcopy(body))
        fields = []
        for index, field in enumerate(body["fields"], 1):
            fields.append({**deepcopy(field), "fieldID": str(field.get("fieldID") or 9000 + index)})
        self.live = {**deepcopy(body), "moduleID": self.live["moduleID"], "fields": fields}
        return deepcopy(self.live)

    def run_gate(self):
        with mock.patch.object(provision, "api", side_effect=self.api), \
                mock.patch.object(provision, "grant", side_effect=lambda rid, rules: self.grants.append((rid, deepcopy(rules)))), \
                mock.patch.object(provision, "write_json", side_effect=lambda path, value: self.writes.append(deepcopy(value))):
            provision.retail_metadata(self.registry, self.blueprint)

    def test_blueprint_and_native_payload_have_only_ten_optional_inert_fields(self):
        payload = json.loads((ROOT / "config/generated/native-api.json").read_text())
        fields = self.module["fields"]
        self.assertEqual(tuple(f["name"] for f in fields),
                         provision.RETAIL_BASE_FIELDS + provision.RETAIL_METADATA_FIELDS)
        self.assertEqual(tuple(f["logical_type"] for f in fields[6:]),
                         provision.RETAIL_METADATA_TYPES)
        self.assertTrue(all(not f["required"] and f["read_only"] for f in fields[6:]))
        self.assertEqual(payload["modules"]["retail_items"]["fields"],
                         [native_field(f, self.registry) for f in fields])
        self.assertTrue(all("fieldID" not in f for f in payload["modules"]["retail_items"]["fields"]))
        self.assertEqual(tuple(f["name"] for f in self.base_fields), provision.RETAIL_BASE_FIELDS)
        self.assertTrue({"price_minor", "active"}.isdisjoint(provision.RETAIL_METADATA_FIELDS))
        self.assertTrue({"cost", "stock", "balance"}.isdisjoint(provision.RETAIL_METADATA_FIELDS))

    def test_native_scope_still_uses_network_and_multibranch_reference(self):
        spec = importlib.util.spec_from_file_location(
            "retail_scope_contract", ROOT / "scripts/config/sync-scopes.py")
        scope = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(scope)
        registry = {"namespaceID": "1", "modules": {
            "retail_items": {"moduleID": "2", "fields": self.module["fields"]}}}
        expression = scope.network_expression(
            "7", {"networkID": "1", "branchIDs": ["10"], "employeeIDs": ["99"]},
            {"readableModules": ["retail_items"], "allBranches": False,
             "ownEmployeeOnly": False, "allEmployees": False}, registry)
        self.assertIn('resource.values.network_id', expression)
        self.assertIn('resource.values.branch_ids', expression)
        self.assertIn('isEmpty(resource.values.branch_ids)', expression)
        self.assertNotIn('source_category_name', expression)

    def test_targeted_provision_readback_persists_real_ids_and_field_denials(self):
        original_ids = {f["name"]: f["fieldID"] for f in self.base_fields}
        self.run_gate()
        fields = self.registry["modules"]["retail_items"]["fields"]
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(len(fields), 16)
        self.assertEqual(len(self.writes), 1)
        self.assertEqual({f["name"]: f["fieldID"] for f in fields[:6]}, original_ids)
        self.assertTrue(all(int(f["fieldID"]) > 0 for f in fields[6:]))
        self.assertEqual(len(self.grants), len(self.registry["roles"]))
        for rid, rules in self.grants:
            self.assertEqual(len(rules), 10)
            self.assertTrue(all(rule["roleID"] == rid and rule["operation"] == "record.value.update"
                                and rule["access"] == "deny" for rule in rules))
            self.assertEqual({rule["resource"].split("/")[-1] for rule in rules},
                             {f["fieldID"] for f in fields[6:]})
        first_ids = [f["fieldID"] for f in fields]
        self.run_gate()
        self.assertEqual([f["fieldID"] for f in self.registry["modules"]["retail_items"]["fields"]], first_ids)
        self.assertEqual(len(self.posts), 2)

    def test_identity_drift_or_unknown_native_field_fails_before_write(self):
        cases = (
            lambda: self.live["fields"][0].update(fieldID="888"),
            lambda: self.live["fields"].append({"name": "unexpected", "fieldID": "777"}),
            lambda: self.live["config"]["dal"].update(ident="other_table"),
            lambda: self.registry["roles"].clear(),
        )
        baseline_live = deepcopy(self.live)
        baseline_roles = deepcopy(self.registry["roles"])
        for index, change in enumerate(cases):
            with self.subTest(change=index):
                self.live = deepcopy(baseline_live)
                self.registry["roles"] = deepcopy(baseline_roles)
                self.posts.clear()
                self.grants.clear()
                self.writes.clear()
                change()
                with self.assertRaises(RuntimeError):
                    self.run_gate()
                self.assertEqual(self.posts, [])
                self.assertEqual(self.grants, [])
                self.assertEqual(self.writes, [])

    def test_bad_native_readback_does_not_commit_registry_or_permissions(self):
        original_api = self.api

        def bad_api(path, method="GET", body=None):
            row = original_api(path, method, body)
            if body is not None:
                self.live["fields"][-1]["options"]["precision"] = 4
            return row

        with mock.patch.object(provision, "api", side_effect=bad_api), \
                mock.patch.object(provision, "grant", side_effect=lambda rid, rules: self.grants.append((rid, rules))), \
                mock.patch.object(provision, "write_json", side_effect=lambda path, value: self.writes.append(value)):
            with self.assertRaisesRegex(RuntimeError, "precision mismatch"):
                provision.retail_metadata(self.registry, self.blueprint)
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(self.grants, [])
        self.assertEqual(self.writes, [])
        self.assertEqual(len(self.registry["modules"]["retail_items"]["fields"]), 6)


if __name__ == "__main__":
    unittest.main()
