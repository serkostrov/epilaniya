#!/usr/bin/env python3
"""Send a verified bundle to the existing forced-command deploy account."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile


def need(condition, message):
    if not condition:
        raise ValueError(message)


def install(folder):
    folder = Path(folder)
    release = json.loads((folder / 'release.json').read_text())
    bundle = folder / 'frontend-bundle.tar.gz'
    need(re.fullmatch('[0-9a-f]{40}', release['commit']), 'Invalid release commit')
    need(re.fullmatch('[0-9a-f]{64}', release['sha256']), 'Invalid bundle SHA')
    need(re.fullmatch('[A-Za-z0-9_-]{1,200}', release['buildId']), 'Invalid BUILD_ID')
    need(type(release['size']) is int and 0 < release['size'] <= 512 * 1024**2, 'Invalid bundle size')
    need(bundle.stat().st_size == release['size'], 'Bundle size mismatch')
    with bundle.open('rb') as stream:
        need(hashlib.file_digest(stream, 'sha256').hexdigest() == release['sha256'], 'Bundle SHA mismatch')
    host, user = os.environ['DEPLOY_HOST'], os.environ['DEPLOY_USER']
    need(re.fullmatch('[A-Za-z0-9][A-Za-z0-9.-]*', host), 'Invalid deploy host')
    need(re.fullmatch('[a-z_][a-z0-9_-]*', user) and user != 'root', 'Deploy user must be non-root')
    need(os.environ['DEPLOY_SSH_KEY'].strip() and os.environ['DEPLOY_KNOWN_HOSTS'].strip(), 'Missing SSH configuration')
    header = {key: release[key] for key in ('commit', 'sha256', 'size')}
    header.update(action='install', injectFailure=False)
    with tempfile.TemporaryDirectory(prefix='frontend-ssh-', dir=os.environ.get('RUNNER_TEMP')) as private:
        private = Path(private)
        key = private / 'key'; known = private / 'known_hosts'
        for path, value in ((key, os.environ['DEPLOY_SSH_KEY']), (known, os.environ['DEPLOY_KNOWN_HOSTS'])):
            with path.open('x') as output:
                path.chmod(0o600); output.write(value.rstrip() + '\n')
        child_env = {key: value for key, value in os.environ.items() if key not in ('DEPLOY_SSH_KEY', 'GH_TOKEN', 'GITHUB_TOKEN')}
        # The SSH account has an installed forced command; no remote shell or
        # repository installer is supplied. A timeout never retries the install.
        with tempfile.TemporaryFile() as response, tempfile.TemporaryFile() as errors:
            command = ['timeout', '300s', 'ssh', '-T', '-i', str(key), '-o', 'BatchMode=yes',
                       '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes',
                       '-o', f'UserKnownHostsFile={known}', '-o', 'ConnectTimeout=15',
                       '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', f'{user}@{host}']
            process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=response, stderr=errors, env=child_env)
            try:
                process.stdin.write((json.dumps(header, separators=(',', ':')) + '\n').encode())
                with bundle.open('rb') as source:
                    shutil.copyfileobj(source, process.stdin)
                process.stdin.close()
                code = process.wait(timeout=310)
            except BaseException:
                process.kill(); process.wait()
                raise RuntimeError('Installation outcome unknown; inspect helper status before retrying') from None
            response.seek(0); raw = response.read(65537)
            need(len(raw) <= 65536, 'Oversized helper response')
            try:
                receipt = json.loads(raw)
            except ValueError:
                raise RuntimeError('Invalid helper response; inspect status before retrying') from None
            (folder / 'production-receipt.json').write_text(json.dumps(receipt, sort_keys=True) + '\n')
            need(code == 0, 'Helper did not confirm installation; inspect receipt before retrying')
    for field in ('commit', 'sha256', 'buildId'):
        need(receipt.get(field) == release[field], 'Unexpected helper receipt')
    need(receipt.get('status') == 'ACTIVE', 'Frontend not active')
    return receipt


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--folder', required=True, type=Path)
    args = parser.parse_args()
    print(json.dumps(install(args.folder), sort_keys=True))
