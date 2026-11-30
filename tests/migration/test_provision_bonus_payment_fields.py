from copy import deepcopy
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/migration'))
import provision_bonus_payment_fields as migration


class NativePermissionSnapshot(unittest.TestCase):
    def test_decodes_postgresql_permission_values(self):
        rows = [
            {'role_id': '100', 'resource': 'corteza::compose:record/1/2/*', 'operation': 'update', 'access': access}
            for access in (0, 1, -1)
        ]
        with patch.object(migration, 'query', return_value=json.dumps(rows)):
            snapshot = migration.permission_snapshot('1', '2')
        self.assertEqual([row['access'] for row in snapshot], ['deny', 'allow', 'inherit'])


class BonusPaymentFieldMigration(unittest.TestCase):
    def setUp(self):
        self.addCleanup((directory := TemporaryDirectory()).cleanup)
        self.path = Path(directory.name) / 'registry.json'
        self.registry = json.loads((ROOT / 'config/generated/registry.json').read_text())
        self.registry['roles'] = {'administrator': '100', 'owner': '101'}
        self.live = {}
        self.permissions = {}
        self.writes = []
        self.backups = []
        self.ns = self.registry['namespaceID']
        for handle in migration.TARGETS:
            entry = self.registry['modules'][handle]
            mid = entry['moduleID']
            self.live[mid] = {'moduleID': mid, 'namespaceID': self.ns, 'handle': handle, 'name': handle, 'meta': {},
                              'config': {'dal': {'ident': entry['table']}}, 'updatedAt': 'before',
                              'fields': [migration.native_field(field, self.registry) for field in entry['fields']]}
            self.permissions[mid] = [{'role_id': role, 'resource': resource, 'operation': operation, 'access': 'deny'}
                                     for role in self.registry['roles'].values() for resource, operation in (
                                         (f'corteza::compose:module/{self.ns}/{mid}', 'record.create'),
                                         (f'corteza::compose:record/{self.ns}/{mid}/*', 'update'))]
        self.path.write_text(json.dumps(self.registry))
        for key, value in {'REGISTRY': self.path, 'api': self.api, 'permission_snapshot': self.permissions_for,
                           'grant': self.grant, 'verify_backup': self.backups.append}.items():
            change = patch.object(migration, key, value)
            change.start()
            self.addCleanup(change.stop)

    def api(self, route, method='GET', payload=None):
        mid = route.rsplit('/', 1)[-1]
        if method == 'GET':
            return deepcopy(self.live[mid])
        self.assertEqual(method, 'POST')
        self.assertEqual(payload['updatedAt'], self.live[mid]['updatedAt'])
        self.writes.append(route)
        fields = deepcopy(payload['fields'])
        fields[-1]['fieldID'] = str(9000 + len(self.writes))
        self.live[mid].update(fields=fields, updatedAt='after')
        return deepcopy(self.live[mid])

    def permissions_for(self, namespace, mid):
        self.assertEqual(namespace, self.ns)
        return sorted(deepcopy(self.permissions[mid]), key=lambda row: (row['role_id'], row['resource'], row['operation']))

    def grant(self, role_id, rules):
        for rule in rules:
            mid = rule['resource'].split('/')[-2]
            self.permissions[mid].append({**rule, 'role_id': role_id})
            self.permissions[mid][-1].pop('roleID')

    def test_apply_appends_native_fields_preserves_existing_permissions_and_is_repeatable(self):
        plan = migration.inspect()
        self.assertEqual(self.writes, [])
        before = deepcopy(self.live)
        ids = migration.apply(plan, migration.digest(plan), 'synthetic-backup')
        self.assertEqual(self.backups, ['synthetic-backup'])
        self.assertEqual(len(self.writes), 3)
        registry = json.loads(self.path.read_text())
        for handle, name in migration.TARGETS.items():
            entry = registry['modules'][handle]
            mid = entry['moduleID']
            self.assertEqual(self.live[mid]['fields'][:-1], before[mid]['fields'])
            self.assertEqual(entry['fields'][-1]['name'], name)
            self.assertEqual(entry['fields'][-1]['fieldID'], ids[handle])
            self.assertEqual(len([row for row in self.permissions[mid] if row['operation'] == 'record.value.update']), 2)
        second = migration.inspect()
        self.assertEqual(migration.apply(second, migration.digest(second), 'synthetic-backup'), ids)
        self.assertEqual(len(self.writes), 3)

    def test_stale_plan_or_missing_record_write_deny_is_rejected_before_write(self):
        plan = migration.inspect()
        with self.assertRaisesRegex(RuntimeError, 'Native preview changed'):
            migration.apply(plan, 'stale', 'synthetic-backup')
        mid = self.registry['modules']['refunds']['moduleID']
        self.permissions[mid].pop()
        with self.assertRaisesRegex(RuntimeError, 'Native record create/update denies missing'):
            migration.inspect()
        self.assertEqual(self.writes, [])
        self.assertEqual(self.backups, [])


if __name__ == '__main__':
    unittest.main()
