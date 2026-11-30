import importlib.util
import datetime
import json
import sys
import types
import unittest
from pathlib import Path


# sync-scopes imports local common.py, whose API helpers are intentionally not
# needed by this pure expression test. Keep the test independent from Corteza,
# PostgreSQL, runtime credentials and native mutations.
common = types.ModuleType('common')
common.json = json
sys.modules['common'] = common
spec = importlib.util.spec_from_file_location(
    'sync_scopes', Path(__file__).parents[1] / 'scripts/config/sync-scopes.py'
)
sync_scopes = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync_scopes)


def row(record_id, **values):
    return {'id': str(record_id), 'values': {key: [value] for key, value in values.items()}}


REGISTRY = {
    'namespaceID': '99',
    'modules': {
        'networks': {'moduleID': '1', 'fields': []},
        'branches': {'moduleID': '2', 'fields': [{'name': 'network_id'}]},
        'employees': {'moduleID': '3', 'fields': [{'name': 'network_id'}]},
        'employee_branches': {'moduleID': '4', 'fields': [
            {'name': 'network_id'}, {'name': 'employee_id'},
            {'name': 'branch_id', 'reference': 'branches'},
        ]},
        'clients': {'moduleID': '5', 'fields': [
            {'name': 'network_id'}, {'name': 'branch_id', 'reference': 'branches'},
        ]},
        'visits': {'moduleID': '6', 'fields': [
            {'name': 'network_id'}, {'name': 'employee_id'},
            {'name': 'branch_id', 'reference': 'branches'},
        ]},
        'child_records': {'moduleID': '7', 'fields': [
            {'name': 'network_id'}, {'name': 'sale_id'},
        ]},
    },
}


