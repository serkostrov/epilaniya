"""Local Corteza API helpers. Secrets are loaded privately and never exported."""
import base64, json, os, re, stat, subprocess, sys, time, urllib.request, urllib.error
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.runtime.runtime import PG_BIN, cli, BINARY, SERVER, environment
BLUEPRINT = ROOT / 'config/design/04-configuration-blueprint.json'
REGISTRY = Path(os.environ.get('EPILANIYA_REGISTRY', ROOT / 'config/generated/registry.json'))
def read_json(path): return json.loads(Path(path).read_text())
def write_json(path, value):
    path=Path(path); path.parent.mkdir(parents=True,exist_ok=True)
    path.write_text(json.dumps(value,ensure_ascii=False,indent=2)+'\n')
def config(): return read_json(ROOT/'.runtime/environment.json')
_runtime_token = None
JWT_TIMEOUT_SECONDS = 15

def _issue_runtime_jwt(user):
    # Authentication must never run schema upgrades inside a business transaction.
    # Corteza auth jwt initializes its store even though it only issues a token.
    env = environment()
    env.update(UPGRADE_ALWAYS='false', PROVISION_ALWAYS='false')
    dsn = urlsplit(env['DB_DSN'])
    params = dict(parse_qsl(dsn.query, keep_blank_values=True))
    params['connect_timeout'] = '5'
    params['options'] = (params.get('options', '') +
                         ' -c lock_timeout=2000 -c statement_timeout=10000').strip()
    env['DB_DSN'] = urlunsplit((dsn.scheme, dsn.netloc, dsn.path, urlencode(params), dsn.fragment))
    return subprocess.run([str(BINARY), 'auth', 'jwt', user, '--duration', '5m'],
                          cwd=SERVER, env=env, capture_output=True, text=True,
                          timeout=JWT_TIMEOUT_SECONDS)


def token(path=None):
    # Explicit identities never fall back to the local runtime administrator.
    if path is not None:
        return read_json(path)['access_token']
    global _runtime_token
    try:
        file = ROOT / '.runtime/admin-token.json'
        environment_file = ROOT / '.runtime/environment.json'
        if file.is_symlink() or not stat.S_ISREG(file.stat().st_mode) or file.stat().st_mode & 0o077:
            raise ValueError('Private token file required')
        if not environment_file.is_file() or file.stat().st_uid != environment_file.stat().st_uid:
            raise ValueError('Existing runtime identity required')
        metadata = read_json(file)
        current = metadata['access_token']
        def claims(value):
            if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', value):
                raise ValueError('JWT required')
            segment = value.split('.')[1]
            payload = json.loads(base64.urlsafe_b64decode(segment + '=' * (-len(segment) % 4)))
            if not re.fullmatch(r'[1-9][0-9]*', str(payload.get('sub', ''))) or type(payload.get('exp')) not in (int, float):
                raise ValueError('JWT identity required')
            return payload
        original = claims(current)
        now = time.time()
        if original['exp'] > now + 60:
            return current
        user = metadata.get('user')
        if not isinstance(user, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.@+-]{0,253}', user):
            raise ValueError('Runtime user required')
        identity = (user, original['sub'], current)
        if _runtime_token and _runtime_token[0] == identity and _runtime_token[2] > now + 60:
            return _runtime_token[1]
        result = _issue_runtime_jwt(user)
        candidates = [line.strip() for line in (result.stdout + '\n' + result.stderr).splitlines()
                      if re.fullmatch(r'[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', line.strip())]
        if result.returncode != 0 or len(candidates) != 1:
            raise ValueError('Issuer failed')
        fresh = claims(candidates[0])
        if fresh['sub'] != original['sub'] or not now + 60 < fresh['exp'] <= time.time() + 330:
            raise ValueError('Issuer identity or lifetime changed')
        _runtime_token = (identity, candidates[0], fresh['exp'])
        return candidates[0]
    except Exception:
        raise RuntimeError('Runtime API identity is unavailable') from None

def api(path, method='GET', body=None, access_token=None, raw=False):
    req=urllib.request.Request(f"http://127.0.0.1:{config()['corteza_port']}/api{path}", data=None if body is None else json.dumps(body).encode(), method=method, headers={'Authorization':'Bearer '+(access_token or token()),'Content-Type':'application/json','Accept':'application/json'})
    try:
        response=urllib.request.urlopen(req,timeout=90)
        data=response.read()
    except urllib.error.HTTPError as e:
        data=e.read()
        if raw:return e.code,data
        raise RuntimeError(f'{method} {path}: HTTP{e.code} '+data.decode()[:900]) from None
    if raw:return response.status,data
    result=json.loads(data) if data else {}
    if result.get('error'):raise RuntimeError(f'{method} {path}: '+json.dumps(result['error'],ensure_ascii=False)[:1600])
    return result.get('response',result)
def query(sql):
    c=config(); env=os.environ.copy();env.update(PGPASSWORD=c['database_password'],PGUSER=c['database_user'],PGHOST='127.0.0.1',PGPORT=str(c['postgres_port']),PGDATABASE=c['database'])
    p=subprocess.run([str(PG_BIN/'psql'),'-X','-q','-A','-t','-v','ON_ERROR_STOP=1'],input=sql,text=True,capture_output=True,env=env)
    if p.returncode:raise RuntimeError(p.stderr[:2000])
    return p.stdout.strip()
def rule(role, resource, operation, access='allow'):
    return {'roleID':str(role),'resource':resource,'operation':operation,'access':access}
def grant(role, rules):
    # RBAC storage is shared; each component validates its resource namespace.
    for component in ['system','compose','automation']:
        selected=[r for r in rules if r['resource'].startswith('corteza::'+component)]
        if selected:api(f'/{component}/permissions/{role}/rules','PATCH',{'rules':selected})
