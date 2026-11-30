#!/usr/bin/env python3
"""Local-only source reconciliation. No network, SQL, CRM writes or approvals."""
import argparse
from collections import Counter, defaultdict
from contextlib import redirect_stdout, redirect_stderr
import hashlib, importlib.util, io, json, math, os
from pathlib import Path
import re, sys, unicodedata

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'scripts/migration'))
sys.path.insert(0, str(ROOT))
from scripts.migration.yclients.stage_legacy_xls import _load_sheet, parse_clients, parse_finance
from scripts.migration.yclients.audit_package_owners import source_phone, full_name, run_provenance
from scripts.migration.yclients.prepare_package_owner_plan import active, crm_name
FORMAT = 'epilaniya.certificate-source-reconciliation.v1'
TENANTS = {'641454','705004','710247','1039752'}
LABELS = {'Epilaniya Ворошиловский':'641454','Epilaniya Кировский':'705004',
          'Epilaniya Красноармейский':'710247','Epilaniya Дзержинский':'1039752'}
def sha(b): return hashlib.sha256(b).hexdigest()
def compact(v): return json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(',',':'), allow_nan=False).encode()
def norm(v): return ' '.join(unicodedata.normalize('NFKC',str(v or '')).casefold().replace('ё','е').split())
def exact_name(v):
    text=norm(v)
    # Preserve token order. Initials, truncation, digits and companies fail closed.
    return text if re.fullmatch(r'[а-яa-z]+(?:[- ][а-яa-z]+)+',text) and all(len(x)>1 for x in text.replace('-',' ').split()) else None
def identity_text(value):
    # This export stores the Клиент cell as a numeric phone, not a display name.
    # Exact safe integral conversion is confined to contact identity; certificate
    # codes keep the original lexeme through the dedicated legacy parser.
    if isinstance(value,float) and math.isfinite(value) and value.is_integer() and abs(value)<=2**53:
        value=int(value)
    if number:=source_phone(value):return number,None,False
    lines=[x.strip() for x in str(value or '').splitlines() if x.strip()]
    numbers={p for x in lines if (p:=source_phone(x))}
    names=[x for x in lines if not source_phone(x)]
    text=' '.join(names).strip()
    if text.startswith('(') and text.endswith(')'):text=text[1:-1].strip()
    return (next(iter(numbers)) if len(numbers)==1 else None),exact_name(text),len(numbers)>1
def private_write(path, raw):
    fd=os.open(path,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,'wb') as f:f.write(raw);f.flush();os.fsync(f.fileno())
def read_pin(ref):
    if set(ref)!={'path','sha256'}:raise ValueError('INPUT_REF_INVALID')
    p=Path(ref['path'])
    if not p.is_absolute() or p.is_symlink() or not p.is_file() or p.stat().st_size>128*1024*1024:raise ValueError('INPUT_FILE_INVALID')
    b=p.read_bytes()
    if sha(b)!=ref['sha256']:raise ValueError('INPUT_SHA_MISMATCH')
    return p,b
def load_parser(ref):
    p,_=read_pin(ref)
    if p!=ROOT/'scripts/migration/certificate_registry_legacy.py':raise ValueError('PROJECT_LEGACY_PARSER_ONLY')
    spec=importlib.util.spec_from_file_location('legacy_certificate_parser',p)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
