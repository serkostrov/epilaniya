#!/usr/bin/env python3
"""Verify native HTTP, local password/session login and authenticated Corteza API."""
import html
import http.cookiejar
import json
from pathlib import Path
import re
import time
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
STATE = ROOT / '.runtime'
config = json.loads((STATE / 'environment.json').read_text())
base = f"http://127.0.0.1:{config['corteza_port']}"
credentials = json.loads((STATE / 'admin-credentials.json').read_text())
token = json.loads((STATE / 'admin-token.json').read_text())['access_token']
evidence = {'verified_at': time.time(), 'base_url': base, 'checks': []}
for path in ['/healthcheck', '/auth/login', '/admin/', '/compose/', '/workflow/']:
    with urllib.request.urlopen(base + path, timeout=5) as response:
        assert response.status == 200, path
        response.read()
        evidence['checks'].append({'name': path, 'http_status': response.status})

cookies = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cookies))
with opener.open(base + '/auth/login') as response:
    page = response.read().decode()
csrf = html.unescape(re.search(r'name="same-site-authenticity-token" value="([^"]+)"', page).group(1))
form = urllib.parse.urlencode({'email': credentials['email'], 'password': credentials['password'], 'same-site-authenticity-token': csrf}).encode()
request = urllib.request.Request(base + '/auth/login', data=form, headers={'Content-Type': 'application/x-www-form-urlencoded', 'Referer': base + '/auth/login'})
with opener.open(request, timeout=10) as response:
    body = response.read().decode()
    assert response.status == 200 and response.geturl().rstrip('/') == base + '/auth'
    assert credentials['email'] in body and 'name="password"' not in body
    assert any(cookie.name == 'epilaniya-corteza-session' for cookie in cookies)
evidence['checks'].append({'name': 'native_password_login_and_session', 'passed': True})

for path in ['/api/system/users/', '/api/compose/namespace/']:
    with urllib.request.urlopen(urllib.request.Request(base + path, headers={'Authorization': 'Bearer ' + token}), timeout=10) as response:
        data = json.load(response)
        assert response.status == 200 and not data.get('error'), path
        if path == '/api/system/users/':
            assert any(user.get('email') == credentials['email'] for user in data['response']['set'])
    evidence['checks'].append({'name': path, 'authenticated': True, 'passed': True})

evidence['limits'] = ['HTTP/session/API checks; browser-rendered authenticated screens are checked separately.']
(STATE / 'runtime-verification.json').write_text(json.dumps(evidence, indent=2) + '\n')
print(json.dumps({'passed': len(evidence['checks']), 'evidence_file': str(STATE / 'runtime-verification.json')}, indent=2))
