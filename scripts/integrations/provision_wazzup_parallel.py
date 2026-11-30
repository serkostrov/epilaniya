#!/usr/bin/env python3
"""Bounded native Wazzup preparation. Default is read-only; never calls Wazzup or sends messages."""
import argparse
import base64
import fcntl
import hashlib
import json
import os
import pwd
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[2]
NETWORK = '515236727552475137'
BRANCH = '8000000000000001341'
ACCOUNT = '5278-2080'  # Authorized account UI evidence, 2026-09-24; channel IDs rechecked 2026-09-28.
CHANNELS = ['8a587536-f1bd-4203-acb0-e898513233c2', 'a44c376b-a2e6-46c1-9a1b-66a4181aa33f']
EMAIL = 'crm-integrations@epilaniya.invalid'
HANDLE = 'epilaniya-production-integrations'
ROLES = ('epilaniya-integration', 'epilaniya-system')
IDENTITY = '.runtime/production-worker-identity.json'
TOKEN = '.runtime/production-worker-token.json'


class ProvisionError(RuntimeError):
    pass


def need(condition, code):
    if not condition:
        raise ProvisionError(code)


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def one(rows, code):
    need(len(rows) <= 1, code)
    return rows[0] if rows else None


def val(row, field, default=None):
    values = (row or {}).get('values', {}).get(field)
    return values[0] if isinstance(values, list) and values else default


def yes(value):
    return value in (True, 'true', '1')


def settings(source_id):
    return {'schema_version': 1, 'external_api_base_url': 'https://api.wazzup24.com',
            'public_webhook_base_url': 'https://crm.epilaniya.ru',
            'public_webhook_path_template': '/api/integrations/webhooks/{connection_id}',
            'external_webhook_registration_url': 'https://api.wazzup24.com/v3/webhooks',
            'external_account_id': ACCOUNT, 'external_channel_id': CHANNELS[0],
            'external_channel_ids': CHANNELS, 'webhook_verification_mode': 'query_token',
            'endpoints': {'message.send': '/v3/message'},
            'credentials_env': {'api_token': 'EPILANIYA_WAZZUP_API_TOKEN', 'webhook_secret': 'EPILANIYA_WAZZUP_WEBHOOK_SECRET'},
            'business_defaults': {'message_branch_id': BRANCH, 'message_source_id': source_id}, 'timeout_ms': 10000}


def user_match(rows):
    user = one(rows, 'MACHINE_USER_AMBIGUOUS')
    if user:
        need(user['email'] == EMAIL and user['handle'] == HANDLE and user['name'] == 'Интеграции'
             and user.get('kind') in (None, '') and not user['deleted'] and not user['suspended'], 'MACHINE_USER_IDENTITY_CONFLICT')
    return user


def check_membership(actual, expected):
    need(set(actual).issubset(set(expected)), 'UNEXPECTED_MACHINE_ROLE')


