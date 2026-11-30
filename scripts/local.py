#!/usr/bin/env python3
"""Start/stop only this project's isolated local services."""
import argparse,json,os,signal,subprocess,sys,time,urllib.request
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
STATE=ROOT/'.runtime'
CONFIG=json.loads((STATE/'environment.json').read_text())
DOMAIN_PORT=CONFIG.get('domain_port',18083)
CORTEZA_PORT=CONFIG.get('corteza_port',18082)
SERVICES={'domain':ROOT/'modules/domain/server.mjs','worker':ROOT/'scripts/worker.mjs'}
def health(port,path='/health'):
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{port}{path}',timeout=2) as response:return response.status==200
    except Exception:return False
def pid_path(name):return STATE/f'{name}.pid'
def owned_pid(name):
    try:
        pid=int(pid_path(name).read_text().strip())
        command=subprocess.run(['/bin/ps','-p',str(pid),'-o','command='],capture_output=True,text=True,check=True).stdout
        return pid if str(SERVICES[name]) in command else None
    except Exception:return None
def start_one(name):
    if owned_pid(name):return
    if name=='domain' and health(DOMAIN_PORT):raise RuntimeError('Port 18083 belongs to an untracked process. Stop the foreground project server first.')
    log=open(STATE/f'{name}.log','ab',buffering=0)
    process=subprocess.Popen(['node',str(SERVICES[name])],cwd=ROOT,stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
    pid_path(name).write_text(str(process.pid)+'\n');pid_path(name).chmod(0o600)
    time.sleep(.25)
    if process.poll() is not None:raise RuntimeError(f'{name} failed; inspect .runtime/{name}.log')
def stop_one(name):
    pid=owned_pid(name)
    if pid:
        os.kill(pid,signal.SIGTERM)
        for _ in range(100):
            if not owned_pid(name):break
            time.sleep(.1)
        else:raise RuntimeError(f'{name} has not stopped; inspect the process before trying again')
    pid_path(name).unlink(missing_ok=True)
def status():
    return {'corteza':health(CORTEZA_PORT,'/healthcheck'),'domain':health(DOMAIN_PORT),'domainManaged':bool(owned_pid('domain')),'workerRunning':bool(owned_pid('worker')),'workerScope':'TEST network only','compose':'http://127.0.0.1:18082/compose/'}
def main():
    parser=argparse.ArgumentParser();parser.add_argument('command',choices=['start','stop','status','restart-domain','worker-once']);args=parser.parse_args()
    if args.command=='start':
        subprocess.run([sys.executable,str(ROOT/'scripts/runtime/runtime.py'),'start'],cwd=ROOT,check=True)
        start_one('domain')
        for _ in range(100):
            if health(DOMAIN_PORT):break
            time.sleep(.1)
        else:raise RuntimeError('Domain healthcheck failed')
        start_one('worker')
    elif args.command=='stop':
        stop_one('worker');stop_one('domain');subprocess.run([sys.executable,str(ROOT/'scripts/runtime/runtime.py'),'stop'],cwd=ROOT,check=True)
    elif args.command=='restart-domain':stop_one('worker');stop_one('domain');start_one('domain');time.sleep(.5);start_one('worker')
    elif args.command=='worker-once':subprocess.run(['node',str(SERVICES['worker']),'--once'],cwd=ROOT,check=True)
    print(json.dumps(status(),ensure_ascii=False,indent=2))
if __name__=='__main__':main()
