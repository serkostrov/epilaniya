#!/usr/bin/env python3
"""Restore a bootstrapped synthetic app in a loopback-only network namespace."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

PG=Path('/usr/lib/postgresql/16/bin')


def run(args, **kwargs):
    return subprocess.run([str(a) for a in args], stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=180, **kwargs)


def wait_http(url, process, log_path):
    deadline=time.monotonic()+120
    while time.monotonic()<deadline:
        if process.poll() is not None:
            text=log_path.read_text(errors='replace').lower()
            categories={
              'permission':('permission denied','operation not permitted'),
              'missing_path':('no such file','does not exist','not found'),
              'database_connection':('connection refused','failed to connect','connection failure'),
              'database_auth':('password authentication failed','authentication failed'),
              'schema':('migration','schema','upgrade'),
              'provisioning':('provision',),
              'home':('home directory','user home','home is not set'),
              'binding':('address already in use','cannot assign requested address'),
              'environment':('environment variable','required environment','configuration error'),
              'fatal':('fatal',), 'panic':('panic',), 'invalid':('invalid',),
              'network':('network','dial tcp','resolver'), 'locale':('locale','language'),
              'storage':('storage','object store'), 'auth':('auth','jwt','signature'),
              'postgres':('postgres','sqlstate','pq:'), 'timeout':('timeout','deadline'),
              'filesystem':('directory','file','path'), 'webapp':('webapp','static assets'),
              'license':('license',), 'configuration':('config','setting'),
            }
            present=sorted(k for k,terms in categories.items() if any(term in text for term in terms))
            frames=sorted(set(re.findall(r'(?:github\.com/(?:cortezaproject/corteza/server|lib/pq|ngrok/sqlmw)/|database/sql\.|runtime\.|net\.)[a-z0-9_./()*-]+',text)))
            print(json.dumps({'synthetic_failure_categories':present or ['unclassified'], 'stack_frames':frames, 'log_bytes':log_path.stat().st_size, 'process_returncode':process.returncode}),flush=True)
            raise RuntimeError('synthetic app process exited')
        try:
            with urllib.request.urlopen(url,timeout=2) as response:
                if response.status==200:return
        except (OSError,urllib.error.URLError):pass
        time.sleep(1)
    raise RuntimeError('synthetic app readiness timeout')


def main():
    if os.environ.get('GITHUB_ACTIONS')!='true' or os.environ.get('CI')!='true' or not os.environ.get('GITHUB_RUN_ID','').isdigit() or os.geteuid()==0:
        raise RuntimeError('disposable non-root CI runner required')
    workspace=Path(os.environ['GITHUB_WORKSPACE']).resolve(strict=True)
    temp=Path(os.environ['RUNNER_TEMP']).resolve(strict=True)
    base=temp/'ep025-app-restore';state=base/'captures'
    if base.parent!=temp or workspace==Path('/srv/epilaniya'):
        raise ValueError('invalid synthetic target')
    links=run(['/usr/sbin/ip','-o','link','show']).stdout.decode().splitlines()
    routes=run(['/usr/sbin/ip','-4','route','show']).stdout.decode().strip()
    if len(links)!=1 or ': lo:' not in links[0] or routes:
        raise ValueError('loopback-only network namespace required')
    captures=[p for p in state.iterdir() if p.name.startswith('capture-')]
    if len(captures)!=1:raise ValueError('one synthetic capture required')
    bundle=captures[0]
    spec=importlib.util.spec_from_file_location('restore',workspace/'tests/protected-backup/restore-integration.py')
    restore=importlib.util.module_from_spec(spec);spec.loader.exec_module(restore)
    manifest=restore.validate(bundle)
    target=base/'target';target.mkdir(mode=0o700)
    started=time.monotonic();restore.extract(bundle,target/'.runtime')
    runtime=target/'.runtime';config_path=runtime/'environment.json'
    cfg=json.loads(config_path.read_text());cfg['project_root']=str(target)
    config_path.write_text(json.dumps(cfg));config_path.chmod(0o600)
    if (runtime/'providers.env').exists():raise ValueError('external provider config forbidden')
    source_bin=workspace/'.runtime/bin/corteza-server'
    (runtime/'bin').mkdir(mode=0o700);shutil.copyfile(source_bin,runtime/'bin/corteza-server');(runtime/'bin/corteza-server').chmod(0o700)
    shutil.copytree(workspace/'.runtime/webapp',runtime/'webapp')
    (runtime/'logs').mkdir(mode=0o700);(runtime/'socket').mkdir(mode=0o700)
    sys.path.insert(0,str(workspace))
    from scripts.runtime import runtime as rt
    rt.ROOT=target;rt.RUNTIME=runtime;rt.CONFIG=config_path;rt.SOURCE=workspace/'platform/corteza';rt.SERVER=rt.SOURCE/'server';rt.BINARY=runtime/'bin/corteza-server'
    env=rt.environment();env.update({'PGPASSFILE':'/dev/null','PGSERVICEFILE':'/dev/null','UPGRADE_ALWAYS':'false','PROVISION_ALWAYS':'false'})
    cluster=runtime/'postgres'
    run([PG/'initdb','-D',cluster,'-U',cfg['database_user'],'--no-locale','--encoding=UTF8','--auth=trust'],env=env)
    running=False;native=domain=None
    try:
        opts=f"-h 127.0.0.1 -p {cfg['postgres_port']} -k {runtime/'socket'}"
        run([PG/'pg_ctl','-D',cluster,'-l',runtime/'logs/postgres.log','-o',opts,'-w','start'],env=env);running=True
        run([PG/'createdb','--maintenance-db=postgres',cfg['database']],env=env)
        run([PG/'pg_restore','--exit-on-error','--no-owner','--no-acl','-d',cfg['database'],bundle/'database.dump'],env=env)
        # The source runner was stopped before this namespace was started.
        probe=run([PG/'psql','-XAt','-v','ON_ERROR_STOP=1','-c','SELECT current_setting(\'data_directory\')'],env=env).stdout.decode().strip()
        if Path(probe).resolve()!=cluster.resolve():raise ValueError('target database identity mismatch')
        identity=run([PG/'psql','-XAt','-v','ON_ERROR_STOP=1','-c',"SELECT system_identifier::text || ':' || (SELECT oid::text FROM pg_database WHERE datname=current_database()) FROM pg_control_system()"],env=env).stdout.strip()
        if hashlib.sha256(identity).hexdigest()==manifest['databaseSha256']:
            raise ValueError('target database must be independent')
        # lib/pq v1.10.5 panics when PGSERVICEFILE is present. This process
        # started from env -i, so no inherited PGSERVICE can select a service.
        env.pop('PGSERVICEFILE')
        if 'PGSERVICE' in env:raise ValueError('PostgreSQL service selection forbidden')
        log=(runtime/'logs/native.log').open('ab')
        native=subprocess.Popen([str(rt.BINARY),'serve-api'],cwd=rt.SERVER,env=env,stdin=subprocess.DEVNULL,stdout=log,stderr=log)
        wait_http(f"http://127.0.0.1:{cfg['corteza_port']}/healthcheck",native,runtime/'logs/native.log')
        domain_env=dict(env);domain_env.update({'EPILANIYA_RUNTIME_ROOT':str(target),
          'EPILANIYA_REGISTRY':str(runtime/'config/generated/registry.json'),
          'CORTEZA_BASE_URL':f"http://127.0.0.1:{cfg['corteza_port']}",'DOMAIN_PORT':str(cfg['domain_port'])})
        domain_log=(runtime/'logs/domain.log').open('ab')
        domain=subprocess.Popen([sys.argv[1],str(workspace/'modules/domain/server.mjs')],cwd=workspace,env=domain_env,stdin=subprocess.DEVNULL,stdout=domain_log,stderr=domain_log)
        wait_http(f"http://127.0.0.1:{cfg['domain_port']}/health",domain,runtime/'logs/domain.log')
        fixture=json.loads((runtime/'ci-fixture.json').read_text())
        token=json.loads((runtime/'admin-token.json').read_text())['access_token']
        url=f"http://127.0.0.1:{cfg['domain_port']}/v1/records/branches/{fixture['branchA']}?networkId={fixture['networkId']}"
        req=urllib.request.Request(url,headers={'Authorization':'Bearer '+token})
        with urllib.request.urlopen(req,timeout=10) as response:
            result=json.load(response)
            if response.status!=200 or result.get('recordID')!=fixture['branchA'] or result.get('code')!='CI_A':raise ValueError('synthetic API readback mismatch')
        try:
            urllib.request.urlopen(url,timeout=10)
        except urllib.error.HTTPError as error:
            if error.code!=401:raise
        else:raise ValueError('unauthenticated read unexpectedly allowed')
        print(json.dumps({'app_readback':'passed','network':'loopback_only','seconds':round(time.monotonic()-started,3)}))
    finally:
        for process in (domain,native):
            if process and process.poll() is None:
                process.terminate()
                try:process.wait(timeout=15)
                except subprocess.TimeoutExpired:process.kill();process.wait()
        if running:run([PG/'pg_ctl','-D',cluster,'-m','fast','-w','stop'],env=env)


if __name__=='__main__':
    main()
