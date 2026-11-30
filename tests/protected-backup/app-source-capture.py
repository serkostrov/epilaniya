#!/usr/bin/env python3
"""Capture only a newly bootstrapped synthetic CI runtime."""
import importlib.util
import json
import os
from pathlib import Path
import pwd
import shutil
import stat
import sys


def main():
    if (os.geteuid() != 0 or os.environ.get('GITHUB_ACTIONS') != 'true'
        or os.environ.get('CI') != 'true' or not os.environ.get('GITHUB_RUN_ID', '').isdigit()):
        raise RuntimeError('disposable GitHub Actions root runner required')
    workspace = Path(os.environ['GITHUB_WORKSPACE']).resolve(strict=True)
    temp = Path(os.environ['RUNNER_TEMP']).resolve(strict=True)
    registry = Path(os.environ['EPILANIYA_REGISTRY']).resolve(strict=True)
    if registry.parent != temp or workspace == Path('/srv/epilaniya'):
        raise ValueError('invalid synthetic source')
    runtime = workspace / '.runtime'
    cfg = json.loads((runtime / 'environment.json').read_text())
    fixture = json.loads((runtime / 'ci-fixture.json').read_text())
    if Path(cfg['project_root']).resolve() != workspace or cfg['postgres_port'] != 18962 or not all(str(fixture[k]).isdigit() for k in ('networkId', 'branchA', 'adminId')):
        raise ValueError('invalid synthetic fixture')
    if (runtime / 'providers.env').exists():
        raise ValueError('external provider config forbidden')
    base = temp / 'ep025-app-restore'
    base.mkdir(mode=0o700)
    projection, state = base / 'source', base / 'captures'
    projection.mkdir(mode=0o700);state.mkdir(mode=0o700)
    target = projection / '.runtime';target.mkdir(mode=0o700)
    (projection / 'config/generated').mkdir(parents=True, mode=0o700)
    shutil.copyfile(registry, projection / 'config/generated/registry.json')
    def check_tree(path):
        info = path.lstat()
        if stat.S_ISDIR(info.st_mode):
            for child in path.iterdir():check_tree(child)
        elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('unsafe synthetic source')
    for path in runtime.iterdir():
        if not (path.name.endswith(('.json', '.env')) or path.name in ('storage','snapshots','auth-assets')):
            continue
        check_tree(path)
        if path.is_dir():shutil.copytree(path, target / path.name)
        else:shutil.copyfile(path, target / path.name)
    helper = workspace / 'scripts/deploy/protected-backup/worker.py'
    spec = importlib.util.spec_from_file_location('capture', helper)
    capture = importlib.util.module_from_spec(spec);spec.loader.exec_module(capture)
    capture.SOURCE = projection;capture.STATE = state
    params = {'database':cfg['database'], 'user':cfg['database_user'], 'password':cfg['database_password'],
              'port':cfg['postgres_port'], 'requiredFreeBytes':1, 'maxAgeSeconds':3600, 'captureTimeoutSeconds':600,
              'installationSha256':capture.hashlib.sha256(registry.read_bytes()).hexdigest()}
    params['databaseSha256'] = capture.identity(capture.pg_env(params))
    capture.capture(params)
    account=pwd.getpwnam(os.environ.get('SUDO_USER','runner'))
    for root,dirs,files in os.walk(base):
        os.chown(root,account.pw_uid,account.pw_gid)
        for name in files:os.chown(Path(root)/name,account.pw_uid,account.pw_gid)
    print('synthetic bootstrapped application capture prepared')


if __name__ == '__main__':
    main()