class NativeScopePolicyTests(unittest.TestCase):
    def test_network_local_date_changes_scope_across_utc_midnight_boundary(self):
        instant = datetime.datetime(2026, 9, 27, 22, 10, tzinfo=datetime.timezone.utc)
        dates = sync_scopes.local_date_by_network([
            row('volgograd', timezone='Europe/Volgograd'),
            row('los-angeles', timezone='America/Los_Angeles'),
        ], instant)
        self.assertEqual(dates, {'volgograd': '2026-09-28', 'los-angeles': '2026-09-27'})
        employee = [row('e1', user_id='u1', network_id='volgograd', status='active')]
        assignment = [row('a1', employee_id='e1', network_id='volgograd', branch_id='b1',
                          active=True, valid_from='2026-09-28')]
        self.assertEqual(sync_scopes.active_contexts('u1', employee, assignment, [],
                         {'allBranches': False}, today=dates)[0]['branchIDs'], ['b1'])
        self.assertEqual(sync_scopes.active_contexts('u1', employee, assignment, [],
                         {'allBranches': False}, today='2026-09-27')[0]['branchIDs'], [])

    def test_role_access_label_is_json_and_malformed_value_is_empty(self):
        valid = {
            'readableModules': ['clients', 'clients'],
            'editableModules': [],
            'operations': [],
            'allBranches': True,
            'ownEmployeeOnly': False,
            'allEmployees': True,
        }
        self.assertEqual(
            sync_scopes.access_from_role({'labels': {
                'epilaniya-namespace': '99',
                'epilaniya-access': json.dumps(valid),
            }}, REGISTRY),
            {
                'readableModules': ['clients'],
                'editableModules': [],
                'operations': [],
                'allBranches': True,
                'ownEmployeeOnly': False,
                'allEmployees': True,
            },
        )
        empty = sync_scopes.empty_access()
        for value in ['not-json', [], {'readableModules': [], 'editableModules': [], 'operations': []},
                      {'readableModules': [], 'editableModules': [], 'operations': [], 'allBranches': 'true',
                       'ownEmployeeOnly': False, 'allEmployees': False}]:
            self.assertEqual(
                sync_scopes.access_from_role({'labels': {'epilaniya-access': value}}, REGISTRY),
                empty,
            )
        invalid = dict(valid, editableModules=['missing'], operations=['unknown'])
        self.assertEqual(sync_scopes.access_from_role({'labels': {
            'epilaniya-namespace': '99', 'epilaniya-access': json.dumps(invalid)
        }}, REGISTRY), empty)
        self.assertEqual(sync_scopes.access_from_role({'handle': 'epilaniya-owner'}, REGISTRY), empty)
        self.assertFalse(sync_scopes.role_in_namespace({'labels': {'epilaniya-namespace': '100'}}, '99'))

    def test_memberships_union_read_and_scope_flags(self):
        first = {'readableModules': ['clients'], 'editableModules': [], 'operations': [], 'allBranches': False,
                 'ownEmployeeOnly': True, 'allEmployees': False}
        second = {'readableModules': ['visits'], 'editableModules': [], 'operations': [], 'allBranches': True,
                  'ownEmployeeOnly': False, 'allEmployees': True}
        self.assertEqual(
            sync_scopes.merge_access([first, second], REGISTRY),
            {'readableModules': ['clients', 'visits'], 'allBranches': True,
             'editableModules': [], 'operations': [],
             'ownEmployeeOnly': True, 'allEmployees': True},
        )

    def test_all_active_employees_are_grouped_by_network_and_all_branches_is_network_local(self):
        employees = [
            row('e1', user_id='u1', network_id='n1', status='active'),
            row('e2', user_id='u1', network_id='n2', status='active'),
            row('e3', user_id='u1', network_id='n3', status='inactive'),
        ]
        assignments = [
            row('a1', employee_id='e1', network_id='n1', branch_id='b1', active=True,
                valid_from='2020-01-01', valid_to=None),
            row('a2', employee_id='e2', network_id='n2', branch_id='b3', active=True,
                valid_from='2020-01-01', valid_to=None),
            row('a3', employee_id='e1', network_id='n1', branch_id='expired', active=True,
                valid_from='2020-01-01', valid_to='2020-01-02'),
        ]
        branches = [
            row('b1', network_id='n1', active=True),
            row('b2', network_id='n1', active=True),
            row('b3', network_id='n2', active=True),
            row('closed', network_id='n1', active=False),
        ]
        assigned = sync_scopes.active_contexts(
            'u1', employees, assignments, branches,
            {'allBranches': False}, today='2026-09-12'
        )
        self.assertEqual(assigned, [
            {'networkID': 'n1', 'employeeIDs': ['e1'], 'branchIDs': ['b1']},
            {'networkID': 'n2', 'employeeIDs': ['e2'], 'branchIDs': ['b3']},
        ])
        all_branches = sync_scopes.active_contexts(
            'u1', employees, assignments, branches,
            {'allBranches': True}, today='2026-09-12'
        )
        self.assertEqual(all_branches, [
            {'networkID': 'n1', 'employeeIDs': ['e1'], 'branchIDs': ['b1', 'b2']},
            {'networkID': 'n2', 'employeeIDs': ['e2'], 'branchIDs': ['b3']},
        ])

    def test_expression_ors_networks_without_cross_network_branch_pairing(self):
        access = {'readableModules': list(REGISTRY['modules']),
                  'allBranches': False, 'ownEmployeeOnly': True, 'allEmployees': False}
        contexts = [
            {'networkID': 'n1', 'employeeIDs': ['e1'], 'branchIDs': ['b1']},
            {'networkID': 'n2', 'employeeIDs': ['e2'], 'branchIDs': ['b3']},
        ]
        expression = sync_scopes.expression('u1', contexts, access, REGISTRY)
        self.assertIn('format("%d", resource.values.network_id) == "n1"', expression)
        self.assertIn('format("%d", resource.values.network_id) == "n2"', expression)
        self.assertIn('format("%d", resource.values.branch_id) == "b1"', expression)
        self.assertIn('format("%d", resource.values.branch_id) == "b3"', expression)
        self.assertIn('format("%d", resource.ID) == "e1"', expression)
        self.assertIn('format("%d", resource.ID) == "e2"', expression)
        self.assertNotIn('resource.values.network_id) == "n1" && (format("%d", resource.values.branch_id) == "b3"', expression)

    def test_employee_rows_are_private_unless_all_employees_and_own_flag_is_overridden(self):
        contexts = [{'networkID': 'n1', 'employeeIDs': ['e1'], 'branchIDs': ['b1']}]
        private = {'readableModules': ['employees', 'employee_branches', 'visits'],
                   'editableModules': [], 'operations': [],
                   'allBranches': False, 'ownEmployeeOnly': True, 'allEmployees': False}
        private_expression = sync_scopes.expression('u1', contexts, private, REGISTRY)
        self.assertIn('format("%d", resource.ID) == "e1"', private_expression)
        self.assertIn('format("%d", resource.values.employee_id) == "e1"', private_expression)

        broad = dict(private, allEmployees=True)
        broad_expression = sync_scopes.expression('u1', contexts, broad, REGISTRY)
        self.assertNotIn('format("%d", resource.ID) == "e1"', broad_expression)
        self.assertNotIn('format("%d", resource.values.employee_id) == "e1"', broad_expression)

    def test_empty_or_malformed_access_has_no_readable_module_clause(self):
        contexts = [{'networkID': 'n1', 'employeeIDs': ['e1'], 'branchIDs': ['b1']}]
        expression = sync_scopes.expression('u1', contexts, sync_scopes.empty_access(), REGISTRY)
        self.assertTrue(expression.endswith(' && (false))'))


if __name__ == '__main__':
    unittest.main()
