#!/usr/bin/env python3
"""Build a reviewed source tree locally and use the existing frontend installer."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shlex
import shutil
import subprocess
import tarfile

from build_frontend_bundle import build_bundle, digest, safe_name

NODE_VERSION = 'v24.19.0'
HELPER = '/usr/local/sbin/epilaniya-frontend-release'
LINUX_PACKAGES = {'sharp-linux-x64', 'sharp-libvips-linux-x64'}
ROOT = Path(__file__).resolve().parents[2]


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def git(*args):
    return subprocess.check_output(['git', *args], cwd=ROOT, text=True).strip()


def write_json(file, data):
    Path(file).write_text(json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + '\n')


def read_manifest(archive):
    with tarfile.open(archive, 'r:gz') as source:
        entry = source.getmember('manifest.json')
        require(entry.isfile() and entry.size <= 16 * 1024**2, 'Invalid frontend manifest')
        return json.load(source.extractfile(entry))


def add_linux_sharp(reference, expected_sha, target, lock):
    require(reference and expected_sha, 'Mac build requires a verified Linux reference archive and its SHA-256')
    require(digest(reference) == expected_sha, 'Linux reference archive SHA-256 differs')
    manifest = read_manifest(reference)
    require(manifest.get('frontendLockSha256') == digest(lock),
            'Frontend lock differs from the reference; build natively on Linux x64')
    img = target / 'node_modules/@img'
    installed = set()
    with tarfile.open(reference, 'r:gz') as source:
        for name, meta in manifest['files'].items():
            parts = PurePosixPath(name).parts
            if len(parts) < 4 or parts[:2] != ('node_modules', '@img') or parts[2] not in LINUX_PACKAGES:
                continue
            safe_name(name)
            entry = source.getmember(name)
            require(entry.isfile() and entry.size == meta['size'], 'Invalid Linux reference entry')
            contents = source.extractfile(entry).read()
            require(sha256(contents).hexdigest() == meta['sha256'], 'Linux reference entry SHA-256 differs')
            path = target / name
            path.parent.mkdir(parents=True, exist_ok=True)
            require(path.resolve().is_relative_to(target.resolve()), 'Native dependency path escapes standalone')
            path.write_bytes(contents)
            path.chmod(meta['mode'])
            installed.add(parts[2])
    require(installed == LINUX_PACKAGES, 'Linux reference lacks the locked Sharp dependencies')
    for folder in img.glob('*-darwin-*'):
        require(folder.is_dir() and not folder.is_symlink(), 'Unexpected Darwin dependency link')
        shutil.rmtree(folder)


def build(args):
    require(ROOT == Path(git('rev-parse', '--show-toplevel')), 'Run from the source clone')
    require(git('rev-parse', 'HEAD') == args.commit, 'HEAD differs from the reviewed commit')
    require(not git('status', '--porcelain', '--untracked-files=all'), 'Build in a clean isolated checkout')
    require(not args.archive.exists() and not args.receipt.exists(), 'Choose new output paths')
    node = args.node.resolve()
    require(subprocess.check_output([node, '--version'], text=True).strip() == NODE_VERSION,
            f'Build requires Node {NODE_VERSION}')
    env = {**os.environ, 'PATH': str(node.parent) + os.pathsep + os.environ['PATH'], 'NEXT_TELEMETRY_DISABLED': '1'}
    for key in ('FRONTEND_SESSION_SECRET', 'FRONTEND_SESSION_DATABASE_URL', 'CORTEZA_CLIENT_SECRET'):
        env.pop(key, None)
    frontend = ROOT / 'frontend'
    if platform.system() == 'Darwin':
        require(args.linux_reference and args.reference_sha, 'Provide the previously verified Linux package and digest')
        require(digest(args.linux_reference) == args.reference_sha and
                read_manifest(args.linux_reference).get('frontendLockSha256') == digest(frontend / 'package-lock.json'),
                'Linux package or frontend lock differs; build natively on Linux x64')
    else:
        require(platform.system() == 'Linux' and platform.machine() == 'x86_64' and
                platform.libc_ver()[0] == 'glibc', 'Build on macOS or native Linux x64 glibc')
    subprocess.run(['npm', 'ci'], cwd=frontend, env=env, check=True)
    subprocess.run(['npm', 'run', 'build', '--', '--webpack'], cwd=frontend, env=env, check=True)
    subprocess.run(['npm', 'run', 'typecheck'], cwd=frontend, env=env, check=True)
    target = frontend / '.next-build/standalone'
    if platform.system() == 'Darwin':
        add_linux_sharp(args.linux_reference, args.reference_sha, target, frontend / 'package-lock.json')
    native_files = list(target.rglob('*.node'))
    require(native_files and all('linux-x64' in file.relative_to(target).as_posix() and
                file.read_bytes()[:4] == b'\x7fELF' for file in native_files),
            'Standalone has missing or non-Linux native dependencies')
    unexpected = git('diff', '--name-only').splitlines()
    require(all(path in ('frontend/next-env.d.ts', 'frontend/tsconfig.json') for path in unexpected),
            'Tracked application source changed during the build')
    tree = git('rev-parse', 'HEAD^{tree}')
    receipt = {**build_bundle(ROOT, args.archive, args.commit, tree, NODE_VERSION), 'tree': tree}
    write_json(args.receipt, receipt)
    return receipt


def ssh(args, command, body=None, timeout=130):
    ssh_args = ['ssh', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3']
    if args.identity:
        ssh_args.extend(['-o', 'IdentitiesOnly=yes', '-i', str(args.identity)])
    require(re.fullmatch(r'[A-Za-z0-9_.@-]+', args.host) and not args.host.startswith('-'), 'Invalid SSH target')
    result = subprocess.check_output([*ssh_args, args.host, command], input=body, timeout=timeout)
    return json.loads(result)


def server_status(args):
    return ssh(args, HELPER, b'{"action":"status"}\n', timeout=45)


def checked_package(args):
    receipt = json.loads(args.receipt.read_text())
    archive = args.archive
    require(receipt['size'] == archive.stat().st_size and receipt['sha256'] == digest(archive),
            'Archive does not match the build receipt')
    manifest = read_manifest(archive)
    require(all(receipt[field] == manifest[field] for field in ('commit', 'tree', 'buildId')),
            'Archive manifest does not match the reviewed build')
    return receipt


def smoke(args):
    receipt = checked_package(args)
    remote_source = Path(__file__).with_name('smoke_frontend_linux.py').read_text()
    command = shlex.join(['python3', '-c', remote_source, receipt['commit'], receipt['sha256'], receipt['buildId'],
                          args.feature_marker or ''])
    evidence = ssh(args, command, args.archive.read_bytes())
    require(evidence.get('sha256') == receipt['sha256'] and evidence.get('buildId') == receipt['buildId'],
            'Unverified Linux smoke response')
    write_json(args.evidence, evidence)
    return evidence


def install(args):
    receipt = checked_package(args)
    reviewed = git('rev-parse', 'refs/remotes/origin/main')
    require(receipt['commit'] == reviewed, 'Fetch origin/main and build the exact reviewed main commit')
    evidence = json.loads(args.evidence.read_text())
    require(all(evidence.get(field) == receipt[field] for field in ('sha256', 'commit', 'buildId')) and
            evidence.get('sharp') == 'ok' and evidence.get('login') == 200 and evidence.get('anonymousApi') == 401,
            'Missing Linux smoke for these exact bytes')
    current = server_status(args)
    require(current.get('status') == 'ACTIVE' and current.get('commit') == args.expected_current,
            'Serving frontend changed; examine the status and review the current release first')
    if current.get('sha256') == receipt['sha256']:
        return current
    header = {'action': 'install', 'injectFailure': False, **{key: receipt[key] for key in ('commit', 'sha256', 'size')}}
    outcome = ssh(args, HELPER, json.dumps(header).encode() + b'\n' + args.archive.read_bytes(), timeout=180)
    write_json(args.install_receipt, outcome)
    status = server_status(args)
    require(outcome.get('status') == status.get('status') == 'ACTIVE' and
            all(status.get(field) == outcome.get(field) == receipt[field] for field in ('commit', 'buildId', 'sha256')),
            'Installer receipt and serving status differ; check the journal before retrying')
    return status


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest='action', required=True)
    builder = commands.add_parser('build')
    builder.add_argument('--commit', required=True)
    builder.add_argument('--node', type=Path, required=True)
    builder.add_argument('--linux-reference', type=Path)
    builder.add_argument('--reference-sha')
    for action in ('status', 'smoke', 'install', 'rollback', 'recover'):
        command = commands.add_parser(action)
        command.add_argument('--host', required=True)
        command.add_argument('--identity', type=Path)
    for action in ('build', 'smoke', 'install'):
        commands.choices[action].add_argument('--archive', type=Path, required=True)
        commands.choices[action].add_argument('--receipt', type=Path, required=True)
    for action in ('smoke', 'install'):
        commands.choices[action].add_argument('--evidence', type=Path, required=True)
    commands.choices['smoke'].add_argument('--feature-marker')
    commands.choices['install'].add_argument('--expected-current', required=True)
    commands.choices['install'].add_argument('--install-receipt', type=Path, required=True)
    args = parser.parse_args()
    try:
        action = {'build': build, 'status': server_status, 'smoke': smoke, 'install': install}.get(args.action)
        result = action(args) if action else ssh(args, HELPER, json.dumps({'action': args.action}).encode() + b'\n')
        print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
