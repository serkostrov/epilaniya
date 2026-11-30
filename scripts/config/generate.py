#!/usr/bin/env python3
"""Generate native API payloads, SQL and metadata from the approved blueprint."""
import json
from common import *
ROLES={'epilaniya-manager':'Управляющая','epilaniya-administrator':'Администратор','epilaniya-call-center':'Колл-центр','epilaniya-master':'Мастер','epilaniya-accountant':'Финансист','epilaniya-marketer':'Маркетолог','epilaniya-integration':'Интеграция','epilaniya-configurator':'Настройщик','epilaniya-auditor':'Аудитор','epilaniya-owner':'Собственник','epilaniya-system':'Система','epilaniya-online-booking':'Онлайн-запись','epilaniya-migration-operator':'Уполномоченный оператор миграции'}
ROLE_ALIASES={'Администратор в разрешённой кассе':'Администратор','Уполномоченный администратор':'Администратор','Управляющая в разрешённой части':'Управляющая'}
# These grants seed a new namespace. Existing native grants remain managed through
# WF-29 and are never overwritten by a later configuration apply.
HUMAN_ACTIONS = {
    'epilaniya-owner': {'WF-01','WF-02','WF-03','WF-04','WF-05','WF-06','WF-07','WF-08','WF-09','WF-10','WF-11','WF-16','WF-18','WF-19','WF-22','WF-23','WF-24','WF-25','WF-26','WF-28','WF-29','WF-30','WF-33','WF-34'},
    'epilaniya-manager': {'WF-01','WF-02','WF-03','WF-04','WF-05','WF-06','WF-07','WF-08','WF-09','WF-10','WF-11','WF-16','WF-18','WF-19','WF-26','WF-29','WF-30','WF-33','WF-34'},
    'epilaniya-administrator': {'WF-01','WF-02','WF-03','WF-04','WF-05','WF-06','WF-07','WF-08','WF-09','WF-16','WF-18','WF-19','WF-30','WF-34'},
    'epilaniya-master': {'WF-06'},
    'epilaniya-call-center': {'WF-01','WF-02','WF-03','WF-16','WF-18'},
}
def allowed_role(handle, workflow):
    if handle in HUMAN_ACTIONS:
        return workflow['code'] in HUMAN_ACTIONS[handle]
    return ROLES[handle] in {ROLE_ALIASES.get(x,x) for x in workflow['roles']}
def native_field(f, registry, live=False):
    options={};logical=f['logical_type'];kind=f['corteza_kind']
    if kind=='Select':options={'options':[{'value':v,'text':label} for v,label in f.get('options',{}).items()],'selectType':'default'}
    if kind=='Number':options={'precision':f.get('precision',4 if logical in ['Q','P'] else 0),'step': '0.0001' if logical in ['Q','P'] else '1'}
    if kind=='Record':
        target=registry['modules'][f['reference']];names={x['name'] for x in target['fields']}
        label=next((x for x in ['name','full_name','number','title','code','subject','raw_value','command_code'] if x in names),'recordID')
        options={'moduleID':target['moduleID'] or '0','labelField':label,'selectType':'default'}
    if kind=='DateTime':options={'onlyDate':logical=='D','onlyTime':False}
    if kind=='String' and (f.get('multiline') or logical=='TXT'):options={'multiLine':True,'useRichTextEditor':False}
    if kind=='Bool':options={'trueLabel':'Да','falseLabel':'Нет'}
    field={'name':f['name'],'kind':kind,'label':f['label'],'isRequired':f['required'] and kind!='Bool','isMulti':f.get('multi',False),'options':options,'config':{'dal':{'encodingStrategy':{'json':{'ident':'values'}}}},'expressions':{'validators':[],'sanitizers':[],'formatters':[]},'defaultValue':[]}
    if f.get('fieldID'):field['fieldID']=f['fieldID']
    if f['name']=='publication_state':field['defaultValue']=[{'value':'draft'}]
    if f['name']=='version':field['defaultValue']=[{'value':'1'}]
    return field

