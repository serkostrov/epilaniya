#!/usr/bin/env python3
"""Root-owned, frontend-only SSH forced-command installer; stdout is one receipt.

Configuration is /etc/epilaniya/frontend-release.json. An optional absolute
`launcher` overrides frontend_launch.mjs next to this installed helper.
No repository code is executed as root, no backend restart or migration occurs.
"""
import base64
import contextlib
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path, PurePosixPath
import re
import signal
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

CONFIG = Path('/etc/epilaniya/frontend-release.json')
SYSTEMD_ROOT = Path('/etc/systemd/system')
OWNER_UID = 0
MAX_ARCHIVE = 512 * 1024**2
MAX_EXPANDED = 2 * 1024**3
MAX_ENTRIES = 100000
FORMAT = 'epilaniya-frontend-release-v1'


class Hold(RuntimeError):
    pass


def need(condition, message):
    if not condition:
        raise Hold(message)


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        need(key not in result, 'Duplicate JSON key')
        result[key] = value
    return result


def read_json(data):
    return json.loads(data, object_pairs_hook=unique_object)


def sha(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def trusted(path, directory=False):
    info = Path(path).lstat()
    need((stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)) and
         info.st_uid == OWNER_UID and not info.st_mode & 0o022, 'Unsafe root-owned path')


def trusted_ancestors(path):
    for parent in Path(path).parents:
        info = parent.lstat()
        need(stat.S_ISDIR(info.st_mode) and info.st_uid in (0, OWNER_UID) and
             (not info.st_mode & 0o022 or (info.st_mode & stat.S_ISVTX and info.st_uid == 0)),
             'Unsafe ancestor of root-controlled path')


def absolute(value):
    need(isinstance(value, str) and value.startswith('/') and
         not any(ord(char) < 32 or ord(char) == 127 for char in value), 'Invalid absolute path')
    path = Path(value)
    need('..' not in path.parts, 'Parent path is forbidden')
    return path


