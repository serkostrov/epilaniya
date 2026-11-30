#!/usr/bin/env python3
"""Review/apply the explicitly selected initial native role/action matrix."""
import argparse
import datetime
import sys
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'config'))
from common import ROOT, REGISTRY, api, config, grant, read_json, rule, write_json


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--baseline', choices=['effective', 'native'], required=True)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    assert config()['corteza_port'] == 18082, 'Only the isolated local Corteza is supported'
    registry = read_json(REGISTRY)
    audit = read_json(ROOT / 'docs/actions-audit/native-matrix.json')
    changes, previous = [], []
    for workflow in audit['workflowRoleMatrix']:
        code = workflow['code']
        resource = 'corteza::automation:workflow/' + registry['workflows'][code]['workflowID']
        for handle in workflow['blueprintNative']:
            rid = registry['roles'][handle]
            existing = api('/automation/permissions/' + rid + '/rules?' + urllib.parse.urlencode({'resource': resource}))
            execute = next((item for item in existing if item['resource'] == resource and item['operation'] == 'execute'), None)
            assert execute and execute['access'] == 'allow', f'{code}/{handle}: permissions changed since audit; review the new baseline'
            if args.baseline == 'effective' and handle not in workflow['domain']:
                previous.append(execute)
                changes.append({'code': code, 'role': handle, **rule(rid, resource, 'execute', 'inherit')})
    report = {'baseline': args.baseline, 'changes': changes, 'workflowCount': len(audit['workflowRoleMatrix']), 'applied': False}
    if args.apply:
        snapshot = ROOT / '.runtime/snapshots' / ('action-access-' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ') + '.json')
        write_json(snapshot, {'restoreRules': previous, 'registry': registry, 'plan': report})
        snapshot.chmod(0o600)
        for change in changes:
            grant(change['roleID'], [{key: change[key] for key in ['roleID', 'resource', 'operation', 'access']}])
            actual = api('/automation/permissions/' + change['roleID'] + '/rules?' + urllib.parse.urlencode({'resource': change['resource']}))
            assert not any(item['operation'] == 'execute' and item['access'] == 'allow' for item in actual), 'Native permission readback failed'
        for workflow in registry['workflows'].values():
            workflow['executePolicySource'] = 'corteza'
        write_json(REGISTRY, registry)
        report['applied'] = True
        report['appliedAt'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        write_json(ROOT / '.runtime/action-access-cutover.json', report)
    print(__import__('json').dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
