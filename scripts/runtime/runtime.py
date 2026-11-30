#!/usr/bin/env python3
"""Isolated local Corteza/PostgreSQL runtime. Never operates on another project."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
RUNTIME = ROOT / '.runtime'
SOURCE = ROOT / 'platform/corteza'
SERVER = SOURCE / 'server'
BINARY = RUNTIME / 'bin/corteza-server'
CONFIG = RUNTIME / 'environment.json'
def postgres_bin():
    """Find an installed PostgreSQL 16 toolchain without using its shared cluster."""
    if os.environ.get('EPILANIYA_PG_BIN'):
        return Path(os.environ['EPILANIYA_PG_BIN'])
    candidates = [Path('/usr/lib/postgresql/16/bin'), Path('/opt/homebrew/opt/postgresql@16/bin')]
    return next((p for p in candidates if (p / 'pg_ctl').is_file()), candidates[0])


PG_BIN = postgres_bin()
UPSTREAM_COMMIT = '3835dfc4ac8bd89381753f09042ad147a4502576'
MAC_ASSETS = {
    'go': ('go1.24.1.darwin-arm64.tar.gz', 'https://go.dev/dl/go1.24.1.darwin-arm64.tar.gz', '295581b5619acc92f5106e5bcb05c51869337eb19742fdfa6c8346c18e78ff88', 'go/'),
    'dart-sass': ('dart-sass-1.69.5-macos-arm64.tar.gz', 'https://github.com/sass/dart-sass/releases/download/1.69.5/dart-sass-1.69.5-macos-arm64.tar.gz', '17b1411fc0643abae391493365e51789bc42cb24fb9f43e9a9c98da0f00e405a', 'dart-sass/'),
    'webapp': ('corteza-webapp-2024.9.10.tar.gz', 'https://registry-1.docker.io/v2/cortezaproject/corteza-webapp/blobs/sha256:11c5f505d1ecc29d803be01fbcc3c43b5ac6296a5400a9555e1fe2b99a4d58a5', '11c5f505d1ecc29d803be01fbcc3c43b5ac6296a5400a9555e1fe2b99a4d58a5', 'usr/share/nginx/html/'),
}
LINUX_ASSETS = {
    'go': ('go1.24.1.linux-amd64.tar.gz', 'https://go.dev/dl/go1.24.1.linux-amd64.tar.gz', 'cb2396bae64183cdccf81a9a6df0aea3bce9511fc21469fb89a0c00470088073', 'go/'),
    'dart-sass': ('dart-sass-1.69.5-linux-x64.tar.gz', 'https://github.com/sass/dart-sass/releases/download/1.69.5/dart-sass-1.69.5-linux-x64.tar.gz', '42b3d7b82098432f80d057da5e7464e96e6cd8d90827a9e3a47974f39c930218', 'dart-sass/'),
    'webapp': MAC_ASSETS['webapp'],
}
PLATFORM_ASSETS = {('Darwin', 'arm64'): MAC_ASSETS, ('Linux', 'x86_64'): LINUX_ASSETS}


def private_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as out:
        json.dump(value, out, indent=2)
        out.write('\n')
    path.chmod(0o600)


def run(args, **kwargs):
    return subprocess.run([str(a) for a in args], check=True, **kwargs)


def configuration():
    if CONFIG.exists():
        return json.loads(CONFIG.read_text())
    RUNTIME.mkdir(parents=True, exist_ok=True)
    cfg = {
        'project_root': str(ROOT), 'corteza_port': 18082, 'domain_port': 18083,
        'postgres_port': 18962, 'database': 'epilaniya', 'database_user': 'epilaniya',
        'database_password': secrets.token_hex(24), 'auth_secret': secrets.token_hex(32),
        'cookie_secret': secrets.token_hex(32), 'csrf_secret': secrets.token_hex(32),
    }
    private_json(CONFIG, cfg)
    return cfg


def domain_environment_file():
    cfg = configuration()
    if not cfg.get('domain_workflow_secret'):
        cfg['domain_workflow_secret'] = secrets.token_hex(32)
        private_json(CONFIG, cfg)
    path = RUNTIME / 'domain.env'
    # The current local domain module shares the isolated application's owner role
    # because its approved transactions write Corteza records in the same database.
    values = {
        'DB_DSN': environment()['DB_DSN'],
        'CORTEZA_BASE_URL': f"http://127.0.0.1:{cfg['corteza_port']}",
        'DOMAIN_PORT': str(cfg['domain_port']),
        'DOMAIN_WORKFLOW_SECRET': cfg['domain_workflow_secret'],
        'NETWORK_HANDLE': 'epilaniya',
    }
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as output:
        for key, value in values.items():
            output.write(f'{key}={value}\n')
    path.chmod(0o600)


def environment():
    cfg = configuration()
    if cfg['project_root'] != str(ROOT):
        raise RuntimeError('Runtime belongs to a different project path; review configuration before use')
    env = os.environ.copy()
    port = cfg['corteza_port']
    env.update({
        'PATH': f"{RUNTIME / 'dart-sass'}:{env.get('PATH', '')}",
        'PGHOST': '127.0.0.1', 'PGPORT': str(cfg['postgres_port']),
        'PGUSER': cfg['database_user'], 'PGDATABASE': cfg['database'],
        'PGPASSWORD': cfg['database_password'],
        'ENVIRONMENT': 'dev', 'LOG_LEVEL': 'warn', 'SENTRY_ENABLED': 'false',
        'DB_DSN': f"postgres://{cfg['database_user']}:{cfg['database_password']}@127.0.0.1:{cfg['postgres_port']}/{cfg['database']}?sslmode=disable",
        'DB_MAX_OPEN_CONNS': '5', 'HTTP_ADDR': f'127.0.0.1:{port}', 'DOMAIN': f'127.0.0.1:{port}',
        'HTTP_API_ENABLED': 'true', 'HTTP_API_BASE_URL': '/api', 'HTTP_AUTH_ENABLED': 'true',
        'HTTP_WEBAPP_ENABLED': 'true', 'HTTP_WEBAPP_BASE_DIR': str(RUNTIME / 'webapp'),
        'HTTP_SERVER_WEB_CONSOLE_ENABLED': 'false', 'HTTP_SSL_TERMINATED': 'false',
        'AUTH_BASE_URL': f'http://127.0.0.1:{port}/auth',
        'AUTH_ASSETS_PATH': str(RUNTIME / 'auth-assets'),
        'AUTH_SESSION_COOKIE_NAME': 'epilaniya-corteza-session', 'AUTH_CSRF_COOKIE_NAME': 'epilaniya-corteza-csrf',
        'AUTH_JWT_SECRET': cfg['auth_secret'], 'AUTH_EXTERNAL_COOKIE_SECRET': cfg['cookie_secret'],
        'AUTH_CSRF_SECRET': cfg['csrf_secret'], 'CORREDOR_ENABLED': 'false',
        # Domain/worker requests introspect at userinfo from the same loopback IP.
        # Corteza's default 60/minute is too low even for ordinary local UI usage.
        'AUTH_REQUEST_RATE_LIMIT': '600',
        'STORAGE_PATH': str(RUNTIME / 'storage'), 'PROVISION_PATH': str(SERVER / 'provision/*'),
        'LOCALE_PATH': str(SOURCE / 'locale'), 'LOCALE_LANGUAGES': 'en', 'LOCALE_DEVELOPMENT_MODE': 'true',
    })
    return env


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as inp:
        for chunk in iter(lambda: inp.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def extract(archive, prefix, destination):
    destination.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive, 'r:gz') as bundle:
        for item in bundle:
            name = item.name.removeprefix('./')
            if not name.startswith(prefix):
                continue
            relative = Path(name[len(prefix):])
            if relative.is_absolute() or '..' in relative.parts or item.issym() or item.islnk():
                raise RuntimeError('Unsafe archive member')
            target = destination / relative
            if item.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif item.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                with bundle.extractfile(item) as inp, target.open('wb') as out:
                    shutil.copyfileobj(inp, out)
                target.chmod(item.mode & 0o777)


def prepare(reuse=None):
    host = (platform.system(), platform.machine())
    if host not in PLATFORM_ASSETS:
        raise RuntimeError(f'Native assets support macOS arm64 and Linux x86_64; found {host}')
    configuration()
    manifest = {}
    for name, (filename, url, expected, prefix) in PLATFORM_ASSETS[host].items():
        dest = RUNTIME / name
        if not dest.exists():
            if reuse:
                source = Path(reuse).resolve() / name
                if not source.is_dir():
                    raise RuntimeError(f'Missing reusable public asset: {source}')
                # Use independent files on both platforms; Linux may reflink when supported.
                if host[0] == 'Darwin':
                    run(['/bin/cp', '-cR', source, dest])
                else:
                    run(['/bin/cp', '-a', '--reflink=auto', source, dest])
                manifest[name] = {'method': 'independent-copy', 'source': str(source)}
            else:
                cache = RUNTIME / 'downloads'
                cache.mkdir(exist_ok=True)
                archive = cache / filename
                if not archive.exists():
                    headers = {}
                    if name == 'webapp':
                        token_url = 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:cortezaproject/corteza-webapp:pull'
                        with urllib.request.urlopen(token_url, timeout=60) as response:
                            headers['Authorization'] = 'Bearer ' + json.load(response)['token']
                    request = urllib.request.Request(url, headers=headers)
                    partial = archive.with_suffix(archive.suffix + '.partial')
                    with urllib.request.urlopen(request, timeout=120) as response, partial.open('wb') as output:
                        shutil.copyfileobj(response, output)
                    partial.replace(archive)
                if digest(archive) != expected:
                    raise RuntimeError(f'Checksum mismatch: {filename}')
                extract(archive, prefix, dest)
                manifest[name] = {'method': 'download', 'sha256': expected, 'url': url}
    go_version = run([RUNTIME / 'go/bin/go', 'version'], capture_output=True, text=True).stdout.strip()
    sass_version = run([RUNTIME / 'dart-sass/sass', '--version'], capture_output=True, text=True).stdout.strip()
    if 'go1.24.1 ' not in go_version or sass_version != '1.69.5' or not (RUNTIME / 'webapp/index.html').is_file():
        raise RuntimeError('Unexpected asset version or incomplete native webapps')
    manifest_file = RUNTIME / 'asset-manifest.json'
    previous = json.loads(manifest_file.read_text()) if manifest_file.exists() else {}
    previous.update(manifest)
    previous['go_version'] = go_version
    previous['sass_version'] = sass_version
    previous['webapp_release'] = '2024.9.10'
    previous['platform'] = list(host)
    private_json(manifest_file, previous)
    domain_environment_file()
    print('Prepared Go 1.24.1, Sass 1.69.5 and native Corteza webapps 2024.9.10')


def build():
    commit = run(['git', '-C', SOURCE, 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
    if commit != UPSTREAM_COMMIT:
        raise RuntimeError(f'Unexpected upstream revision: {commit}')
    changes = run(['git', '-C', SOURCE, 'status', '--porcelain', '--untracked-files=no'], capture_output=True, text=True).stdout
    if changes.strip():
        raise RuntimeError('Upstream working tree is modified; review changes before building')
    BINARY.parent.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env.update({'GOCACHE': str(RUNTIME / 'go-cache'), 'CGO_ENABLED': '1', 'GOTOOLCHAIN': 'local'})
    env.setdefault('GOMAXPROCS', '2')
    run([RUNTIME / 'go/bin/go', 'build', '-p', env['GOMAXPROCS'], '-mod=vendor', '-trimpath', '-ldflags',
         '-X github.com/cortezaproject/corteza/server/pkg/version.Version=2024.9.10-epilaniya.3835dfc4a',
         '-o', BINARY, './cmd/corteza'], cwd=SERVER, env=env)
    private_json(RUNTIME / 'build-manifest.json', {'upstream_commit': commit, 'binary_sha256': digest(BINARY), 'built_at': time.time()})
    print('Built isolated Corteza 2024.9.10 from the pinned upstream revision')


def port_open(port):
    with socket.socket() as sock:
        sock.settimeout(0.3)
        return sock.connect_ex(('127.0.0.1', int(port))) == 0


def pg_running():
    pidfile = RUNTIME / 'postgres/postmaster.pid'
    if not pidfile.exists():
        return False
    pid = pidfile.read_text().splitlines()[0]
    result = subprocess.run(['/bin/ps', '-p', pid, '-o', 'command='], capture_output=True, text=True)
    # pg_ctl uses kill(pid, 0), which can be denied by an agent sandbox for a
    # PostgreSQL process launched with approved shared-memory privileges.
    return result.returncode == 0 and str(RUNTIME / 'postgres') in result.stdout and 'postgres' in result.stdout


def start_db():
    cfg, env = configuration(), environment()
    domain_environment_file()
    for folder in ('socket', 'storage', 'logs'):
        (RUNTIME / folder).mkdir(exist_ok=True)
    if not (PG_BIN / 'pg_ctl').is_file():
        raise RuntimeError(f'PostgreSQL 16 is absent: {PG_BIN}')
    pg_version = run([PG_BIN / 'pg_ctl', '--version'], capture_output=True, text=True).stdout
    if ' 16.' not in pg_version:
        raise RuntimeError('This runtime requires PostgreSQL 16')
    if pg_running():
        return
    if port_open(cfg['postgres_port']):
        raise RuntimeError('Assigned PostgreSQL port is used by another process; refusing to connect')
    pgdata = RUNTIME / 'postgres'
    if not (pgdata / 'PG_VERSION').exists():
        password_file = RUNTIME / '.initdb-password'
        fd = os.open(password_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, 'w') as out:
                out.write(cfg['database_password'] + '\n')
            run([PG_BIN / 'initdb', '-D', pgdata, '-U', cfg['database_user'], '--encoding=UTF8', '--locale=C', '--auth-local=trust', '--auth-host=scram-sha-256', f'--pwfile={password_file}'], stdout=subprocess.DEVNULL, env=env)
        finally:
            password_file.unlink(missing_ok=True)
    run([PG_BIN / 'pg_ctl', '-D', pgdata, '-l', RUNTIME / 'logs/postgres.log', '-o', f"-h 127.0.0.1 -p {cfg['postgres_port']} -k {RUNTIME / 'socket'}", '-w', 'start'], env=env, stdout=subprocess.DEVNULL)
    found = run([PG_BIN / 'psql', '-d', 'postgres', '-Atc', "SELECT 1 FROM pg_database WHERE datname='epilaniya'"], env=env, capture_output=True, text=True).stdout.strip()
    if found != '1':
        run([PG_BIN / 'createdb', cfg['database']], env=env)


def server_pid():
    pidfile = RUNTIME / 'corteza.pid'
    if not pidfile.exists():
        return None
    pid = int(pidfile.read_text().strip())
    result = subprocess.run(['/bin/ps', '-p', str(pid), '-o', 'command='], capture_output=True, text=True)
    if result.returncode == 0 and str(BINARY) in result.stdout:
        return pid
    return None


def cli(args, capture=False):
    return run([BINARY, *args], cwd=SERVER, env=environment(), capture_output=capture, text=True)


def health():
    url = f"http://127.0.0.1:{configuration()['corteza_port']}/healthcheck"
    try:
        with urllib.request.urlopen(url, timeout=2) as response:
            return response.status == 200
    except Exception:
        return False


def auth_ready():
    # Healthcheck can respond before native authentication templates are ready.
    url = f"http://127.0.0.1:{configuration()['corteza_port']}/auth/login"
    try:
        with urllib.request.urlopen(url, timeout=2) as response:
            page = response.read().decode()
            return response.status == 200 and 'name="password"' in page and 'same-site-authenticity-token' in page
    except Exception:
        return False


def start():
    cfg = configuration()
    if not BINARY.is_file() or not (RUNTIME / 'webapp/index.html').is_file():
        raise RuntimeError('Run prepare and build first')
    start_db()
    if server_pid():
        print('Corteza already running in this isolated runtime')
        return
    if port_open(cfg['corteza_port']):
        raise RuntimeError('Assigned Corteza port is used by another process; refusing to connect')
    # Retain native MFA/recovery templates; only the sign-in presentation is ours.
    shutil.copytree(SERVER / 'auth/assets', RUNTIME / 'auth-assets', dirs_exist_ok=True)
    shutil.copytree(ROOT / 'config/auth', RUNTIME / 'auth-assets', dirs_exist_ok=True)
    with (RUNTIME / 'logs/corteza.log').open('ab') as logfile:
        process = subprocess.Popen([str(BINARY), 'serve-api'], cwd=SERVER, env=environment(), stdin=subprocess.DEVNULL, stdout=logfile, stderr=logfile, start_new_session=True)
    (RUNTIME / 'corteza.pid').write_text(str(process.pid) + '\n')
    for _ in range(90):
        if process.poll() is not None:
            raise RuntimeError('Corteza exited; inspect .runtime/logs/corteza.log')
        if health() and auth_ready():
            print(f"Corteza ready: http://127.0.0.1:{cfg['corteza_port']}/")
            return
        time.sleep(1)
    raise RuntimeError('Corteza did not become ready; inspect .runtime/logs/corteza.log')


def stop():
    pid = server_pid()
    if pid:
        os.kill(pid, signal.SIGTERM)
        for _ in range(40):
            if not server_pid():
                break
            time.sleep(0.25)
        if server_pid():
            raise RuntimeError('Corteza has not stopped; refusing to stop its database')
    (RUNTIME / 'corteza.pid').unlink(missing_ok=True)
    if pg_running():
        run([PG_BIN / 'pg_ctl', '-D', RUNTIME / 'postgres', 'stop', '-m', 'fast'], env=environment(), stdout=subprocess.DEVNULL)
    print('Stopped only this project Corteza and PostgreSQL')


def provision_admin():
    path = RUNTIME / 'admin-credentials.json'
    if path.exists():
        print('Local administrator credentials already exist; preserved')
        return
    credentials = {'email': 'admin@epilaniya.local', 'password': secrets.token_urlsafe(30) + 'Aa1!', 'login_url': f"http://127.0.0.1:{configuration()['corteza_port']}/auth/login"}
    result = cli(['users', 'add', credentials['email'], '--role', 'super-admin', '--password', credentials['password']], capture=True)
    if result.returncode:
        raise RuntimeError('Local admin provisioning failed')
    private_json(path, credentials)
    print('Created local administrator; credentials saved to .runtime/admin-credentials.json (0600)')


def issue_token(user, output, duration):
    path = Path(output).expanduser().resolve() if output else RUNTIME / 'admin-token.json'
    if not path.is_relative_to(RUNTIME):
        raise RuntimeError('Tokens must be stored inside this project .runtime directory')
    result = cli(['auth', 'jwt', user, '--duration', duration], capture=True)
    tokens = [line for line in (result.stdout + '\n' + result.stderr).splitlines() if line.strip().count('.') == 2 and line.strip().startswith('ey')]
    if len(tokens) != 1:
        raise RuntimeError('Token issuer returned an unexpected response; token not displayed')
    private_json(path, {'user': user, 'access_token': tokens[0].strip(), 'issued_at': time.time(), 'duration': duration})
    print(f'Issued local API token to {path.relative_to(ROOT)} (0600)')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    prep = sub.add_parser('prepare'); prep.add_argument('--reuse-assets-from')
    for name in ('build', 'start', 'stop', 'status', 'provision-admin', 'start-db'):
        sub.add_parser(name)
    command = sub.add_parser('exec'); command.add_argument('args', nargs=argparse.REMAINDER)
    token = sub.add_parser('issue-token'); token.add_argument('--user', default='admin@epilaniya.local'); token.add_argument('--output'); token.add_argument('--duration', default='24h')
    args = parser.parse_args()
    if args.command == 'prepare': prepare(args.reuse_assets_from)
    elif args.command == 'build': build()
    elif args.command == 'start': start()
    elif args.command == 'start-db': start_db()
    elif args.command == 'stop': stop()
    elif args.command == 'status': print(json.dumps({'corteza_url': f"http://127.0.0.1:{configuration()['corteza_port']}/", 'corteza_pid': server_pid(), 'corteza_healthy': health(), 'postgres_running': pg_running(), 'postgres_port': configuration()['postgres_port']}, indent=2))
    elif args.command == 'provision-admin': provision_admin()
    elif args.command == 'issue-token': issue_token(args.user, args.output, args.duration)
    elif args.command == 'exec': cli(args.args)


if __name__ == '__main__':
    try:
        main()
    except subprocess.CalledProcessError as error:
        # A command may contain generated credentials: never echo argv or stdout.
        print(f'Runtime subprocess failed with exit code {error.returncode}; inspect local runtime logs.', file=sys.stderr)
        raise SystemExit(1)
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
