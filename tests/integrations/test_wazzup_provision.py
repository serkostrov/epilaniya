import base64
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('wazzup_provision', ROOT / 'scripts/integrations/provision_wazzup_parallel.py')
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)


def record(id, **values):
    return {'id': id, 'revision': 1, 'values': {k: v if isinstance(v, list) else [v] for k, v in values.items()}}


def state():
    return {'network': record(p.NETWORK, active='true', code='EPILANIYA_MIGRATION_20260925', timezone='Europe/Volgograd'),
            'branch': record(p.BRANCH, active='true', code='YC-710247'), 'user': None,
            'roleIDs': dict(zip(p.ROLES, ['41','42'])), 'memberships': [], 'source': None,
            'initial': record('31', entity_kind='lead', active='true', is_initial='true', is_terminal='false'),
            **{key: None for key in ['position', 'employee', 'assignment', 'provider', 'connection']}}


def token(uid='9'):
    payload = base64.urlsafe_b64encode(json.dumps({'sub': uid}).encode()).decode().rstrip('=')
    return {'user': p.EMAIL, 'access_token': 'header.' + payload + '.private', 'issued_at': 1}


class FakeCommon:
    REGISTRY = 'registry'
    def __init__(self):
        self.user = []
        self.members = []
        self.trigger_count = 0
        self.calls = []
        self.registry = {'namespaceID': '5', 'roles': dict(zip(p.ROLES, ['41', '42']))}
    def read_json(self, unused): return self.registry
    def query(self, sql):
        self.calls.append(('SQL', sql))
        if 'to_regclass' in sql: return 'automation_triggers'
        if 'automation_triggers' in sql: return str(self.trigger_count)
        if 'FROM users' in sql: return json.dumps(self.user)
        if 'role_members' in sql: return json.dumps(self.members)
        raise AssertionError('Unexpected query')
    def api(self, route, method='GET', body=None):
        self.calls.append((method, route))
        assert method == 'GET'
        return {'labels': {'epilaniya-access': json.dumps({'allBranches': False, 'allEmployees': False, 'editableModules': [], 'operations': []})}}


class ProvisionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root_patch = patch.object(p, 'ROOT', Path(self.tmp.name))
        self.root_patch.start(); self.addCleanup(self.root_patch.stop)
        (p.ROOT / '.runtime').mkdir(mode=0o700)
    def native(self):
        common = FakeCommon(); native = p.Native(common); fixture = state()
        data = {'networks': [fixture['network']], 'branches': [fixture['branch']], 'lifecycle_states': [fixture['initial']]}
        native.rows = lambda handle, network=True: data.get(handle, [])
        return native, common, data
    def test_preview_only_reads_and_has_no_credentials(self):
        native, common, _ = self.native()
        plan = p.execute_plan(native)
        self.assertEqual(plan['connectionEnabledAfterApply'], False)
        self.assertEqual(plan['assigneeEmployeeId'], None)
        self.assertFalse(plan['providerWrites']); self.assertFalse(plan['startsWorker'])
        self.assertNotIn(p.EMAIL, json.dumps(plan))
        self.assertFalse(any(call[0] not in ('SQL', 'GET') for call in common.calls))
        self.assertEqual(list((p.ROOT / '.runtime').iterdir()), [])
    def test_native_apply_is_disabled_resumable_and_uses_separate_credentials(self):
        native, common, data = self.native()
        common.registry['workflows'] = {code: {'workflowID': str(i)} for i,code in enumerate(['WF-15','WF-17','WF-18'], 70)}
        writes = []; commands = []
        old_api = common.api
        def api(route, method='GET', body=None):
            if route == '/system/users/' and method == 'POST':
                writes.append(('user', body)); common.user = [{'id': '9', **body, 'deleted': False, 'suspended': False}]
                return {'userID': '9'}
            if '/member/' in route and method == 'POST':
                role_id = route.split('/')[3]; common.members.append(role_id); writes.append(('role', role_id)); return {}
            if route.startswith('/automation/permissions/trace?'):
                return [{'operation': 'execute', 'access': 'allow'}]
            return old_api(route, method, body)
        common.api = api
        def create(handle, values):
            rid = str(100 + len(writes)); writes.append((handle, values))
            encoded = {k: json.dumps(v) if k.endswith('_json') else ('true' if v else 'false') if isinstance(v,bool) else v for k,v in values.items()}
            data.setdefault(handle, []).append(record(rid, network_id=p.NETWORK, **encoded))
            return rid
        native.create = create
        def run(*args):
            commands.append(args)
            if 'issue-token' in args: p.private_write(p.ROOT / p.TOKEN, token())
        native.run = run
        before = p.execute_plan(native)
        result = p.execute_plan(native, True, before['planHash'])
        self.assertFalse(result['enabled']); self.assertEqual(result['traces'], dict.fromkeys(['WF-15','WF-17','WF-18'],'allow'))
        self.assertEqual(p.private_read(p.ROOT / p.IDENTITY)['testOnly'], False)
        self.assertFalse((p.ROOT / '.runtime/worker-token.json').exists()); self.assertFalse((p.ROOT / '.runtime/worker-identity.json').exists())
        self.assertFalse(next(values for name,values in writes if name=='employee_branches')['can_receive_visits'])
        count = len(writes)
        repeat = p.execute_plan(native); self.assertTrue(all(item['action']=='reuse' for item in repeat['nativeActions'].values()))
        p.execute_plan(native, True, repeat['planHash']); self.assertEqual(len(writes), count)
        self.assertEqual(sum('issue-token' in command for command in commands), 1)
        self.assertFalse(any('password' in json.dumps(body).lower() for _,body in writes))
    def test_apply_requires_exact_current_plan(self):
        native, _, data = self.native(); applied = []
        native.apply = lambda s: applied.append(s) or {'enabled': False}
        old_hash = p.execute_plan(native)['planHash']
        for value in (None, 'bad'):
            with self.assertRaisesRegex(RuntimeError, 'PLAN_CHANGED_OR_APPROVAL_MISSING'): p.execute_plan(native, True, value)
        data['branches'][0]['revision'] = 2
        with self.assertRaisesRegex(RuntimeError, 'PLAN_CHANGED_OR_APPROVAL_MISSING'): p.execute_plan(native, True, old_hash)
        self.assertFalse(applied)
        current = p.execute_plan(native)['planHash']; p.execute_plan(native, True, current)
        self.assertEqual(len(applied), 1)
    def test_exact_email_handle_and_unique_lookup(self):
        user = {'id': '9', 'email': p.EMAIL, 'handle': p.HANDLE, 'name': 'Интеграции', 'deleted': False, 'suspended': False}
        self.assertEqual(p.user_match([user]), user)
        for rows in ([user, user], [{**user, 'handle': 'other'}], [{**user, 'email': 'other'}], [{**user, 'kind': 'system'}], [{**user, 'suspended': True}]):
            with self.assertRaises(RuntimeError): p.user_match(rows)
    def test_machine_role_cannot_inherit_admin(self):
        p.check_membership(['41'], ['41', '42'])
        with self.assertRaisesRegex(RuntimeError, 'UNEXPECTED_MACHINE_ROLE'): p.check_membership(['41','admin'], ['41','42'])
    def test_target_is_fixed(self):
        config = {'project_root': '/srv/epilaniya', 'corteza_port': 18082, 'postgres_port': 18962}
        p.verify_target(Path('/srv/epilaniya'), config, {})
        for root, cfg, env in [(Path('/tmp'), config, {}), (Path('/srv/epilaniya'), {**config, 'postgres_port': 18963}, {}), (Path('/srv/epilaniya'), config, {'EPILANIYA_NETWORK_ID': '8000000000000000000'})]:
            with self.assertRaises(RuntimeError): p.verify_target(root, cfg, env)
    def test_no_mail_automation_and_no_pending_sends(self):
        native, common, data = self.native(); common.trigger_count = 1
        with self.assertRaisesRegex(RuntimeError, 'NO_MAIL_GUARANTEE'): native.collect()
        common.trigger_count = 0
        data['integration_events'] = [record('78', direction='out', state='unknown_effect')]
        with self.assertRaisesRegex(RuntimeError, 'PENDING_SIDE_EFFECTS'): native.collect()
        data['integration_events'] = []
        data['scheduled_actions'] = [record('79', state='pending')]
        with self.assertRaisesRegex(RuntimeError, 'PENDING_SIDE_EFFECTS'): native.collect()
    def test_source_ambiguity_and_initial_state_fail_closed(self):
        native, _, data = self.native()
        data['channels'] = [record('1', code='TELEGRAM'), record('2', name='Telegram')]
        with self.assertRaisesRegex(RuntimeError, 'SOURCE_AMBIGUOUS'): native.collect()
        data['channels'] = []
        data['lifecycle_states'] *= 2
        with self.assertRaisesRegex(RuntimeError, 'INITIAL_LEAD_STATE_REQUIRED'): native.collect()
    def test_private_files_reject_orphan_wrong_actor_symlink_and_world_readable(self):
        path = p.ROOT / p.TOKEN
        p.private_write(path, token())
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        with self.assertRaisesRegex(RuntimeError, 'ORPHAN'): p.private_preflight(None)
        with self.assertRaisesRegex(RuntimeError, 'IDENTITY_CONFLICT'): p.private_preflight({'id': '8'})
        p.private_preflight({'id': '9'})
        path.chmod(0o644)
        with self.assertRaisesRegex(RuntimeError, 'PRIVATE_FILE_REQUIRED'): p.private_read(path)
        path.unlink(); path.symlink_to('missing.json')
        with self.assertRaisesRegex(RuntimeError, 'PRIVATE_FILE_REQUIRED'): p.private_preflight({'id': '9'})
    def test_private_identity_must_match_employee_before_writes(self):
        identity = {'userId': '9', 'networkId': p.NETWORK, 'branchIds': [p.BRANCH], 'testOnly': False, 'employeeId': '99'}
        p.private_write(p.ROOT / p.IDENTITY, identity)
        with self.assertRaisesRegex(RuntimeError, 'WORKER_IDENTITY_CONFLICT'): p.private_preflight({'id': '9'}, {'id': '98'})
        p.private_preflight({'id': '9'}, {'id': '99'})
    def test_native_codec_keeps_json_booleans_and_multirefs(self):
        common = FakeCommon(); common.registry['modules'] = {'integration_connections': {'moduleID': '50', 'fields': [{'name': n, 'logical_type': t} for n,t in [('network_id','R:networks'),('branch_ids','RS:branches'),('enabled','B'),('settings_json','J')]]}}
        sent = []
        common.api = lambda route, method, body: sent.append((route,method,body)) or {'recordID': '60'}
        native = p.Native(common)
        self.assertEqual(native.create('integration_connections', {'branch_ids': [p.BRANCH], 'enabled': False, 'settings_json': p.settings('7')}), '60')
        values = {v['name']: v['value'] for v in sent[0][2]['values']}
        self.assertEqual(values['enabled'], '0'); self.assertEqual(values['branch_ids'], p.BRANCH)
        self.assertEqual(json.loads(values['settings_json']), p.settings('7'))
    def test_private_writes_never_overwrite(self):
        path = p.ROOT / p.IDENTITY
        p.private_write(path, {'userId': '9'}); p.private_write(path, {'userId': '9'})
        with self.assertRaisesRegex(RuntimeError, 'PRIVATE_FILE_CONFLICT'): p.private_write(path, {'userId': '8'})
        self.assertEqual(p.private_read(path), {'userId': '9'})
    def test_errors_never_copy_provider_or_token_text(self):
        for error in (ValueError('TOKEN=private'), RuntimeError('https://x/?token=private'), RuntimeError('GET /api '+p.EMAIL)):
            self.assertEqual(p.safe_error(error), 'PROVISION_FAILED')
        self.assertEqual(p.safe_error(p.ProvisionError('MACHINE_USER_AMBIGUOUS')), 'MACHINE_USER_AMBIGUOUS')
    def test_settings_preserve_two_channels_and_no_assignee(self):
        s = p.settings('source')
        self.assertEqual(s['external_channel_id'], p.CHANNELS[0]); self.assertEqual(s['external_channel_ids'], p.CHANNELS)
        self.assertEqual(s['external_account_id'], p.ACCOUNT); self.assertEqual(s['webhook_verification_mode'], 'query_token')
        self.assertEqual(s['business_defaults'], {'message_branch_id': p.BRANCH, 'message_source_id': 'source'})
        self.assertNotEqual(s['credentials_env']['api_token'], s['credentials_env']['webhook_secret'])


if __name__ == '__main__': unittest.main()
