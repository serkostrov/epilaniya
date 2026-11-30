#!/usr/bin/env python3
"""Add the optional transition name field to the isolated native Corteza module."""
from pathlib import Path
import sys
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/config'))
from common import api, config, read_json, write_json, REGISTRY, BLUEPRINT
from generate import native_field

def main():
    c = config()
    if Path(c['project_root']).resolve() != ROOT or int(c['corteza_port']) != 18082:
        raise RuntimeError('This migration only targets the isolated Epilaniya runtime')
    registry = read_json(REGISTRY)
    module = registry['modules']['lifecycle_transitions']
    definition = next(m for m in read_json(BLUEPRINT)['module_definitions'] if m['handle'] == 'lifecycle_transitions')
    field = next(f for f in definition['fields'] if f['name'] == 'name')
    path = f"/compose/namespace/{registry['namespaceID']}/module/{module['moduleID']}"
    current = api(path)
    found = next((f for f in current['fields'] if f['name'] == 'name'), None)
    if not found:
        write_json(ROOT / '.runtime/snapshots/transition-name-module-before.json', current)
        payload = {key: current[key] for key in ['handle', 'name', 'meta', 'config', 'fields', 'updatedAt'] if key in current}
        payload['fields'] = [*current['fields'], native_field(field, registry)]
        current = api(path, 'POST', payload)
        if current.get('issues'):
            raise RuntimeError(str(current['issues']))
    verified = api(path)
    found = next(f for f in verified['fields'] if f['name'] == 'name')
    if found['kind'] != 'String' or found['isMulti']:
        raise RuntimeError('Transition name field has an incompatible type')
    module['fields'] = [f for f in module['fields'] if f['name'] != 'name'] + [{**field, 'fieldID': found['fieldID']}]
    write_json(REGISTRY, registry)
    print('Verified lifecycle_transitions.name:', found['fieldID'])

if __name__ == '__main__':
    main()
