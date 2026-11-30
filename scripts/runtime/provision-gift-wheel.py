#!/usr/bin/env python3
"""Plan an instance-specific identity; explicitly provision an isolated TEST_/CI_ runtime."""
import argparse
import hashlib
import json
import re
import os
import sys
import stat
import secrets
import importlib.util
from pathlib import Path
from urllib.parse import urlsplit


def numeric(value):
    if not re.fullmatch(r'[1-9][0-9]*', value):
        raise argparse.ArgumentTypeError('Expected a positive numeric ID')
    return value


def origin(value):
    p = urlsplit(value)
    try:
        canonical = p.scheme in ('http', 'https') and p.hostname and not p.username and not p.password and not p.path and not p.query and not p.fragment and p.netloc == p.hostname + (f':{p.port}' if p.port else '')
        secure = p.scheme == 'https' or p.scheme == 'http' and p.hostname in ('localhost', '127.0.0.1')
    except ValueError:
        canonical = secure = False
    if not canonical or not secure:
        raise argparse.ArgumentTypeError('Use a canonical HTTPS origin or loopback HTTP origin')
    return value


def apply_isolated(a, registry):
    root = Path(__file__).resolve().parents[2]
    sys.path[:0] = [str(root), str(root / 'scripts/config')]
    from common import REGISTRY, api, config, grant, query, rule
    from scripts.runtime.runtime import private_json
    if Path(a.registry).resolve() != REGISTRY.resolve():
        raise RuntimeError('Use this isolated runtime registry')
    cfg = config()
    if Path(cfg.get('project_root', '')).resolve() != root or int(cfg.get('corteza_port', 0)) != 18082 or int(cfg.get('postgres_port', 0)) != 18962:
        raise RuntimeError('Requires this project loopback runtime on isolated default ports')
    if len(a.branch) != 1 or not a.employee:
        raise RuntimeError('Exactly one branch and an existing synthetic employee template are required')
    runtime = root / '.runtime'
    handle = 'epilaniya-gift-wheel-' + a.widget
    credential = runtime / ('gift-wheel-' + a.widget + '-client.json')
    binding_file = runtime / 'gift-wheel-bindings.json'
    session_file = runtime / 'gift-wheel-session-secret'
    checkpoint = runtime / ('gift-wheel-' + a.widget + '-provision-state.json')
    if any(x.exists() or x.is_symlink() for x in [credential, binding_file, session_file, checkpoint]):
        raise RuntimeError('Existing gift runtime files require manual review; refusing to overwrite')
    def records(name):
        module = registry['modules'][name]
        table = module['table']
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', table): raise RuntimeError('Invalid table')
        mid = numeric(str(module['moduleID']))
        return json.loads(query(f"SELECT coalesce(json_agg(json_build_object('id',id::text,'values',values)), '[]'::json) FROM {table} WHERE rel_module={mid} AND deleted_at IS NULL"))
    def val(row, name): return next(iter(row['values'].get(name, [])), None)
    def one(rows, wanted):
        hits = [row for row in rows if row['id'] == wanted]
        if len(hits) != 1: raise RuntimeError('Missing or ambiguous isolated fixture record')
        return hits[0]
    network = one(records('networks'), a.network)
    if not str(val(network, 'code') or '').startswith(('TEST_', 'CI_')): raise RuntimeError('Network is not TEST_/CI_')
    branch = one(records('branches'), a.branch[0])
    employee = one(records('employees'), a.employee)
    if val(branch, 'network_id') != a.network or val(employee, 'network_id') != a.network or val(employee, 'status') != 'active':
        raise RuntimeError('Branch or template employee belongs to another network or is inactive')
    position = val(employee, 'position_id')
    if not position: raise RuntimeError('Employee template needs position')
    spec = importlib.util.spec_from_file_location('gift_native_helpers', root / 'scripts/runtime/provision-capability-reader.py')
    h = importlib.util.module_from_spec(spec); spec.loader.exec_module(h)
    roles = h.response_set(api('/system/roles/?limit=1000&deleted=1&archived=1'))
    users = h.response_set(api('/system/users/?limit=1000&deleted=1&suspended=1')) + h.response_set(api('/system/users/?limit=1000&deleted=1&suspended=1&kind=bot'))
    clients = h.response_set(api('/system/auth/clients/?limit=1000&deleted=1'))
    if any(x.get('handle') == handle for x in roles + users + clients) or any(x.get('email') == handle + '@epilaniya.local' for x in users):
        raise RuntimeError('Identity exists; refusing to reuse')
    state = {'status':'pending','networkId':a.network,'branchId':a.branch[0],'widgetId':a.widget}
    private_json(checkpoint, state)
    name = 'TEST — колесо подарков ' + a.widget
    access = {'readableModules':[],'editableModules':[],'operations':[],'allBranches':False,'ownEmployeeOnly':False,'allEmployees':False}
    role = api('/system/roles/', 'POST', {'handle':handle,'name':name,'meta':{'description':'Isolated machine, public gift wheel WF-02 only'},'labels':{'epilaniya-namespace':str(registry['namespaceID']),'epilaniya-access':json.dumps(access,separators=(',',':'))}})
    rid = numeric(str(role['roleID'])); state['roleId'] = rid; private_json(checkpoint, state)
    rules = []
    for code, flow in registry['workflows'].items():
        resource = 'corteza::automation:workflow/' + numeric(str(flow['workflowID']))
        for op in ['execute','read','update','delete','triggers.manage','sessions.manage']:
            rules.append(rule(rid,resource,op,'allow' if code == 'WF-02' and op == 'execute' else 'deny'))
    for component in ['system','compose','automation']: rules.append(rule(rid,'corteza::'+component+'/','grant','deny'))
    ns = numeric(str(registry['namespaceID']))
    rules.append(rule(rid,'corteza::compose:namespace/'+ns,'read','deny'))
    for m in registry['modules'].values():
        mod = 'corteza::compose:module/'+ns+'/'+numeric(str(m['moduleID'])); rec = 'corteza::compose:record/'+ns+'/'+str(m['moduleID'])+'/*'
        for op in ['read','records.search','record.create','owned-record.create']: rules.append(rule(rid,mod,op,'deny'))
        for op in ['read','update','delete']: rules.append(rule(rid,rec,op,'deny'))
    grant(rid,rules)
    if sorted(h.read_role_grants(rid),key=str) != sorted(rules,key=str): raise RuntimeError('Native ACL readback mismatch')
    user = api('/system/users/','POST',{'handle':handle,'email':handle+'@epilaniya.local','name':name,'kind':'bot','meta':{}})
    uid = numeric(str(user['userID'])); state['userId'] = uid; private_json(checkpoint, state)
    h.ensure_membership(rid,uid)
    def create_record(kind, values):
        module=registry['modules'][kind]
        payload=[{'name':k,'value':('1' if v else '0') if isinstance(v,bool) else str(v),'place':0} for k,v in values.items()]
        return api('/compose/namespace/'+ns+'/module/'+numeric(str(module['moduleID']))+'/record/','POST',{'values':payload})['recordID']
    employee_id = create_record('employees', {'network_id':a.network,'user_id':uid,'full_name':name,'position_id':position,'status':'active'})
    state['employeeId'] = str(employee_id); private_json(checkpoint,state)
    state['assignmentId'] = str(create_record('employee_branches', {'network_id':a.network,'employee_id':employee_id,'branch_id':a.branch[0],'valid_from':'2020-01-01','can_receive_visits':False,'active':True})); private_json(checkpoint,state)
    h.CLIENT_HANDLE=handle; h.CLIENT_NAME=name; h.CLIENT_DESCRIPTION='Isolated public gift wheel WF-02 only'
    cid, client_secret = h.ensure_client(uid,rid)
    private_json(credential, {'clientID':cid,'clientSecret':client_secret,'userID':uid,'roleID':rid,'testOnly':True})
    private_json(binding_file, {'widgets':[{'id':a.widget,'networkId':a.network,'machineActorId':uid,'origins':a.origin,'frameOrigin':a.frame_origin}]})
    fd = os.open(session_file, os.O_WRONLY|os.O_CREAT|os.O_EXCL, 0o600)
    with os.fdopen(fd,'w') as out: out.write(secrets.token_hex(32)+'\n'); out.flush(); os.fsync(out.fileno())
    state.update(status='complete',clientId=str(cid)); private_json(checkpoint,state)
    print(json.dumps({'status':'isolated-identity-created','widgetId':a.widget,'networkId':a.network,'machineActorId':uid,'employeeId':str(employee_id),'roleId':rid,'credentials':str(credential.relative_to(root))}))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--apply-isolated', action='store_true', help='Provision only this isolated TEST_/CI_ runtime')
    p.add_argument('--registry', required=True, help='Isolated installation registry, read only')
    p.add_argument('--widget', required=True)
    p.add_argument('--network', required=True, type=numeric)
    p.add_argument('--branch', type=numeric, action='append', default=[])
    p.add_argument('--employee', type=numeric)
    p.add_argument('--origin', required=True, type=origin, action='append')
    p.add_argument('--frame-origin', required=True, type=origin)
    a = p.parse_args()
    if not re.fullmatch(r'[a-zA-Z0-9_-]{3,80}', a.widget): p.error('Invalid widget ID')
    data = Path(a.registry).read_bytes()
    registry = json.loads(data)
    namespace = numeric(str(registry['namespaceID']))
    wf = registry['workflows']['WF-02']
    workflow, step = numeric(str(wf['workflowID'])), numeric(str(wf['stepID']))
    if a.apply_isolated:
        apply_isolated(a, registry)
        return
    print(json.dumps({
        'mode': 'read-only-plan-no-changes', 'registrySha256': hashlib.sha256(data).hexdigest(),
        'namespaceId': namespace, 'workflow': {'code':'WF-02','workflowId':workflow,'stepId':step},
        'widgetId': a.widget, 'roleHandle': 'epilaniya-gift-wheel-' + a.widget,
        'networkId': a.network, 'branchIds': sorted(set(a.branch)), 'employeeId': a.employee,
        'origins': sorted(set(a.origin)), 'frameOrigin': a.frame_origin,
        'nativeGrant': 'WF-02 execute only', 'nativeReadOrWriteGrants': [],
        'credentialsFile': 'gift-wheel-' + a.widget + '-client.json',
        'requires': ['independent scope validation','explicit reviewed provisioning implementation','readback and negative native access tests'],
    }, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