def registry_rows(ref, inventory, parser):
    import xlrd
    p,b=read_pin(ref)
    book=xlrd.open_workbook(str(p),formatting_info=True,ignore_workbook_corruption=True,logfile=io.StringIO())
    if book.nsheets!=1:raise ValueError('CERTIFICATE_SHEETS_CHANGED')
    s=book.sheet_by_index(0)
    if s.ncols!=12 or s.row_values(0)!=parser.HEADERS:raise ValueError('CERTIFICATE_HEADER_CHANGED')
    byrow={r['sourceRow']:r for r in inventory['rows']}
    if len(byrow)!=len(inventory['rows']) or inventory['sourceFileSHA256']!=sha(b):raise ValueError('CERTIFICATE_IDENTITY_FILE_CONFLICT')
    out=[];current=None
    for i in range(1,s.nrows):
        v=s.row_values(i)
        if not any(x!='' for x in v):
            if i!=s.nrows-1:raise ValueError('CERTIFICATE_INTERIOR_EMPTY_ROW')
            continue
        if any(x!='' for x in v[:9]):
            proof=byrow.get(i+1);code,_=parser.code_value(s.cell(i,0))
            if proof is None or not isinstance(code,str) or sha(code.encode())!=proof['exportCodeSHA256'] or sha(str(v[1]).encode())!=proof['typeLabelSHA256']:raise ValueError('CERTIFICATE_STABLE_ID_PROOF_REQUIRED')
            instance=str(proof['sourceInstanceID'])
            if not re.fullmatch(r'[1-9][0-9]*',instance):raise ValueError('CERTIFICATE_NATIVE_ID_REQUIRED')
            buyer_phone,buyer_name,conflict=identity_text(v[5]);tenant=LABELS.get(str(v[7]))
            if not tenant:raise ValueError('CERTIFICATE_SALE_BRANCH_UNMAPPED')
            current={'sourceTenant':'624783','sourceInstanceId':instance,'stableSourceId':f'yclients:624783:certificate:{instance}',
                'sourceTypeId':proof['sourceTypeID'],'sourceRow':i+1,'sourceFileSHA256':sha(b),'sourceBranchId':tenant,
                'sourceCodeSHA256':proof['codeSHA256'],'exportCodeSHA256':proof['exportCodeSHA256'],
                'typeLabelSHA256':proof['typeLabelSHA256'],'buyerPhone':buyer_phone,'buyerName':buyer_name,'buyerPhoneConflict':conflict,
                'allowNetworkPhoneCandidate':True,
                'sourceBuyerCellEvidence':{'fileSHA256':sha(b),'sheet':0,'excelRow':i+1,'columnIndex':5,'cellType':s.cell(i,5).ctype,
                    'valueSHA256':sha(compact(v[5])),'normalizedPhoneSHA256':sha(buyer_phone.encode()) if buyer_phone else None},
                'buyerDisplayObserved':bool(v[5]),'currentBalanceMinor':parser.minor(v[2]),'nominalMinor':parser.minor(v[3]),
                'sourceState':str(v[4]),'soldAtLocal':parser.local_datetime(v[6]),'expiryInstant':None,
                'expiryLocalMinuteObserved':proof.get('expiryLocalMinuteObserved'),'redemptions':[],
                'excluded':bool(proof['exportObservation']['excludedDemoOrPrepayment'])}
            if current['currentBalanceMinor'] is None or current['nominalMinor'] is None:raise ValueError('CERTIFICATE_MONEY_INVALID')
            out.append(current)
        elif current is None:raise ValueError('CERTIFICATE_ORPHAN_CONTINUATION')
        if any(x!='' for x in v[9:]):
            if not all(x!='' for x in v[9:]):raise ValueError('CERTIFICATE_REDEMPTION_INCOMPLETE')
            amount=parser.minor(v[11])
            if amount is None:raise ValueError('CERTIFICATE_REDEMPTION_MONEY_INVALID')
            current['redemptions'].append({'sourceRow':i+1,'occurredAtLocal':parser.local_datetime(v[9]),'branchLabel':str(v[10]),'amountMinor':amount})
    if len(out)!=len(inventory['rows']) or len({x['sourceInstanceId'] for x in out})!=len(out):raise ValueError('CERTIFICATE_IDENTITY_COVERAGE_CHANGED')
    return out

def crm_index(snapshot, network):
    if str(snapshot.get('networkId'))!=network:raise ValueError('SNAPSHOT_NETWORK_CONFLICT')
    rec=snapshot['records'];clients={};names=defaultdict(set);phones=defaultdict(set);contactproof=defaultdict(list)
    for r in rec['clients']:
        rid=str(r['recordID'])
        if rid in clients:raise ValueError('CLIENT_ID_DUPLICATE')
        if str(r.get('network_id'))==network and active(r) and not r.get('merged_into_id') and not r.get('deleted_at') and not r.get('deletedAt'):
            clients[rid]=r
            if n:=exact_name(crm_name(r.get('full_name'))):names[n].add(rid)
    for r in rec['client_contacts']:
        cid=str(r.get('client_id'))
        if cid in clients and str(r.get('network_id'))==network and active(r) and r.get('kind')=='phone' and not r.get('deleted_at') and not r.get('deletedAt'):
            if p:=source_phone(r.get('normalized_value')):phones[p].add(cid);contactproof[(p,cid)].append({'contactId':str(r['recordID']),'contactRevision':r.get('revision')})
    runs={str(r['recordID']):r for r in rec.get('import_runs',[]) if str(r.get('network_id'))==network}
    links=defaultdict(list)
    for r in rec.get('external_ids',[]):
        if str(r.get('network_id'))==network and r.get('source_system')=='yclients' and r.get('entity_kind')=='clients' and r.get('target_module')=='clients':links[(str(r['source_tenant']),str(r['external_id']))].append(r)
    branches={}
    for tenant in TENANTS:
        found=[r for r in rec['branches'] if str(r.get('network_id'))==network and r.get('code')=='YC-'+tenant and active(r)]
        if len(found)!=1:raise ValueError('BRANCH_IDENTITY_UNIQUE_REQUIRED')
        branches[tenant]={'branchId':str(found[0]['recordID']),'branchRevision':found[0].get('revision')}
    return {'clients':clients,'names':names,'phones':phones,'contacts':contactproof,'runs':runs,'links':links,'branches':branches}

