"""Bootstrap orchestration uses fake API/storage and never a live installation."""
from contextlib import ExitStack, redirect_stderr
from copy import deepcopy
import io
import json
from pathlib import Path
import sys
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/config'))
import apply as provision


class BootstrapGuardTests(unittest.TestCase):
    def setUp(self):
        self.registry = {'namespaceID': '17'}
        self.blueprint = {'namespace_handle': 'epilaniya'}
        self.namespaces = [{'namespaceID': '17', 'slug': 'epilaniya'}]
        self.modules = []
        self.stored = [{'namespaceID': '17', 'slug': 'epilaniya', 'deleted': False, 'moduleCount': 0}]
        self.events = []
        self.writers = []

    def api(self, path):
        self.assertFalse(self.writers, 'writer ran before API inventory completed')
        self.events.append(('GET', path))
        if path == '/compose/namespace/?limit=200':
            return {'set': deepcopy(self.namespaces), 'filter': {}}
        self.assertEqual(path, '/compose/namespace/17/module/?limit=1')
        return {'set': deepcopy(self.modules), 'filter': {}}

    def query(self, sql):
        self.assertFalse(self.writers, 'writer ran before storage inventory completed')
        self.assertTrue(sql.startswith('SELECT '))
        self.assertIn('FROM compose_namespace', sql)
        self.assertIn('FROM compose_module', sql)
        # No deleted_at filter may hide earlier metadata from this inventory.
        self.assertNotIn('deleted_at IS NULL', sql)
        self.assertNotRegex(sql, r'\b(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|nextval|setval)\b')
        self.events.append(('SELECT', sql))
        return json.dumps(self.stored)

    def run_main(self, argv, *, api=None, query=None):
        def writer(name):
            def run(*args):
                self.events.append(('writer', name))
                self.writers.append(name)
            return run
        with ExitStack() as stack:
            for name in ('roles', 'modules', 'workflows', 'access', 'pages', 'retail_metadata'):
                stack.enter_context(mock.patch.object(provision, name, side_effect=writer(name)))
            read = stack.enter_context(mock.patch.object(provision, 'read_json', side_effect=[self.registry, self.blueprint]))
            with redirect_stderr(io.StringIO()):
                try:
                    return provision.main(argv, api_client=api or self.api, query_fn=query or self.query)
                finally:
                    self.read_calls = read.call_count

    def test_no_mode_and_old_wide_steps_fail_before_any_inventory_or_writer(self):
        for argv in ([], ['modules'], ['workflows'], ['roles', 'modules'], ['--force'], ['--allow-existing'], ['--boot'], ['--bootstrap', 'access']):
            with self.subTest(argv=argv):
                with self.assertRaises(SystemExit):
                    self.run_main(argv)
                self.assertEqual(self.read_calls, 0)
                self.assertEqual(self.events, [])
                self.assertEqual(self.writers, [])

    def test_existing_empty_namespace_is_checked_before_all_writers(self):
        self.run_main(['--bootstrap'])
        self.assertEqual([event[0] for event in self.events[:3]], ['GET', 'GET', 'SELECT'])
        self.assertEqual(self.writers, ['roles', 'modules', 'workflows', 'access', 'pages'])

    def test_absent_namespace_is_checked_in_storage_before_all_writers(self):
        self.namespaces = []
        self.stored = []
        self.run_main(['--bootstrap'])
        self.assertEqual([event[0] for event in self.events[:2]], ['GET', 'SELECT'])
        self.assertEqual(self.writers, ['roles', 'modules', 'workflows', 'access', 'pages'])

    def test_existing_native_module_rejects_before_first_writer(self):
        self.modules = [{'moduleID': '99'}]
        with self.assertRaisesRegex(RuntimeError, 'BOOTSTRAP_EXISTING_MODULES.*targeted migration'):
            self.run_main(['--bootstrap'])
        self.assertEqual(self.writers, [])

    def test_storage_blocks_modules_hidden_by_api_including_soft_deleted_modules(self):
        self.stored[0]['moduleCount'] = 1
        with self.assertRaisesRegex(RuntimeError, 'BOOTSTRAP_EXISTING_MODULES.*deleted modules.*targeted migration'):
            self.run_main(['--bootstrap'])
        self.assertEqual(self.writers, [])

    def test_deleted_namespace_or_registry_target_conflict_is_not_empty(self):
        for change in ({'deleted': True}, {'slug': 'other'}, {'namespaceID': '999'}):
            with self.subTest(change=change):
                self.stored = [{'namespaceID': '17', 'slug': 'epilaniya', 'deleted': False, 'moduleCount': 0, **change}]
                with self.assertRaisesRegex(RuntimeError, 'BOOTSTRAP_TARGET_MISMATCH'):
                    self.run_main(['--bootstrap'])
                self.assertEqual(self.writers, [])

    def test_namespace_hidden_from_api_is_not_treated_as_absent(self):
        self.namespaces = []
        with self.assertRaisesRegex(RuntimeError, 'BOOTSTRAP_TARGET_MISMATCH'):
            self.run_main(['--bootstrap'])
        self.assertEqual(self.writers, [])

    def test_namespace_present_only_in_api_is_rejected(self):
        self.stored = []
        with self.assertRaisesRegex(RuntimeError, 'BOOTSTRAP_TARGET_MISMATCH'):
            self.run_main(['--bootstrap'])
        self.assertEqual(self.writers, [])

    def test_native_api_failure_or_incomplete_listing_is_fail_closed(self):
        def failed(_):
            raise RuntimeError('native read failed')
        def incomplete(_):
            return {'set': [], 'filter': {'nextPage': 'more'}}
        for api in (failed, incomplete, lambda _: {}, lambda _: {'set': None}):
            with self.subTest(api=api):
                with self.assertRaises(RuntimeError):
                    self.run_main(['--bootstrap'], api=api)
                self.assertEqual(self.writers, [])

    def test_invalid_or_unavailable_storage_is_fail_closed(self):
        def failed(_):
            raise RuntimeError('storage read failed')
        for query in (failed, lambda _: '{}', lambda _: 'null', lambda _: '[{}]', lambda _: 'invalid json'):
            with self.subTest(query=query):
                with self.assertRaises((RuntimeError, ValueError)):
                    self.run_main(['--bootstrap'], query=query)
                self.assertEqual(self.writers, [])

    def test_invalid_storage_module_count_is_fail_closed(self):
        for value in (None, '0', False, -1):
            with self.subTest(value=value):
                self.stored[0]['moduleCount'] = value
                with self.assertRaisesRegex(RuntimeError, 'BOOTSTRAP_EXISTING_MODULES'):
                    self.run_main(['--bootstrap'])
                self.assertEqual(self.writers, [])

    def test_target_validation_cannot_interpolate_sql(self):
        self.blueprint['namespace_handle'] = "epilaniya' OR true --"
        with self.assertRaisesRegex(RuntimeError, 'BOOTSTRAP_TARGET_INVALID'):
            self.run_main(['--bootstrap'])
        self.assertEqual(self.events, [])

    def test_targeted_retail_mode_keeps_its_existing_contract(self):
        self.run_main(['retail_metadata'])
        self.assertEqual(self.writers, ['retail_metadata'])
        self.assertEqual(self.events, [('writer', 'retail_metadata')])

    def test_ci_registry_requires_explicit_ci_environment(self):
        with mock.patch.dict('os.environ', {}, clear=True):
            with self.assertRaises(SystemExit):
                self.run_main(['--bootstrap', '--ci-fresh-registry'])
        self.assertEqual(self.events, [])
        self.assertEqual(self.read_calls, 0)

    def test_fresh_retail_fields_accept_only_missing_prior_ids(self):
        blueprint = json.loads((ROOT / 'config/design/04-configuration-blueprint.json').read_text())
        module = provision.retail_definition(blueprint)
        registered = deepcopy(module['fields'])
        native = []
        for index, field in enumerate(registered, 1):
            native.append({'name': field['name'], 'fieldID': str(index),
                           'kind': field['corteza_kind'], 'isRequired': False,
                           'isMulti': field['name'] == 'branch_ids',
                           'options': {'precision': field.get('precision')}})
        result = provision.retail_registry_fields(module, native, registered, fresh=True)
        self.assertEqual([field['fieldID'] for field in result], [str(i) for i in range(1, len(native) + 1)])
        with self.assertRaisesRegex(RuntimeError, 'existing native field ID changed'):
            provision.retail_registry_fields(module, native, registered)
        registered[0]['fieldID'] = '999999'
        with self.assertRaisesRegex(RuntimeError, 'existing native field ID changed'):
            provision.retail_registry_fields(module, native, registered, fresh=True)

    def test_bootstrap_and_targeted_mode_cannot_be_combined(self):
        with self.assertRaises(SystemExit):
            self.run_main(['--bootstrap', 'retail_metadata'])
        self.assertEqual(self.events, [])
        self.assertEqual(self.read_calls, 0)


if __name__ == '__main__':
    unittest.main()