def workflow(w, secret='__RUNTIME_DOMAIN_WORKFLOW_SECRET__'):
    # Private token is a constant argument, never a scope/result variable.
    # The engine overwrites invoker immediately before running the first step.
    steps=[
      {'stepID':'10','kind':'gateway','ref':'excl','meta':{'name':'Проверить вход','visual':{'xywh':[0,0,200,80]}}},
      {'stepID':'20','kind':'function','ref':'httpRequestSend','meta':{'name':'Выполнить атомарную операцию','visual':{'xywh':[0,140,240,80]}},'arguments':[
        {'target':'url','type':'String','value':f"http://127.0.0.1:18083/internal/workflows/{w['code']}"},
        {'target':'method','type':'String','value':'POST'},
        {'target':'headerAuthBearer','type':'String','value':secret},
        {'target':'headerContentType','type':'String','value':'application/json'},
        {'target':'body','type':'String','expr':'toJSON({"actorId": format("%s", invoker), "request": request, "operationKey": operationKey})'}],
        'results':[{'target':'statusCode','type':'Integer','expr':'statusCode'},{'target':'resultJSON','type':'String','expr':'body'}]},
      {'stepID':'30','kind':'gateway','ref':'excl','meta':{'name':'Проверить результат','visual':{'xywh':[0,280,200,80]}}},
      {'stepID':'40','kind':'termination','meta':{'name':'Готово','visual':{'xywh':[0,420,160,80]}}},
      {'stepID':'50','kind':'error','meta':{'name':'Операция отклонена','visual':{'xywh':[300,420,200,80]}},'arguments':[{'target':'message','type':'String','expr':'resultJSON'}]},
      {'stepID':'60','kind':'error','meta':{'name':'Нет запроса или ключа операции','visual':{'xywh':[300,140,220,80]}},'arguments':[{'target':'message','type':'String','value':'INVALID_INPUT: request and operationKey are required'}]},
    ]
    # Native operator UI collects a payload before entering the same secure bridge.
    # Prompt results map only value: injected invoker/runner cannot reach scope.
    steps=[s for s in steps if s['stepID']!='60']
    steps.extend([
      {'stepID':'11','kind':'prompt','ref':'input','meta':{'name':'Параметры операции','visual':{'xywh':[320,0,220,80]}},'arguments':[{'target':'title','type':'String','value':w['title']},{'target':'label','type':'String','value':'Параметры JSON'},{'target':'message','type':'String','value':''},{'target':'inputValue','type':'String','value':'{}'},{'target':'buttonLabel','type':'String','value':'Продолжить'}],'results':[{'target':'request','type':'String','expr':'value'}]},
      {'stepID':'12','kind':'prompt','ref':'input','meta':{'name':'Ключ операции','visual':{'xywh':[600,0,220,80]}},'arguments':[{'target':'title','type':'String','value':'Ключ операции'},{'target':'label','type':'String','value':'Ключ'},{'target':'message','type':'String','value':'При повторе после ошибки используйте прежний ключ.'},{'target':'inputValue','type':'String','expr':'format("native-%s-%s", invoker, now())'},{'target':'buttonLabel','type':'String','value':'Выполнить'}],'results':[{'target':'operationKey','type':'String','expr':'value'}]},
    ])
    return {'handle':w['handle'],'meta':{'name':w['code']+' · '+w['title'],'description':'\n'.join(w['steps'])+'\nРезультат: '+w['result']+'\nОшибка: '+w['failure'],'visual':{}},'enabled':True,'trace':False,'keepSessions':0,'runAs':'0','ownedBy':'0','scope':{'request':{'@type':'String','@value':''},'operationKey':{'@type':'String','@value':''}},'steps':steps,'paths':[{'parentID':'10','childID':'20','expr':'length(request) > 0 && length(operationKey) > 0'},{'parentID':'10','childID':'11','expr':''},{'parentID':'11','childID':'12'},{'parentID':'12','childID':'20'},{'parentID':'20','childID':'30'},{'parentID':'30','childID':'40','expr':'statusCode >= 200 && statusCode < 300'},{'parentID':'30','childID':'50','expr':''}]}
def main():
    b=read_json(BLUEPRINT);r=read_json(REGISTRY)
    native={'namespace':{'name':'Эпилания','slug':b['namespace_handle'],'enabled':True,'meta':{}},'roles':ROLES,'modules':{},'workflows':{}}
    for m in b['module_definitions']:
        native['modules'][m['handle']]={'handle':m['handle'],'name':m['label'],'meta':{},'config':{'dal':{'ident':r['modules'][m['handle']]['table']},'recordRevisions':{'enabled':False}},'fields':[native_field(f,r) for f in m['fields']]}
    native['workflows']={w['code']:workflow(w) for w in b['workflows']}
    write_json(ROOT/'config/generated/native-api.json',native)
    sql=['-- Dedicated authoritative Compose-compatible tables. Generated from approved blueprint.','BEGIN;']
    for m in b['module_definitions']:
        t=r['modules'][m['handle']]['table']
        if t!='compose_record':sql.append(f'CREATE TABLE IF NOT EXISTS {t} (LIKE compose_record INCLUDING ALL);')
        if m['handle']=='legacy_visits':
            # These source identities are synthetic. Keep both dedupe axes in
            # the authoritative archival table; no active visit is created.
            sql.extend([
                "CREATE UNIQUE INDEX IF NOT EXISTS epilaniya_legacy_visits_source_key_unique ON epilaniya_legacy_visits ((values #>> '{network_id,0}'), (values #>> '{source_key,0}')) WHERE deleted_at IS NULL;",
                "CREATE UNIQUE INDEX IF NOT EXISTS epilaniya_legacy_visits_candidate_key_unique ON epilaniya_legacy_visits ((values #>> '{network_id,0}'), (values #>> '{branch_id,0}'), (values #>> '{logical_candidate_key,0}')) WHERE deleted_at IS NULL;",
            ])
    sql.append('COMMIT;')
    (ROOT/'config/generated/schema.sql').write_text('\n'.join(sql)+'\n')
    print(f"Generated {len(b['module_definitions'])} modules, {sum(len(m['fields']) for m in b['module_definitions'])} fields, {len(b['workflows'])} workflows.")
if __name__=='__main__':main()
