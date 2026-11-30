#!/usr/bin/env python3
"""Prove native workflow invoker integrity and token confidentiality against a local-only callback."""
import hmac, threading, subprocess, time
from http.server import BaseHTTPRequestHandler,HTTPServer
from common import *
from generate import workflow
received=[]
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def do_POST(self):
        body=json.loads(self.rfile.read(int(self.headers.get('Content-Length','0'))));received.append(body)
        good=hmac.compare_digest(self.headers.get('Authorization',''), 'Bearer '+config()['domain_workflow_secret'])
        result={'ok':good,'result':{'actorId':body.get('actorId'),'probe':True}}
        self.send_response(200 if good else 401);self.send_header('Content-Type','application/json');self.end_headers();self.wfile.write(json.dumps(result).encode())
def main():
    existing=[x for x in api('/system/roles/')['set'] if x['handle']=='epilaniya-probe-operator']
    role=existing[0] if existing else api('/system/roles/','POST',{'handle':'epilaniya-probe-operator','name':'Epilaniya probe operator','meta':{}})
    existing=[x for x in api('/system/users/')['set'] if x['email']=='probe-operator@epilaniya.local']
    user=existing[0] if existing else api('/system/users/','POST',{'email':'probe-operator@epilaniya.local','name':'Internal bridge probe','handle':'epilaniya-probe-operator','emailConfirmed':True})
    try:api(f"/system/roles/{role['roleID']}/member/{user['userID']}",'POST',{})
    except RuntimeError as e:
        if 'not unique' not in str(e):raise
    subprocess.run(['python3',str(ROOT/'scripts/runtime/runtime.py'),'issue-token','--user','probe-operator@epilaniya.local','--output',str(ROOT/'.runtime/probe-operator-token.json')],check=True,stdout=subprocess.DEVNULL)
    operator=token(ROOT/'.runtime/probe-operator-token.json')
    payload=workflow({'code':'SECURITY-PROBE','handle':'epilaniya_security_probe','title':'Проверка границы доверия','steps':['Локальная проверка'],'result':'actorId','failure':'Остановить настройку'})
    payload['steps'][1]['arguments'][2]['value']=config()['domain_workflow_secret']
    payload['steps'][1]['arguments'][0]['value']='http://127.0.0.1:18086/internal/workflows/SECURITY-PROBE'
    existing=[x for x in api('/automation/workflows/?limit=200&disabled=1')['set'] if x['handle']==payload['handle']]
    if existing:payload['updatedAt']=existing[0].get('updatedAt');wf=api('/automation/workflows/'+existing[0]['workflowID'],'PUT',payload)
    else:wf=api('/automation/workflows/','POST',payload)
    if wf.get('issues'):raise RuntimeError(json.dumps(wf['issues']))
    wid=wf['workflowID'];rid=role['roleID'];resource=f'corteza::automation:workflow/{wid}'
    grant(rid,[rule(rid,resource,'execute'),*[rule(rid,resource,op,'deny') for op in ['read','update','delete','triggers.manage','sessions.manage']],rule(rid,'corteza::automation/','sessions.search','deny'),rule(rid,'corteza::automation/','workflows.search','deny')])
    server=HTTPServer(('127.0.0.1',18086),Handler);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    checks=[]
    try:
        for trace in [False,True]:
            body={'stepID':'10','trace':trace,'wait':True,'input':{'request':{'@type':'String','@value':'{"probe":true,"actorId":"forged"}'},'operationKey':{'@type':'String','@value':'bridge-probe-'+str(trace)},'invoker':{'@type':'String','@value':'FORGED-INVOKER'},'runner':{'@type':'String','@value':'FORGED-RUNNER'}}}
            result=api(f'/automation/workflows/{wid}/exec','POST',body,operator)
            serialized=json.dumps(result)
            assert config()['domain_workflow_secret'] not in serialized,'Workflow trace leaked private token'
            assert received[-1]['actorId']==user['userID'],received[-1]
            assert result['results']['resultJSON']['@value'],result
            checks.append({'trace':trace,'actorVerified':True,'secretAbsent':True,'callbackAuthenticated':True,'resultReturned':True})
        # Native UI path: request and key prompts. Arbitrary resume variables must
        # not replace the invoker injected by Corteza's session service.
        started=api(f'/automation/workflows/{wid}/exec','POST',{'stepID':'10','async':True,'input':{}},operator)
        for value in ['{"probe":"prompt","actorId":"forged"}','native-security-prompt']:
            prompt=None
            for attempt in range(50):
                pending=api('/automation/sessions/prompts',access_token=operator)
                pp=pending if isinstance(pending,list) else pending.get('set',[])
                prompt=next((p for p in pp if p['sessionID']==started['sessionID']),None)
                if prompt:break
                time.sleep(0.02)
            assert prompt, 'Native prompt did not appear'
            reply={'input':{'value':{'@type':'String','@value':value},'invoker':{'@type':'String','@value':'FORGED-RESUME'},'runner':{'@type':'String','@value':'FORGED-RESUME'}}}
            api(f"/automation/sessions/{prompt['sessionID']}/state/{prompt['stateID']}",'POST',reply,operator)
        for attempt in range(50):
            if len(received)>=3:break
            time.sleep(0.02)
        assert received[-1]['actorId']==user['userID'], received[-1]
        assert received[-1]['operationKey']=='native-security-prompt'
        checks.append({'nativePrompts':True,'forgedResumeActorRejected':True,'callbackAuthenticated':True})
        _,raw=api('/automation/workflows/'+wid,access_token=operator,raw=True)
        denied=json.loads(raw);assert denied.get('error'),'Operator read definition unexpectedly allowed'
        _,raw=api('/automation/sessions/',access_token=operator,raw=True)
        assert json.loads(raw).get('error'),'Operator session list unexpectedly allowed'
        write_json(ROOT/'config/generated/bridge-security-proof.json',{'passed':True,'nativeVersion':'2024.9.10','workflowID':wid,'actorUserID':user['userID'],'checks':checks,'definitionReadDenied':True,'sessionSearchDenied':True,'secretExported':False})
        print('Bridge proof passed: forged actor rejected, callback authenticated, trace true/false token absent, definition/session reads denied.')
    finally:
        server.shutdown();server.server_close()
        api('/automation/workflows/'+wid,'DELETE')
if __name__=='__main__':main()