def choose(phone,name,idx):
    pc=set(idx['phones'].get(phone,set())) if phone else set()
    nc=set(idx['names'].get(name,set())) if name else set()
    if len(pc)>1:return None,'PHONE_AMBIGUOUS'
    if len(pc)==1:
        target=next(iter(pc))
        if name and target not in nc:return None,'PHONE_NAME_CONFLICT'
        return target,'UNIQUE_PHONE_AND_NAME' if name else 'UNIQUE_PHONE'
    if len(nc)>1:return None,'FULL_NAME_AMBIGUOUS'
    if len(nc)==1:return next(iter(nc)),'UNIQUE_EXACT_FULL_NAME'
    return None,'NO_EXACT_CANDIDATE'

def branch_source_index(source_clients,idx):
    eligible=defaultdict(list);checks=Counter();rows=[]
    for tenant,rowsource in source_clients.items():
        for r in rowsource:
            p=source_phone(r['fields'].get('phone'));n=exact_name(full_name(r))
            target,method=choose(p,n,idx);links=idx['links'].get((tenant,r['sourceKey']),[])
            proof=None
            if target and len(links)==1 and str(links[0].get('target_record_id'))==target and run_provenance(links[0],r,idx['runs'])=='succeeded_run_has_exact_xls_sha':
                l=links[0];proof={'sourceClientRowKey':r['sourceKey'],'sourceClientFileSHA256':r['sourceFileSha256'],'sourceClientExcelRow':r['excelRow'],
                    'mappingId':str(l['recordID']),'mappingRevision':l.get('revision'),'importRunId':str(l.get('import_run_id')),
                    'targetClientId':target,'targetClientRevision':idx['clients'][target].get('revision'),**idx['branches'][tenant]}
                eligible[(tenant,target)].append(proof);checks['EXACT_IMPORT_CHAIN']+=1
            else:checks['NO_EXACT_IMPORT_CHAIN']+=1
            rows.append({'sourceBranchId':tenant,'sourceClientRowKey':r['sourceKey'],'sourceClientFileSHA256':r['sourceFileSha256'],'excelRow':r['excelRow'],
                'normalizedPhone':p,'exactNormalizedFullName':n,'candidateClientId':target,'method':method,'importChain':proof})
    return eligible,rows,dict(checks)

def match_owner(row,idx,eligible):
    if row.get('excluded'):return {'status':'HOLD','reason':'EXCLUDED_SOURCE_TYPE','targetClientId':None}
    if row.get('buyerPhoneConflict'):return {'status':'HOLD','reason':'SOURCE_PHONE_CONFLICT','targetClientId':None}
    target,method=choose(row.get('buyerPhone'),row.get('buyerName'),idx)
    if not target:return {'status':'HOLD','reason':method,'targetClientId':None}
    chain=eligible.get((row['sourceBranchId'],target),[])
    if not chain:
        if row.get('allowNetworkPhoneCandidate') and method=='UNIQUE_PHONE':
            aliases=[{'sourceBranchId':tenant,'externalId':key,'mappingId':str(link['recordID']),'mappingRevision':link.get('revision'),'importRunId':str(link.get('import_run_id'))}
                for (tenant,key),links in idx['links'].items() for link in links if str(link.get('target_record_id'))==target]
            return {'status':'REVIEWABLE_NETWORK_PHONE_CANDIDATE','reason':'UNIQUE_PHONE_NEEDS_CURRENT_IDENTITY_READ','method':method,
                'targetClientId':target,'targetClientRevision':idx['clients'][target].get('revision'),
                'phoneContactEvidence':idx['contacts'].get((row.get('buyerPhone'),target),[]),'networkSourceAliasEvidence':aliases,
                'purchaseBranchImportChainMissing':True,'needsNativeCurrentIdentityRead':True,'canActivate':False,'expiryConfirmed':False,
                'originalPurchaserImmutableProven':False,'proofRole':'user_authorized_network_unique_phone_candidate'}
        return {'status':'HOLD','reason':'BRANCH_IMPORT_CHAIN_MISSING','networkUniqueCandidateClientId':target,'targetClientId':None,'method':method}
    return {'status':'REVIEWABLE_MATCH','reason':method,'targetClientId':target,'targetClientRevision':idx['clients'][target].get('revision'),
            'sourceImportEvidence':chain,'phoneContactEvidence':idx['contacts'].get((row.get('buyerPhone'),target),[]),
            'proofRole':'user_authorized_historical_phone_or_exact_name_matching','originalPurchaserImmutableProven':False,
            'canActivate':False,'expiryConfirmed':False}

