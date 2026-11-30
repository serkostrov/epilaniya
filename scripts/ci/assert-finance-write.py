#!/usr/bin/env python3
"""Verify the denied configuration write had no effect."""
import os
from pathlib import Path
import sys
root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / 'scripts/config'))
from common import REGISTRY, config, query, read_json
cfg = config()
if (os.environ.get('GITHUB_ACTIONS') != 'true' or Path(os.environ['GITHUB_WORKSPACE']).resolve() != root
    or Path(cfg['project_root']).resolve() != root or Path(REGISTRY).resolve().parent != Path(os.environ['RUNNER_TEMP']).resolve()):
    raise SystemExit('A disposable GitHub Actions runtime is required')
module = read_json(REGISTRY)['modules']['channels']
if not str(module['moduleID']).isdigit() or not module['table'].replace('_', '').isalnum():
    raise SystemExit('Invalid synthetic registry mapping')
count = int(query("SELECT count(*) FROM " + module['table'] + " WHERE rel_module=" + str(module['moduleID']) + " AND deleted_at IS NULL AND \"values\"->'code'->>0='CI_DENIED_WRITE'"))
if count:
    raise SystemExit('Denied channel write produced a record')
print('Denied channel write created no record')
