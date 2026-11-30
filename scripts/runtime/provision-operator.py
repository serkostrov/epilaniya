#!/usr/bin/env python3
"""Create an ordinary operator for isolated frontend acceptance, never production."""
import json
from pathlib import Path
import secrets
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / 'scripts/config'))
from common import REGISTRY, api, query, read_json
from scripts.runtime.runtime import RUNTIME, cli, configuration, issue_token, private_json


def main():
    registry = read_json(REGISTRY)
    fixture = read_json(RUNTIME / 'test-fixture.json')
    credentials_path = RUNTIME / 'frontend-operator.json'
    roles = ['epilaniya-administrator', 'epilaniya-manager']

    def records(handle):
        module = registry['modules'][handle]
        return json.loads(query(
            f"SELECT coalesce(json_agg(json_build_object('id',id::text,'values',values)), '[]'::json) "
            f"FROM {module['table']} WHERE rel_module={module['moduleID']} AND deleted_at IS NULL"))

    def value(row, key):
        return next(iter(row['values'].get(key, [])), None)

    network = next(row for row in records('networks') if row['id'] == fixture['networkId'])
    if not str(value(network, 'code')).startswith('TEST_'):
        raise RuntimeError('Frontend operator provisioning requires the isolated TEST network')
    source_employee = next(row for row in records('employees') if row['id'] == fixture['employeeId'])
    if value(source_employee, 'network_id') != fixture['networkId']:
        raise RuntimeError('The fixture employee belongs to another network')

    credentials = read_json(credentials_path) if credentials_path.exists() else {
        'email': 'frontend-operator@epilaniya.local',
        'password': secrets.token_urlsafe(30) + 'Aa1!',
        'testOnly': True,
    }
    if credentials.get('email') != 'frontend-operator@epilaniya.local' or credentials.get('testOnly') is not True:
        raise RuntimeError('Operator credentials must identify the dedicated TEST frontend account')
    # Save before provisioning so an interrupted run retains the same generated password.
    private_json(credentials_path, credentials)
    users = api('/system/users/?limit=300')['set']
    user = next((row for row in users if row['email'] == credentials['email']), None)
    if not user:
        cli(['users', 'add', credentials['email'], '--password', credentials['password']], capture=True)
        user = next(row for row in api('/system/users/?limit=300')['set'] if row['email'] == credentials['email'])
    user_id = user['userID']
    existing_employees = [row for row in records('employees') if str(value(row, 'user_id')) == user_id]
    if any(value(row, 'network_id') != fixture['networkId'] for row in existing_employees):
        raise RuntimeError('The operator has an employee record outside the current TEST network')
    expected_roles = {registry['roles'][role] for role in roles}
    existing_roles = set(json.loads(query(
        "SELECT coalesce(json_agg(rel_role::text), '[]'::json) FROM role_members "
        f"WHERE rel_resource='corteza::system:user/{user_id}'")))
    if not existing_roles.issubset(expected_roles):
        raise RuntimeError('Unexpected operator membership; inspect before changing access')
    for role_id in expected_roles - existing_roles:
        api(f'/system/roles/{role_id}/member/{user_id}', 'POST', {})

    def sync(*args):
        subprocess.run([sys.executable, str(ROOT / 'scripts/config/sync-scopes.py'), *args],
                       check=True, stdout=subprocess.DEVNULL)

    def ensure(handle, values, keys):
        existing = next((row for row in records(handle)
                         if all(str(value(row, key)) == str(values[key]) for key in keys)), None)
        if existing:
            return existing['id']
        payload = [{'name': key, 'value': ('1' if item else '0') if isinstance(item, bool) else str(item), 'place': 0}
                   for key, item in values.items()]
        path = f"/compose/namespace/{registry['namespaceID']}/module/{registry['modules'][handle]['moduleID']}/record/"
        return api(path, 'POST', {'values': payload})['recordID']

    sync('--revoke-user', user_id)
    employee_id = ensure('employees', {
        'network_id': fixture['networkId'], 'user_id': user_id, 'full_name': 'TEST — оператор интерфейса',
        'position_id': value(source_employee, 'position_id'), 'status': 'active',
    }, ['network_id', 'user_id'])
    assignments = [row for row in records('employee_branches')
                   if value(row, 'employee_id') == employee_id and value(row, 'active')]
    if any(value(row, 'branch_id') != fixture['branchA'] for row in assignments):
        raise RuntimeError('Unexpected operator branch assignment; scope remains revoked')
    ensure('employee_branches', {
        'network_id': fixture['networkId'], 'employee_id': employee_id, 'branch_id': fixture['branchA'],
        'valid_from': '2020-01-01', 'can_receive_visits': False, 'active': True,
    }, ['employee_id', 'branch_id'])
    sync('--user-id', user_id)
    credentials.update({
        'userId': user_id, 'employeeId': employee_id, 'networkId': fixture['networkId'],
        'branchIds': [fixture['branchA']], 'roles': roles,
        'loginUrl': f"http://127.0.0.1:{configuration()['corteza_port']}/auth/login",
    })
    private_json(credentials_path, credentials)
    issue_token(credentials['email'], str(RUNTIME / 'frontend-operator-token.json'), '24h')
    print('Provisioned TEST frontend operator in branch A; credentials stored privately in .runtime/frontend-operator.json')


if __name__ == '__main__':
    try:
        main()
    except subprocess.CalledProcessError:
        raise SystemExit('Operator provisioning failed; command output suppressed to protect credentials')