def diff_records(old,new,key,fields):
    before={r[key]:r for r in old};after={r[key]:r for r in new}
    if len(before)!=len(old) or len(after)!=len(new):raise ValueError('DUPLICATE_STABLE_SOURCE_ID')
    delta=[]
    for k in sorted(set(before)|set(after)):
        a,b=before.get(k),after.get(k)
        changes=[f for f in fields if a is not None and b is not None and a.get(f)!=b.get(f)]
        if a is None:kind='NEW_REQUIRES_REVIEW'
        elif b is None:kind='NOT_OBSERVED_NOT_DELETED'
        elif changes:kind='CHANGED_REQUIRES_RECONCILIATION'
        else:kind='UNCHANGED_PRESERVE_CURRENT_NO_TOPUP'
        delta.append({key:k,'kind':kind,'changedFields':changes,'canApply':False,'monetaryWrites':0})
    return delta

def finance_diff(old,new):
    a=Counter((r['sourceBranchId'],r['contentHash']) for r in old);b=Counter((r['sourceBranchId'],r['contentHash']) for r in new)
    return {'unchangedRows':sum((a&b).values()),'unmatchedFreshRows':sum((b-a).values()),'unmatchedPreviousRows':sum((a-b).values()),
            'identityComplete':False,'newPaymentsAuthorized':False,'missingDoesNotMeanDeleted':True}

def verify_previous(folder):
    p=Path(folder)
    if p.is_symlink() or not p.is_dir():raise ValueError('PREVIOUS_NOT_PHYSICAL')
    m=json.loads((p/'manifest.json').read_text())
    if m.get('format')!=FORMAT or m.get('batchId')!=sha(compact(m['identity'])):raise ValueError('PREVIOUS_MANIFEST_INVALID')
    for name,pin in m['artifacts'].items():
        if Path(name).name!=name or (p/name).is_symlink() or sha((p/name).read_bytes())!=pin:raise ValueError('PREVIOUS_ARTIFACT_CHANGED')
    return m

