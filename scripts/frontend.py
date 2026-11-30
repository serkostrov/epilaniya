#!/usr/bin/env python3
"""Provision this project's OAuth client and run its isolated React application."""
import argparse, json, os, secrets, subprocess, sys
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts/config'))
from common import api, config

ENV_PATH = ROOT / '.runtime/frontend.env'

def prepare():
    origin = os.environ.get('FRONTEND_ORIGIN', 'http://127.0.0.1:18084').rstrip('/')
    cfg = config()
    clients = api('/system/auth/clients/?handle=epilaniya-react').get('set', [])
    payload = {'handle': 'epilaniya-react', 'meta': {'name': 'Эпилания — рабочее пространство', 'description': 'Isolated React application'}, 'validGrant': 'authorization_code', 'redirectURI': origin + '/auth/callback', 'scope': 'profile api', 'trusted': True, 'enabled': True, 'security': {}}
    if clients:
        if clients[0].get('updatedAt'):
            payload['updatedAt'] = clients[0]['updatedAt']
        client = api('/system/auth/clients/' + clients[0]['authClientID'], 'PUT', payload)
    else:
        client = api('/system/auth/clients/', 'POST', payload)
    exposed = api('/system/auth/clients/' + client['authClientID'] + '/secret')
    secret = exposed.get('secret') if isinstance(exposed, dict) else exposed
    if not secret: raise RuntimeError('OAuth client secret missing')
    previous = {}
    if ENV_PATH.exists():
        for line in ENV_PATH.read_text().splitlines():
            if '=' in line:
                k, v = line.split('=', 1); previous[k] = v
    values = {'FRONTEND_ORIGIN': origin, 'CORTEZA_BASE_URL': 'http://127.0.0.1:' + str(cfg['corteza_port']), 'DOMAIN_BASE_URL': 'http://127.0.0.1:18083', 'CORTEZA_CLIENT_ID': client['authClientID'], 'CORTEZA_CLIENT_SECRET': secret, 'FRONTEND_SESSION_SECRET': previous.get('FRONTEND_SESSION_SECRET') or secrets.token_hex(32)}
    public_auth = os.environ.get('CORTEZA_PUBLIC_AUTH_URL') or previous.get('CORTEZA_PUBLIC_AUTH_URL')
    if public_auth:
        values['CORTEZA_PUBLIC_AUTH_URL'] = public_auth.rstrip('/')
    ENV_PATH.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(ENV_PATH, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as out:
        for k, v in values.items(): out.write(k + '=' + str(v) + '\n')
    os.chmod(ENV_PATH, 0o600)
    print('Frontend OAuth configured for ' + origin + '; credentials saved privately')

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['prepare', 'dev', 'start', 'storybook'])
    args = parser.parse_args()
    if args.command == 'prepare': return prepare()
    if args.command != 'storybook' and not ENV_PATH.exists(): raise RuntimeError('Run python3 scripts/frontend.py prepare first')
    subprocess.run(['npm', 'run', args.command], cwd=ROOT/'frontend', check=True)

if __name__ == '__main__': main()
