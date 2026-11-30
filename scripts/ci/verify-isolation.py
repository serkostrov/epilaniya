#!/usr/bin/env python3
"""Fail closed unless seed and domain target this disposable runner."""
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

root = Path(__file__).resolve().parents[2]
runtime = root / '.runtime'
cfg = json.loads((runtime / 'environment.json').read_text())
values = dict(line.split('=', 1) for line in (runtime / 'domain.env').read_text().splitlines() if '=' in line)
dsn = urlsplit(values['DB_DSN'])
if (os.environ.get('GITHUB_ACTIONS') != 'true'
    or Path(os.environ['GITHUB_WORKSPACE']).resolve() != root
    or Path(cfg['project_root']).resolve() != root
    or Path(os.environ['EPILANIYA_REGISTRY']).resolve().parent != Path(os.environ['RUNNER_TEMP']).resolve()
    or any(key in os.environ for key in ('DB_DSN', 'CORTEZA_BASE_URL', 'EPILANIYA_RUNTIME_ROOT', 'DOMAIN_BASE_URL', 'DOMAIN_PORT', 'FRONTEND_ORIGIN', 'CORTEZA_PUBLIC_AUTH_URL', 'CORTEZA_CLIENT_ID', 'CORTEZA_CLIENT_SECRET', 'FRONTEND_SESSION_SECRET'))
    or dsn.hostname != '127.0.0.1'
    or dsn.port != int(cfg['postgres_port'])
    or dsn.username != cfg['database_user'] or dsn.password != cfg['database_password']
    or dsn.path != '/' + cfg['database']
    or values['CORTEZA_BASE_URL'] != f"http://127.0.0.1:{cfg['corteza_port']}"
    or cfg['corteza_port'] != 18082 or cfg['domain_port'] != 18083
    or (runtime / 'ci-fixture.json').exists()):
    raise SystemExit('Synthetic seed requires a new isolated loopback runtime')
sys.path.insert(0, str(root))
sys.path.insert(0, str(root / 'scripts/config'))
from common import query
from scripts.runtime.runtime import health, pg_running, port_open, server_pid

if not pg_running() or not server_pid() or not health() or port_open(18083) or port_open(18084):
    raise SystemExit('Runtime processes or frontend/domain ports are not isolated')
state = json.loads(query("SELECT json_build_object('data', current_setting('data_directory'), "
                         "'socket', current_setting('unix_socket_directories'), "
                         "'listen', current_setting('listen_addresses'), "
                         "'address', host(inet_server_addr()), 'port', inet_server_port(), "
                         "'database', current_database(), 'user', current_user)"))
if (Path(state['data']).resolve() != (runtime / 'postgres').resolve()
    or Path(state['socket']).resolve() != (runtime / 'socket').resolve()
    or state['listen'] != '127.0.0.1' or state['address'] != '127.0.0.1'
    or state['port'] != int(cfg['postgres_port']) or state['database'] != cfg['database']
    or state['user'] != cfg['database_user']):
    raise SystemExit('PostgreSQL readback does not match the disposable runtime')
print('Synthetic seed target verified as the disposable loopback runtime')
