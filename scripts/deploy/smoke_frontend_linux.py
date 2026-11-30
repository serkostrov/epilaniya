"""Run the supplied standalone application on an isolated Linux loopback port."""

import hashlib
import http.client
import json
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time

NODE = '/srv/epilaniya/.runtime/node/bin/node'
LOGIN = '/login?error=configuration'
ANONYMOUS = '/api/domain/v1/records/visits?networkId=1'


def request(port, path):
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
    try:
        connection.request('GET', path)
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        connection.close()


def main(commit, digest, build, marker):
    with tempfile.TemporaryDirectory(prefix='epilaniya-frontend-smoke-', dir='/var/tmp') as scratch:
        directory = Path(scratch)
        directory.chmod(0o755)
        artifact = directory / 'frontend.tar.gz'
        with artifact.open('wb') as output:
            shutil.copyfileobj(sys.stdin.buffer, output)
        assert hashlib.sha256(artifact.read_bytes()).hexdigest() == digest, 'Archive SHA differs'
        unpacked = directory / 'app'
        unpacked.mkdir(mode=0o755)
        subprocess.run(['tar', '--no-same-owner', '--no-same-permissions', '-xzf', artifact, '-C', unpacked],
                       check=True, timeout=30)
        manifest = json.loads((unpacked / 'manifest.json').read_text())
        assert manifest['commit'] == commit and manifest['buildId'] == build
        assert (unpacked / 'BUILD_ID').read_text().strip() == build
        assert subprocess.check_output([NODE, '--version'], text=True).strip() == manifest['nodeVersion']
        env = {'PATH': '/srv/epilaniya/.runtime/node/bin:/usr/bin:/bin', 'HOSTNAME': '127.0.0.1',
               'NEXT_TELEMETRY_DISABLED': '1', 'DOMAIN_BASE_URL': 'http://127.0.0.1:1'}
        sharp = "require('sharp')({create:{width:2,height:2,channels:4,background:'pink'}}).png().toBuffer().then(b=>{if(!b.length)process.exit(1)}).catch(()=>process.exit(1))"
        subprocess.run([NODE, '-e', sharp], cwd=unpacked, env=env, user='epilaniya', timeout=10, check=True)
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        env['PORT'] = str(port)
        with (directory / 'server.log').open('w') as log:
            server = subprocess.Popen([NODE, 'server.js'], cwd=unpacked, env=env, user='epilaniya',
                                      stdout=log, stderr=subprocess.STDOUT)
            try:
                deadline = time.monotonic() + 25
                while time.monotonic() < deadline:
                    if server.poll() is not None:
                        raise RuntimeError('Standalone exited before serving login')
                    try:
                        if request(port, LOGIN)[0] == 200:
                            break
                    except OSError:
                        pass
                    time.sleep(0.4)
                else:
                    raise RuntimeError('Standalone login did not return HTTP 200')
                assert request(port, ANONYMOUS)[0] == 401, 'Anonymous domain access did not return HTTP 401'
                chunks = (name for name in manifest['files'] if name.startswith('.next-build/static/chunks/')
                          and name.endswith('.js'))
                asset = next((name for name in chunks if marker.encode() in (unpacked / name).read_bytes()), None)
                assert asset, 'Requested feature marker was not found in the build'
                asset_sha = manifest['files'][asset]['sha256']
                status, content = request(port, asset.replace('.next-build/static/', '/_next/static/', 1))
                assert status == 200 and hashlib.sha256(content).hexdigest() == asset_sha
                print(json.dumps({'commit': commit, 'sha256': digest, 'buildId': build, 'sharp': 'ok',
                                  'login': 200, 'anonymousApi': 401, 'asset': asset, 'assetSha256': asset_sha}))
            finally:
                if server.poll() is None:
                    server.terminate()
                    try:
                        server.wait(timeout=8)
                    except subprocess.TimeoutExpired:
                        server.kill()
                        server.wait(timeout=3)


if __name__ == '__main__':
    main(*sys.argv[1:])