def fsyncdir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_bytes(path, data, mode=0o600):
    fd, name = tempfile.mkstemp(prefix='.release-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as output:
            os.fchmod(output.fileno(), mode)
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.replace(name, path)
        fsyncdir(path.parent)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def atomic_link(path, target):
    if target is None:
        if path.is_symlink():
            path.unlink()
            fsyncdir(path.parent)
        else:
            need(not path.exists(), 'Unexpected non-link path')
        return
    fd, temporary = tempfile.mkstemp(prefix='.link-', dir=path.parent)
    os.close(fd)
    os.unlink(temporary)
    try:
        os.symlink(target, temporary)
        os.replace(temporary, path)
        fsyncdir(path.parent)
    finally:
        if os.path.lexists(temporary):
            os.unlink(temporary)


def fingerprint(path):
    """Hash runtime files; Next cache has a stable exclusion marker.

    Only a build root's cache or app-root .next[-build]/cache is excluded.
    Artifact extraction and manifest verification never use this exclusion.
    """
    root = Path(path)
    h = hashlib.sha256()
    def visit(current, name):
        h.update(name.encode() + b'\0')
        try:
            info = current.lstat()
        except FileNotFoundError:
            h.update(b'MISSING'); return
        h.update(f'{stat.S_IMODE(info.st_mode)}:{info.st_uid}:{info.st_gid}'.encode() + b'\0')
        if stat.S_ISLNK(info.st_mode):
            h.update(b'L' + os.readlink(current).encode())
        elif stat.S_ISDIR(info.st_mode):
            h.update(b'D')
            runtime_build = ((name == '.' and root.name in ('.next-build', '.next')) or
                             name in ('./.next-build', './.next'))
            for child in sorted(current.iterdir()):
                if runtime_build and child.name == 'cache':
                    continue
                visit(child, name + '/' + child.name)
            if runtime_build:
                # Include this even when cache does not exist yet.
                h.update((name + '/cache').encode() + b'\0RUNTIME_CACHE_EXCLUDED\0')
        elif stat.S_ISREG(info.st_mode):
            h.update(b'F' + bytes.fromhex(sha(current)))
        else:
            raise Hold('Special protected file')
    visit(root, '.')
    return h.hexdigest()


def safe_path(name):
    need(isinstance(name, str) and name and not name.startswith('/') and '\\' not in name and
         all(ord(char) >= 32 and ord(char) != 127 for char in name) and
         all(part not in ('', '.', '..') for part in name.split('/')), 'Unsafe archive path')
    parts = PurePosixPath(name).parts
    for part in parts:
        lower = part.lower()
        need(not (lower.startswith('.env') or lower.endswith(('.env', '.pem', '.key')) or
                  lower in ('.runtime', '.git', 'id_rsa', 'id_ed25519', 'credentials.json')),
             'Environment/private file forbidden')
    if 'node_modules' not in parts and '.next-build' not in parts:
        need(not {part.lower() for part in parts}.intersection(
            {'config', 'generated', 'registry', 'data', 'backups'}), 'Project config/data forbidden')
    return parts


class Installer:
    def __init__(self, config_path=CONFIG):
        self.config_path = Path(config_path)
        trusted(self.config_path)
        trusted_ancestors(self.config_path)
        need(stat.S_IMODE(self.config_path.stat().st_mode) == 0o644, 'Release config must be mode 0644')
        self.config = read_json(self.config_path.read_bytes())
        config = self.config
        for key in ('unit', 'domainUnit'):
            need(re.fullmatch(r'[A-Za-z0-9_-]+\.service', config[key]) is not None, 'Invalid unit')
        need(config['unit'] != config['domainUnit'], 'Units must differ')
        self.root = absolute(config['releaseRoot'])
        trusted(self.root, directory=True)
        trusted_ancestors(self.root)
        need(stat.S_IMODE(self.root.stat().st_mode) == 0o755, 'Release root must be mode 0755')
        need(self.root.resolve() == self.root, 'Symlinked release root forbidden')
        self.node = absolute(config['node'])
        self.launcher = absolute(config.get('launcher', str(Path(__file__).with_name('frontend_launch.mjs').resolve())))
        trusted(self.launcher)
        trusted_ancestors(self.launcher)
        need(type(config['port']) is int and 1 <= config['port'] <= 65535, 'Invalid port')
        need(type(config['reserveBytes']) is int and config['reserveBytes'] >= 512 * 1024**2,
             'Reserve must be at least 512 MiB')
        for key in ('environmentFiles', 'protectedPaths'):
            need(isinstance(config[key], list), 'Invalid path list')
            for value in config[key]:
                absolute(value)
        self.current = self.root / 'current'
        self.previous = self.root / 'previous'
        self.journal = self.root / 'journal.json'
        self.dropin = SYSTEMD_ROOT / (config['unit'] + '.d') / '95-cicd.conf'
        def quote(value):
            return '"' + str(value).replace('%', '%%').replace('\\', '\\\\').replace('"', '\\"') + '"'
        self.wanted_dropin = ('# epilaniya frontend release v1\n[Service]\nExecStart=\nExecStart=' +
                              ' '.join(quote(path) for path in (self.node, self.launcher, self.config_path)) + '\n').encode()

    @contextlib.contextmanager
    def locked(self):
        fd = os.open(self.root / '.release.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            info = os.fstat(fd)
            need(stat.S_ISREG(info.st_mode) and info.st_uid == OWNER_UID and
                 stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1, 'Unsafe release lock')
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise Hold('Release busy') from error
            yield
        finally:
            os.close(fd)

    def systemctl(self, *args):
        result = subprocess.run(['systemctl', *args], capture_output=True, text=True, timeout=45)
        need(result.returncode == 0, 'systemctl failed')
        return result.stdout

    def pid(self, unit):
        values = dict(line.split('=', 1) for line in self.systemctl(
            'show', unit, '--property=ActiveState,MainPID,User').splitlines() if '=' in line)
        need(values.get('ActiveState') == 'active' and int(values.get('MainPID', '0')) > 1,
             'Service is not active')
        if unit == self.config['unit']:
            need(values.get('User') not in (None, '', 'root', '0'), 'Frontend must run as an app user')
        return int(values['MainPID'])

    def health(self):
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            try:
                self.pid(self.config['unit'])
                for path, expected in (('/login?error=configuration', 200),
                    ('/api/domain/v1/clients/1/visit-history?networkId=1', 401)):
                    connection = http.client.HTTPConnection('127.0.0.1', self.config['port'], timeout=3)
                    try:
                        connection.request('GET', path)
                        response = connection.getresponse()
                        response.read(65536)
                        need(response.status == expected, 'Frontend HTTP health failed')
                    finally:
                        connection.close()
                return
            except (Hold, OSError, http.client.HTTPException):
                time.sleep(1)
        raise Hold('Frontend health timeout')

    def snapshot(self):
        paths = set(self.config['protectedPaths'] + self.config['environmentFiles'] +
                    [str(self.config_path), str(self.launcher)])
        return {'domainPid': self.pid(self.config['domainUnit']),
                'protected': {path: fingerprint(path) for path in sorted(paths)}}

    def unchanged(self, expected):
        need(self.snapshot() == expected, 'Protected configuration or domain PID drift')

    def link(self, path):
        if not os.path.lexists(path):
            return None
        need(path.is_symlink() and path.lstat().st_uid == OWNER_UID, 'Unexpected current/previous path')
        target = absolute(os.readlink(path))
        need(self.root in target.parents and target.resolve(strict=True) == target and target.is_dir(),
             'Link target outside release root')
        trusted(target, directory=True)
        return str(target)

    def dropin_bytes(self):
        if not os.path.lexists(self.dropin):
            return None
        trusted(self.dropin)
        return self.dropin.read_bytes()

    def load(self):
        if not os.path.lexists(self.journal):
            return None
        trusted(self.journal)
        result = read_json(self.journal.read_bytes())
        need(result.get('format') == FORMAT, 'Unknown journal')
        return result

    def save(self, state, phase):
        state['phase'] = phase
        atomic_bytes(self.journal, (json.dumps(state, sort_keys=True) + '\n').encode())

    def space(self):
        need(shutil.disk_usage(self.root).free >= self.config['reserveBytes'], 'Free-space reserve exhausted')

    def stage(self, stream, header):
        self.space()
        stage = Path(tempfile.mkdtemp(prefix='release-' + header['commit'][:12] + '-', dir=self.root))
        try:
            return self.unpack(stream, header, stage)
        except BaseException as error:
            try:
                atomic_bytes(stage / 'FAILED.json', json.dumps({
                    'status': 'FAILED_STAGE', 'commit': header['commit'],
                    'error': str(error) if isinstance(error, Hold) else type(error).__name__}).encode())
            except OSError:
                pass  # Keep the original failure and incomplete stage even if the disk is full.
            raise

    def unpack(self, stream, header, stage):
        archive_path = stage / 'bundle.tar.gz'
        app = stage / 'app'
        app.mkdir(mode=0o755)
        h = hashlib.sha256()
        with archive_path.open('xb') as output:
            remaining = header['size']
            while remaining:
                self.space()
                chunk = stream.read(min(1024 * 1024, remaining))
                need(chunk, 'Truncated archive')
                output.write(chunk); h.update(chunk); remaining -= len(chunk)
            output.flush(); os.fsync(output.fileno())
        need(stream.read(1) == b'', 'Trailing archive bytes')
        need(h.hexdigest() == header['sha256'], 'Archive SHA mismatch')
        files = {}; seen = set(); total = 0; manifest = None
        with tarfile.open(archive_path, mode='r:*') as archive:
            for entry in archive:
                name = entry.name.rstrip('/') if entry.isdir() else entry.name
                parts = safe_path(name)
                need(name not in seen and len(seen) < MAX_ENTRIES, 'Duplicate/excess archive entries')
                seen.add(name)
                need((entry.isfile() or entry.isdir()) and not entry.sparse,
                     'Links/special/sparse archive entry forbidden')
                need(entry.mode in (0o644, 0o755), 'Unsafe archive permissions')
                target = app.joinpath(*parts)
                self.space()
                if entry.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                total += entry.size
                need(0 <= entry.size <= 256 * 1024**2 and total <= MAX_EXPANDED, 'Expanded archive too large')
                need(name != 'manifest.json' or entry.size <= 16 * 1024**2, 'Manifest too large')
                target.parent.mkdir(parents=True, exist_ok=True)
                fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, entry.mode)
                digest = hashlib.sha256(); copied = 0
                with os.fdopen(fd, 'wb') as output:
                    source = archive.extractfile(entry)
                    need(source is not None, 'Missing archive data')
                    while True:
                        self.space()
                        chunk = source.read(1024 * 1024)
                        if not chunk: break
                        output.write(chunk); digest.update(chunk); copied += len(chunk)
                    output.flush(); os.fsync(output.fileno())
                need(copied == entry.size, 'Truncated tar member')
                os.chmod(target, entry.mode)
                if name == 'manifest.json':
                    manifest = read_json(target.read_bytes())
                else:
                    files[name] = {'sha256': digest.hexdigest(), 'size': copied, 'mode': entry.mode}
        need(isinstance(manifest, dict) and manifest.get('format') == FORMAT, 'Missing/invalid manifest')
        need(isinstance(manifest.get('files'), dict), 'Invalid manifest files')
        for metadata in manifest['files'].values():
            need(isinstance(metadata, dict) and set(metadata) == {'sha256', 'size', 'mode'} and
                 type(metadata['size']) is int and type(metadata['mode']) is int and
                 isinstance(metadata['sha256'], str), 'Invalid manifest file metadata')
        need(manifest.get('files') == files and manifest.get('commit') == header['commit'],
             'Manifest file/commit mismatch')
        need(manifest.get('serverPath') == 'server.js' and manifest.get('distDir') == '.next-build' and
             manifest.get('nodeVersion') == 'v24.19.0', 'Unsupported standalone layout')
        for key, pattern in (('tree', '[0-9a-f]{40}'), ('rootLockSha256', '[0-9a-f]{64}'),
                             ('frontendLockSha256', '[0-9a-f]{64}'), ('buildId', '[A-Za-z0-9_-]{1,200}')):
            need(isinstance(manifest.get(key), str) and re.fullmatch(pattern, manifest[key]), 'Invalid manifest metadata')
        need({'server.js', 'BUILD_ID', '.next-build/BUILD_ID'} <= files.keys(), 'Required release file missing')
        for name in ('BUILD_ID', '.next-build/BUILD_ID'):
            need((app / name).read_text().strip() == manifest['buildId'], 'BUILD_ID mismatch')
        for base, _, _ in os.walk(app, topdown=False):
            os.chmod(base, 0o755); fsyncdir(base)
        archive_path.unlink()  # Only this invocation's fully verified input archive.
        signal.alarm(0)
        os.chmod(stage, 0o755); fsyncdir(stage); fsyncdir(self.root)
        return str(app), manifest

    def write_dropin(self, contents):
        if contents is None:
            if os.path.lexists(self.dropin):
                need(self.dropin_bytes() == self.wanted_dropin, 'Unknown dropin drift')
                self.dropin.unlink(); fsyncdir(self.dropin.parent)
        else:
            if not self.dropin.parent.exists():
                self.dropin.parent.mkdir(mode=0o755)
                fsyncdir(self.dropin.parent.parent)
            trusted(self.dropin.parent, directory=True)
            atomic_bytes(self.dropin, contents, 0o644)
        self.systemctl('daemon-reload')

    def restore(self, state):
        need(state['phase'] in ('PREPARED', 'SWITCHING', 'ACTIVE', 'RESTORED'), 'Unrecoverable journal phase')
        self.unchanged(state['baseline'])
        need(self.link(self.current) in (state['oldTarget'], state['newTarget']), 'Unknown current topology')
        need(self.link(self.previous) in (state['oldPrevious'], state['oldTarget']), 'Unknown previous topology')
        old_dropin = base64.b64decode(state['oldDropin']) if state['oldDropin'] is not None else None
        need(self.dropin_bytes() in (old_dropin, self.wanted_dropin), 'Unknown dropin topology')
        if state['oldTarget'] is not None:
            need(fingerprint(state['oldTarget']) == state['oldTargetHash'], 'Previous frontend drift')
        self.save(state, 'SWITCHING')
        atomic_link(self.current, state['oldTarget'])
        atomic_link(self.previous, state['oldPrevious'])
        self.write_dropin(old_dropin)
        self.systemctl('restart', self.config['unit'])
        self.health(); self.unchanged(state['baseline'])
        self.save(state, 'RESTORED')
        return {'status': 'RESTORED', 'commit': state['commit'], 'sha256': state['sha256'],
                'buildId': state.get('oldBuildId', 'legacy')}

    def install(self, stream, header):
        prior = self.load()
        need(prior is None or prior['phase'] in ('ACTIVE', 'RESTORED'), 'Explicit recover required')
        old = self.link(self.current)
        old_previous = self.link(self.previous)
        old_dropin = self.dropin_bytes()
        need(old_dropin is None or old_dropin == self.wanted_dropin, 'Existing unmanaged dropin')
        if old is None:
            need(old_dropin is None, 'Managed dropin without current target')
        else:
            need(prior is not None and old == (prior['newTarget'] if prior['phase'] == 'ACTIVE' else prior['oldTarget']),
                 'Unknown current release')
        baseline = self.snapshot()
        self.health()
        old_hash = fingerprint(old) if old else None
        new, manifest = self.stage(stream, header)
        self.unchanged(baseline)
        need(self.link(self.current) == old and self.link(self.previous) == old_previous and
             self.dropin_bytes() == old_dropin, 'Frontend state changed during staging')
        need(old is None or fingerprint(old) == old_hash, 'Previous frontend changed during staging')
        state = {'format': FORMAT, 'phase': 'PREPARED', 'commit': header['commit'],
                 'sha256': header['sha256'], 'buildId': manifest['buildId'], 'newTarget': new,
                 'oldTarget': old, 'oldTargetHash': old_hash, 'oldPrevious': old_previous,
                 'oldDropin': base64.b64encode(old_dropin).decode() if old_dropin is not None else None,
                 'oldBuildId': (Path(old) / 'BUILD_ID').read_text().strip() if old else 'legacy',
                 'baseline': baseline}
        self.save(state, 'PREPARED')
        try:
            self.unchanged(baseline)
            self.space()
            self.save(state, 'SWITCHING')
            atomic_link(self.previous, old)
            atomic_link(self.current, new)
            self.write_dropin(self.wanted_dropin)
            self.systemctl('restart', self.config['unit'])
            self.health(); self.unchanged(baseline)
            if header['injectFailure']:
                raise Hold('Injected failure after candidate health')
            self.save(state, 'ACTIVE')
            return {'status': 'ACTIVE', 'commit': state['commit'], 'sha256': state['sha256'],
                    'buildId': state['buildId']}, 0
        except Exception:
            return self.restore(state), 1

    def execute(self, header, stream):
        need(isinstance(header, dict), 'Invalid header')
        action = header.get('action')
        with self.locked():
            if action == 'install':
                need(set(header) == {'action', 'commit', 'sha256', 'size', 'injectFailure'}, 'Invalid install header')
                need(isinstance(header['commit'], str) and re.fullmatch('[0-9a-f]{40}', header['commit']), 'Invalid commit')
                need(isinstance(header['sha256'], str) and re.fullmatch('[0-9a-f]{64}', header['sha256']), 'Invalid archive SHA')
                need(type(header['size']) is int and 0 < header['size'] <= MAX_ARCHIVE and
                     type(header['injectFailure']) is bool, 'Invalid archive size/failure flag')
                return self.install(stream, header)
            need(set(header) == {'action'} and action in ('status', 'recover', 'rollback'), 'Unknown action')
            need(stream.read(1) == b'', 'Unexpected action payload')
            signal.alarm(0)  # Keep the input deadline until EOF, including status/recovery.
            state = self.load()
            need(state is not None, 'No release journal')
            if action == 'status':
                drift = None
                if state['phase'] == 'ACTIVE':
                    need(self.link(self.current) == state['newTarget'] and
                         self.dropin_bytes() == self.wanted_dropin, 'Active frontend drift')
                    self.health()
                    # A later backend release is not a failed frontend install.
                    # Report it explicitly; restore() still requires the original
                    # baseline so an incompatible rollback is never authorized.
                    current = self.snapshot()
                    baseline = state['baseline']
                    drift = {
                        'domainRestarted': current['domainPid'] != baseline['domainPid'],
                        'changedPaths': sorted(path for path in
                            set(current['protected']) | set(baseline['protected'])
                            if current['protected'].get(path) != baseline['protected'].get(path)),
                    }
                return {'status': state['phase'], 'commit': state['commit'], 'sha256': state['sha256'],
                        'buildId': state['oldBuildId'] if state['phase'] == 'RESTORED' else state['buildId'],
                        'baselineDrift': drift}, 0
            need((action == 'recover' and state['phase'] in ('PREPARED', 'SWITCHING')) or
                 (action == 'rollback' and state['phase'] == 'ACTIVE'), 'Action/journal phase mismatch')
            return self.restore(state), 0


def main():
    try:
        need(os.geteuid() == 0 and len(sys.argv) == 1, 'Root forced command without arguments required')
        trusted(Path(__file__))
        trusted_ancestors(Path(__file__))
        def input_timeout(signum, frame):
            raise Hold('Input/staging timeout')
        signal.signal(signal.SIGALRM, input_timeout)
        signal.alarm(120)
        line = sys.stdin.buffer.readline(8193)
        need(len(line) <= 8192 and line.endswith(b'\n'), 'Missing/oversized header')
        header = read_json(line)
        receipt, code = Installer().execute(header, sys.stdin.buffer)
    except Exception as error:
        receipt = {'status': 'HOLD', 'error': str(error) if isinstance(error, Hold) else type(error).__name__}
        code = 1
    finally:
        signal.alarm(0)
    print(json.dumps(receipt, sort_keys=True), flush=True)
    return code


if __name__ == '__main__':
    sys.exit(main())