class Native:
    def __init__(self, common):
        self.common = common
        self.registry = common.read_json(common.REGISTRY)
        self.namespace = str(self.registry['namespaceID'])

    def rows(self, handle, network=True):
        m = self.registry['modules'][handle]
        sql = ("SELECT coalesce(json_agg(json_build_object('id',id::text,'revision',revision,'values',values)), '[]'::json) FROM "
               + m['table'] + ' WHERE rel_module=' + str(m['moduleID']) + ' AND rel_namespace=' + self.namespace
               + ' AND deleted_at IS NULL')
        if network:
            sql += " AND values->'network_id'->>0='" + NETWORK + "'"
        return json.loads(self.common.query(sql))

    def roles(self, user_id):
        need(str(user_id).isdigit(), 'INVALID_USER_ID')
        return json.loads(self.common.query("SELECT coalesce(json_agg(rel_role::text),'[]'::json) FROM role_members WHERE rel_resource='corteza::system:user/" + user_id + "'"))

    def collect(self):
        need(self.common.query("SELECT to_regclass('public.automation_triggers')::text") == 'automation_triggers', 'TRIGGER_PREFLIGHT_UNAVAILABLE')
        need(int(self.common.query("SELECT count(*) FROM automation_triggers WHERE enabled IS TRUE AND deleted_at IS NULL AND (resource_type ILIKE '%system:user%' OR resource_type='*')")) == 0, 'USER_AUTOMATION_PRESENT_NO_MAIL_GUARANTEE')
        network = one([r for r in self.rows('networks', False) if r['id'] == NETWORK], 'NETWORK_AMBIGUOUS')
        branch = one([r for r in self.rows('branches') if r['id'] == BRANCH], 'BRANCH_AMBIGUOUS')
        need(network and yes(val(network, 'active')) and val(network, 'code') == 'EPILANIYA_MIGRATION_20260925', 'NETWORK_MISMATCH')
        need(branch and yes(val(branch, 'active')) and val(branch, 'code') == 'YC-710247', 'BRANCH_MISMATCH')
        users = json.loads(self.common.query("SELECT coalesce(json_agg(json_build_object('id',id::text,'email',email,'handle',handle,'name',name,'kind',kind,'deleted',deleted_at IS NOT NULL,'suspended',suspended_at IS NOT NULL)),'[]'::json) FROM users WHERE lower(email)='" + EMAIL + "' OR handle='" + HANDLE + "'"))
        user = user_match(users)
        role_ids = {h: str(self.registry['roles'][h]) for h in ROLES}
        actual_roles = self.roles(user['id']) if user else []
        check_membership(actual_roles, role_ids.values())
        # Existing native access labels must keep branch scope restricted.
        for role_id in role_ids.values():
            role = self.common.api('/system/roles/' + role_id)
            access = role.get('labels', {}).get('epilaniya-access')
            access = json.loads(access) if isinstance(access, str) else access
            need(isinstance(access, dict) and access.get('allBranches') is False and not access.get('editableModules')
                 and not access.get('operations') and access.get('allEmployees') is False, 'MACHINE_ROLE_SCOPE_DRIFT')
        sources = [r for r in self.rows('channels') if str(val(r, 'code', '')).upper() == 'TELEGRAM' or str(val(r, 'name', '')).casefold() == 'telegram']
        source = one(sources, 'TELEGRAM_SOURCE_AMBIGUOUS')
        if source:
            need(yes(val(source, 'active')) and not yes(val(source, 'is_unknown')) and not yes(val(source, 'is_direct')), 'TELEGRAM_SOURCE_CONFLICT')
        initial = [r for r in self.rows('lifecycle_states') if val(r, 'entity_kind') == 'lead' and yes(val(r, 'is_initial')) and yes(val(r, 'active'))]
        need(len(initial) == 1 and not yes(val(initial[0], 'is_terminal')), 'INITIAL_LEAD_STATE_REQUIRED')
        position = one([r for r in self.rows('positions') if val(r, 'code') == 'INTEGRATION'], 'POSITION_AMBIGUOUS')
        if position:
            need(val(position, 'name') == 'Интеграции' and yes(val(position, 'active')), 'POSITION_CONFLICT')
        employee = one([r for r in self.rows('employees', False) if user and val(r, 'user_id') == user['id']], 'MACHINE_EMPLOYEE_AMBIGUOUS')
        if employee:
            need(position and val(employee, 'network_id') == NETWORK and val(employee, 'position_id') == position['id']
                 and val(employee, 'full_name') == 'Интеграции' and val(employee, 'status') == 'active', 'MACHINE_EMPLOYEE_CONFLICT')
        private_preflight(user, employee)
        assignments = [r for r in self.rows('employee_branches', False) if employee and val(r, 'employee_id') == employee['id']]
        assignment = one(assignments, 'MACHINE_BRANCH_AMBIGUOUS')
        if assignment:
            need(val(assignment, 'network_id') == NETWORK and val(assignment, 'branch_id') == BRANCH and yes(val(assignment, 'active'))
                 and not yes(val(assignment, 'can_receive_visits')) and not val(assignment, 'valid_to')
                 and str(val(assignment, 'valid_from', '9999')) <= datetime.now(ZoneInfo(val(network, 'timezone'))).date().isoformat(), 'MACHINE_BRANCH_CONFLICT')
        provider = one([r for r in self.rows('providers') if val(r, 'adapter_key') == 'wazzup' or val(r, 'code') == 'WAZZUP'], 'PROVIDER_AMBIGUOUS')
        if provider:
            need(val(provider, 'adapter_key') == 'wazzup' and val(provider, 'kind') == 'messaging' and yes(val(provider, 'active')), 'PROVIDER_CONFLICT')
        connection = one([r for r in self.rows('integration_connections') if provider and val(r, 'provider_id') == provider['id']], 'CONNECTION_AMBIGUOUS')
        if connection:
            need(source and val(connection, 'external_account_id') == ACCOUNT and not yes(val(connection, 'enabled'))
                 and val(connection, 'secret_ref') == 'env:EPILANIYA_WAZZUP_*' and connection['values'].get('branch_ids') == [BRANCH]
                 and json.loads(val(connection, 'channel_codes_json')) == ['telegram']
                 and json.loads(val(connection, 'settings_json')) == settings(source['id']), 'CONNECTION_CONFLICT')
        events = self.rows('integration_events')
        jobs = self.rows('scheduled_actions')
        ready_events = [r for r in events if val(r, 'direction') == 'out' and val(r, 'state') not in ('done', 'failed')]
        ready_jobs = [r for r in jobs if val(r, 'state') not in ('done', 'failed', 'cancelled')]
        need(not ready_events and not ready_jobs, 'WORKER_PENDING_SIDE_EFFECTS_REVIEW_REQUIRED')
        return {'network': network, 'branch': branch, 'user': user, 'roleIDs': role_ids, 'memberships': actual_roles,
                'source': source, 'initial': initial[0], 'position': position, 'employee': employee,
                'assignment': assignment, 'provider': provider, 'connection': connection}

    def create(self, handle, values):
        fields = self.registry['modules'][handle]['fields']
        definitions = {f['name']: f for f in fields}
        payload = []
        for key, value in {'network_id': NETWORK, **values}.items():
            field = definitions[key]
            multi = field.get('multi') or field['logical_type'].startswith('RS:')
            for place, item in enumerate(value if multi else [value]):
                encoded = json.dumps(item, ensure_ascii=False, separators=(',', ':')) if field['logical_type'] == 'J' else ('1' if item else '0') if isinstance(item, bool) else str(item)
                payload.append({'name': key, 'value': encoded, 'place': place})
        m = self.registry['modules'][handle]
        result = self.common.api('/compose/namespace/' + self.namespace + '/module/' + str(m['moduleID']) + '/record/', 'POST', {'values': payload})
        return str(result['recordID'])

    def apply(self, state):
        # Native preparation is resumable only through a fresh preview after a partial failure.
        private_preflight(state['user'], state['employee'])
        user = state['user'] or self.common.api('/system/users/', 'POST', {'email': EMAIL, 'handle': HANDLE, 'name': 'Интеграции', 'emailConfirmed': True})
        uid = str(user.get('id') or user['userID'])
        self.run('scripts/config/sync-scopes.py', '--revoke-user', uid)
        for role_id in state['roleIDs'].values():
            if role_id not in state['memberships']:
                self.common.api('/system/roles/' + role_id + '/member/' + uid, 'POST', {})
        position_id = state['position']['id'] if state['position'] else self.create('positions', {'code': 'INTEGRATION', 'name': 'Интеграции', 'active': True})
        employee_id = state['employee']['id'] if state['employee'] else self.create('employees', {'user_id': uid, 'full_name': 'Интеграции', 'position_id': position_id, 'status': 'active'})
        if not state['assignment']:
            self.create('employee_branches', {'employee_id': employee_id, 'branch_id': BRANCH, 'valid_from': datetime.now(ZoneInfo(val(state['network'], 'timezone'))).date().isoformat(), 'can_receive_visits': False, 'active': True})
        source_id = state['source']['id'] if state['source'] else self.create('channels', {'code': 'TELEGRAM', 'name': 'Telegram', 'is_direct': False, 'is_unknown': False, 'active': True})
        provider_id = state['provider']['id'] if state['provider'] else self.create('providers', {'code': 'WAZZUP', 'name': 'Wazzup', 'kind': 'messaging', 'adapter_key': 'wazzup', 'capabilities_json': {'operations': ['message.send'], 'events': ['message.received', 'message.status', 'webhook.quarantined']}, 'active': True})
        connection_id = state['connection']['id'] if state['connection'] else self.create('integration_connections', {'name': 'Wazzup Telegram', 'provider_id': provider_id, 'branch_ids': [BRANCH], 'external_account_id': ACCOUNT, 'channel_codes_json': ['telegram'], 'settings_json': settings(source_id), 'secret_ref': 'env:EPILANIYA_WAZZUP_*', 'enabled': False})
        self.run('scripts/config/sync-scopes.py', '--user-id', uid)
        import urllib.parse
        traces = {}
        for code in ['WF-15', 'WF-17', 'WF-18']:
            resource = 'corteza::automation:workflow/' + str(self.registry['workflows'][code]['workflowID'])
            rows = self.common.api('/automation/permissions/trace?' + urllib.parse.urlencode({'resource': resource, 'userID': uid}))
            execute = [r for r in rows if r.get('operation') == 'execute']
            need(len(execute) == 1 and execute[0]['access'] == 'allow', 'WORKER_NATIVE_TRACE_FAILED')
            traces[code] = 'allow'
        # Read back exact records/roles before issuing a credential or publishing identity.
        after = self.collect()
        need(set(after['memberships']) == set(state['roleIDs'].values()) and after['connection']['id'] == connection_id, 'NATIVE_READBACK_FAILED')
        identity = {'userId': uid, 'networkId': NETWORK, 'employeeId': employee_id, 'branchIds': [BRANCH], 'testOnly': False}
        identity_path = ROOT / IDENTITY
        if identity_path.exists():
            need(private_read(identity_path) == identity, 'WORKER_IDENTITY_CONFLICT')
        token_path = ROOT / TOKEN
        if token_path.exists():
            check_token(private_read(token_path), uid)
        else:
            self.run('scripts/runtime/runtime.py', 'issue-token', '--user', EMAIL, '--output', str(token_path))
        check_token(private_read(token_path), uid)
        private_write(identity_path, identity)
        return {'userId': uid, 'employeeId': employee_id, 'sourceId': source_id, 'providerId': provider_id,
                'connectionId': connection_id, 'enabled': False, 'traces': traces,
                'workerIdentityFile': IDENTITY, 'workerTokenFile': TOKEN}

    @staticmethod
    def run(*args):
        result = subprocess.run([sys.executable, *args], cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        need(result.returncode == 0, 'LOCAL_PROVISION_STEP_FAILED')


def private_read(path):
    need(path.is_file() and not path.is_symlink() and not path.stat().st_mode & 0o077, 'PRIVATE_FILE_REQUIRED')
    return json.loads(path.read_text())


def private_write(path, value):
    if path.exists():
        need(private_read(path) == value, 'PRIVATE_FILE_CONFLICT')
        return
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as output:
        json.dump(value, output, ensure_ascii=False)
        output.write('\n')


def check_token(saved, uid):
    try:
        part = saved['access_token'].split('.')[1]
        claims = json.loads(base64.urlsafe_b64decode(part + '=' * (-len(part) % 4)))
        matches = saved.get('user') == EMAIL and str(claims.get('sub')) == uid
    except Exception:
        matches = False
    need(matches, 'WORKER_TOKEN_IDENTITY_CONFLICT')


def private_preflight(user, employee=None):
    for name in (IDENTITY, TOKEN):
        path = ROOT / name
        if not path.exists() and not path.is_symlink():
            continue
        saved = private_read(path)
        need(user is not None, 'ORPHAN_WORKER_PRIVATE_FILE')
        if name == TOKEN:
            check_token(saved, user['id'])
        else:
            need(saved.get('userId') == user['id'] and saved.get('networkId') == NETWORK
                 and saved.get('branchIds') == [BRANCH] and saved.get('testOnly') is False
                 and employee is not None and saved.get('employeeId') == employee['id'], 'WORKER_IDENTITY_CONFLICT')


def safe_error(error):
    text = str(error)
    return text if type(error) is ProvisionError else 'PROVISION_FAILED'


def verify_target(root, config, env):
    need(str(root) == '/srv/epilaniya' and config['project_root'] == str(root)
         and config['corteza_port'] == 18082 and config['postgres_port'] == 18962, 'PRODUCTION_CONTOUR_MISMATCH')
    need(env.get('EPILANIYA_NETWORK_ID', NETWORK) == NETWORK and env.get('EPILANIYA_BRANCH_ID', BRANCH) == BRANCH, 'SCOPE_OVERRIDE_FORBIDDEN')


def public_plan(state):
    return {'mode': 'preview', 'networkId': NETWORK, 'branchId': BRANCH, 'accountId': ACCOUNT,
            'externalChannelIds': CHANNELS, 'defaultChannelId': CHANNELS[0], 'initialLeadStateId': state['initial']['id'],
            'assigneeEmployeeId': None, 'roleIDs': state['roleIDs'],
            'nativeActions': {key: {'action': 'reuse' if state[key] else 'create', 'recordID': state[key]['id'] if state[key] else None}
                              for key in ['user', 'position', 'employee', 'assignment', 'source', 'provider', 'connection']},
            'connectionEnabledAfterApply': False, 'workerIdentityFile': IDENTITY, 'workerTokenFile': TOKEN,
            'planHash': fingerprint(state), 'providerWrites': False, 'startsWorker': False}


def execute_plan(native, apply=False, expected_hash=None):
    state = native.collect()
    plan = public_plan(state)
    if apply:
        need(expected_hash == plan['planHash'], 'PLAN_CHANGED_OR_APPROVAL_MISSING')
        return {'mode': 'applied-native', **native.apply(state), 'providerWrites': False, 'startsWorker': False}
    return plan


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--expected-plan-hash')
    args = parser.parse_args()
    sys.path.insert(0, str(ROOT / 'scripts/config'))
    import common
    verify_target(ROOT, common.config(), os.environ)
    native = Native(common)
    if args.apply:
        need(os.geteuid() == pwd.getpwnam('epilaniya').pw_uid, 'RUN_AS_EPILANIYA_REQUIRED')
        lock_path = ROOT / '.runtime/wazzup-native-provision.lock'
        fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'r+') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            plan = execute_plan(native, True, args.expected_plan_hash)
    else:
        plan = execute_plan(native, False, None)
    print(json.dumps(plan, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Native/provider/SQL exceptions may contain credentials or source data.
        print(json.dumps({'ok': False, 'error': safe_error(error)}))
        sys.exit(1)
