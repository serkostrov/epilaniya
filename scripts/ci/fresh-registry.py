#!/usr/bin/env python3
"""Create a disposable registry for a fresh GitHub-hosted runtime."""
import json
import os
from pathlib import Path

root = Path(__file__).resolve().parents[2]
tmp = Path(os.environ['RUNNER_TEMP']).resolve(strict=True)
target = Path(os.environ['EPILANIYA_REGISTRY'])
if os.environ.get('GITHUB_ACTIONS') != 'true' or target.parent.resolve(strict=True) != tmp or target.exists():
    raise SystemExit('A new registry directly under RUNNER_TEMP is required')
registry = json.loads((root / 'config/generated/registry.json').read_text())
blueprint = json.loads((root / 'config/design/04-configuration-blueprint.json').read_text())
modules = {module['handle']: module for module in blueprint['module_definitions']}
if set(modules) != set(registry['modules']):
    raise SystemExit('Blueprint and registry module sets differ')
registry['namespaceID'] = '0'
registry['roles'] = {}
registry['pages'] = {}
for handle, module in registry['modules'].items():
    definition = modules[handle]
    module['moduleID'] = '0'
    module['fields'] = definition['fields']
    module['writeMode'] = definition['write_mode']
    module['uniqueKeys'] = definition.get('unique_keys', [])
    module['versioned'] = definition.get('versioned', False)
    module['checks'] = definition.get('checks', [])
    for field in module['fields']:
        field.pop('fieldID', None)
for workflow in registry['workflows'].values():
    for key in ('workflowID', 'triggerID', 'executePolicySource'):
        workflow.pop(key, None)
with target.open('x') as output:
    json.dump(registry, output, ensure_ascii=False, indent=2)
    output.write('\n')
target.chmod(0o600)