def prepare(config,output_root,previous=None,previous_manifest_sha256=None):
    required={'format','networkId','snapshot','certificateXls','certificateInventory','certificateParser','clients','finance'}
    if set(config)!=required or config['format']!=FORMAT or not re.fullmatch(r'[1-9][0-9]*',config['networkId']):raise ValueError('CONFIG_INVALID')
    if {x['sourceBranchId'] for x in config['clients']}!=TENANTS or len(config['clients'])!=4:raise ValueError('CLIENT_FOUR_BRANCHES_REQUIRED')
    if {x['sourceBranchId'] for x in config['finance']}!=TENANTS or len(config['finance'])!=4:raise ValueError('FINANCE_FOUR_BRANCHES_REQUIRED')
    if previous and sha((Path(previous)/'manifest.json').read_bytes())!=previous_manifest_sha256:raise ValueError('PREVIOUS_MANIFEST_PIN_REQUIRED')
    old=verify_previous(previous) if previous else None
    if old and old['identity']['networkId']!=config['networkId']:raise ValueError('PREVIOUS_NETWORK_CONFLICT')
    refs=[config[k] for k in ('snapshot','certificateXls','certificateInventory','certificateParser')]+[x['file'] for k in ('clients','finance') for x in config[k]]
    for ref in refs:read_pin(ref)
    identity={'networkId':config['networkId'],'inputs':sorted([{'sha256':r['sha256'],'role':k} for k in ('snapshot','certificateXls','certificateInventory','certificateParser') for r in [config[k]]]+[{'sha256':x['file']['sha256'],'role':k+':'+x['sourceBranchId']} for k in ('clients','finance') for x in config[k]],key=lambda x:x['role']),
        'scriptSHA256':sha(Path(__file__).read_bytes()),'legacyParserSHA256':sha((ROOT/'scripts/migration/yclients/stage_legacy_xls.py').read_bytes()),
        'helperSHA256':{name:sha((ROOT/'scripts/migration'/name).read_bytes()) for name in ['stage_legacy_xls.py','audit_package_owners.py','prepare_package_owner_plan.py','resolve_legacy_visits.py','package_owner_aliases.py']},
        'previousManifestSHA256':sha((Path(previous)/'manifest.json').read_bytes()) if previous else None}
    batch=sha(compact(identity));dest=Path(output_root)/batch
    Path(output_root).mkdir(parents=True,mode=0o700,exist_ok=True)
    if Path(output_root).is_symlink() or Path(output_root).stat().st_mode&0o077:raise ValueError('OUTPUT_NOT_PRIVATE')
    if dest.exists():
        m=verify_previous(dest)
        if m['identity']!=identity:raise ValueError('REPEAT_CONTEXT_CHANGED')
        return {**json.loads((dest/'summary.json').read_text()),'reused':True,'outputDirectory':str(dest)}
    snapshot=json.loads(read_pin(config['snapshot'])[1]);idx=crm_index(snapshot,config['networkId'])
    inventory=json.loads(read_pin(config['certificateInventory'])[1]);parser=load_parser(config['certificateParser'])
    source_clients={};finance=[];diagnostic=io.StringIO()
    with redirect_stdout(diagnostic),redirect_stderr(diagnostic):
        for entry in config['clients']:
            p,b=read_pin(entry['file']);source_clients[entry['sourceBranchId']]=parse_clients(_load_sheet(p,'clients'),sha(b),entry['sourceBranchId'])
        for entry in config['finance']:
            p,b=read_pin(entry['file']);rows,_=parse_finance(_load_sheet(p,'finance'),sha(b))
            for r in rows:r['sourceBranchId']=entry['sourceBranchId']
            finance.extend(rows)
        certs=registry_rows(config['certificateXls'],inventory,parser)
    eligible,clientmatches,chaincounts=branch_source_index(source_clients,idx)
    matched=[]
    for r in certs:
        m=match_owner(r,idx,eligible);matched.append({**r,'matching':m,'matchingProofSHA256':sha(compact({'sourceId':r['stableSourceId'],'branch':r['sourceBranchId'],'sourceBuyerCellEvidence':r['sourceBuyerCellEvidence'],'snapshotSHA256':config['snapshot']['sha256'],'matching':m}))})
    finances=[]
    for r in finance:
        p,n,conflict=identity_text(r['fields'].get('counterparty'))
        m=match_owner({'sourceBranchId':r['sourceBranchId'],'buyerPhone':p,'buyerName':n,'buyerPhoneConflict':conflict},idx,eligible)
        finances.append({'sourceBranchId':r['sourceBranchId'],'fileRowProvenance':r['sourceKey'],'sourceFileSHA256':r['sourceFileSha256'],'excelRow':r['excelRow'],'contentHash':r['contentHash'],
            'sourceTransactionId':None,'documentNumber':r['fields'].get('document_number'),'occurredAtLocal':r['fields'].get('occurred_at_local'),'amountMinor':str(r['amountMinor']),
            'purpose':r['fields'].get('purpose'),'counterpartyExactName':n,'counterpartyNormalizedPhone':p,'matching':m,'canCreatePayment':False})
    previouscert=[];previousfinance=[]
    if previous:
        previouscert=json.loads((Path(previous)/'certificates-private.json').read_text());previousfinance=json.loads((Path(previous)/'finance-private.json').read_text())
    delta=diff_records(previouscert,matched,'stableSourceId',['sourceBranchId','sourceTypeId','sourceCodeSHA256','currentBalanceMinor','nominalMinor','sourceState','soldAtLocal','expiryLocalMinuteObserved','redemptions','buyerPhone','buyerName','matching'])
    perbranch={}
    for tenant in sorted(TENANTS):
        cc=[r for r in matched if r['sourceBranchId']==tenant];ff=[r for r in finances if r['sourceBranchId']==tenant]
        perbranch[tenant]={'sourceClients':len(source_clients[tenant]),'certificateRows':len(cc),'reviewableCertificateMatches':sum(r['matching']['status'].startswith('REVIEWABLE_') for r in cc),
            'certificateReasons':dict(Counter(r['matching']['reason'] for r in cc)),'financeRows':len(ff),'reviewableFinanceClientLinks':sum(r['matching']['status']=='REVIEWABLE_MATCH' for r in ff)}
    summary={'format':FORMAT,'state':'SOURCE_ONLY_DRY_RUN_REQUIRES_ROOT_REVIEW','batchId':batch,'networkId':config['networkId'],'snapshotCapturedAt':snapshot.get('capturedAt'),
        'sourceClientRows':len(clientmatches),'eligibleImportedClients':len({target for tenant,target in eligible}),'branchImportChainRows':chaincounts,
        'certificateRows':len(matched),'reviewableCertificateMatches':sum(r['matching']['status'].startswith('REVIEWABLE_') for r in matched),
        'certificateBranchBoundMatches':sum(r['matching']['status']=='REVIEWABLE_MATCH' for r in matched),
        'certificateNetworkPhoneNeedsCurrentRead':sum(r['matching']['status']=='REVIEWABLE_NETWORK_PHONE_CANDIDATE' for r in matched),'certificateReasons':dict(Counter(r['matching']['reason'] for r in matched)),
        'certificateMatchingMethods':dict(Counter(r['matching'].get('method',r['matching']['reason']) for r in matched)),'perBranch':perbranch,
        'financeRows':len(finances),'reviewableFinanceClientLinks':sum(r['matching']['status']=='REVIEWABLE_MATCH' for r in finances),'financeReasons':dict(Counter(r['matching']['reason'] for r in finances)),
        'financeDelta':finance_diff(previousfinance,finances),'certificateDeltaCounts':dict(Counter(x['kind'] for x in delta)),
        'certificateSourcePositiveActivated':sum(int(x['currentBalanceMinor'])>0 and x['sourceState']=='Активирован' for x in matched),
        'certificateNetworkUniquePositiveActivated':sum(int(x['currentBalanceMinor'])>0 and x['sourceState']=='Активирован' and x['matching']['status'].startswith('REVIEWABLE_') for x in matched),
        'certificateBranchBoundPositiveActivated':sum(int(x['currentBalanceMinor'])>0 and x['sourceState']=='Активирован' and x['matching']['status']=='REVIEWABLE_MATCH' for x in matched),
        'certificateBranchBoundPositive':sum(int(x['currentBalanceMinor'])>0 and x['matching']['status']=='REVIEWABLE_MATCH' for x in matched),
        'individualExpiryConfirmed':0,'monetaryWrites':0,'crmWrites':0,'canApply':False,'newPaymentsAuthorized':False,'reused':False,
        'parserDiagnosticCaptured':bool(diagnostic.getvalue()),'xlrdVersion':__import__('xlrd').__version__}
    dest.mkdir(mode=0o700);artifacts={}
    outputs={'certificates-private.json':compact(matched),'finance-private.json':compact(finances),'source-client-matches-private.json':compact(clientmatches),
        'certificate-diff-private.json':compact(delta),'summary.json':compact(summary),'parser-diagnostic-private.log':diagnostic.getvalue().encode() or b'No diagnostic\n'}
    for name,b in outputs.items():private_write(dest/name,b+b'\n');artifacts[name]=sha(b+b'\n')
    manifest={'format':FORMAT,'batchId':batch,'identity':identity,'inputPathsAndPins':refs,'artifacts':artifacts,'canApply':False,'monetaryWrites':0}
    private_write(dest/'manifest.json',compact(manifest)+b'\n')
    return {**summary,'outputDirectory':str(dest)}

def main():
    a=argparse.ArgumentParser(description=__doc__);a.add_argument('--config',required=True,type=Path);a.add_argument('--output-root',required=True,type=Path);a.add_argument('--previous',type=Path);a.add_argument('--previous-sha256');args=a.parse_args()
    try:
        result=prepare(json.loads(args.config.read_text()),args.output_root,args.previous,args.previous_sha256);print(json.dumps(result,ensure_ascii=False))
    except Exception:
        print(json.dumps({'error':'SOURCE_RECONCILIATION_HOLD','crmWrites':0,'monetaryWrites':0}));raise SystemExit(1)
if __name__=='__main__':main()
