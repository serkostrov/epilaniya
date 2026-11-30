#!/usr/bin/env python3
"""Private verifier protocol. Only server-approved pins arrive via stdin."""
from pathlib import Path
import argparse, hashlib, io, json, sys
from contextlib import redirect_stdout
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.stage_legacy_xls import _load_sheet, parse_finance, digest

def check(condition):
    if not condition: raise ValueError("FINANCE_REFRESH_INVALID")

def verify(baseline, fresh, manifest_path, request):
    pins=request['pins']; tenant=request['sourceTenant']; source=pins['sources'][tenant]
    check(request['profile']=='yclients-cash-source-refresh-v1')
    for path,sha,limit in [(baseline,source['baselineSha'],32*1024*1024),(fresh,source['freshSha'],32*1024*1024),(manifest_path,pins['manifestSha256'],128*1024)]:
        check(path.is_file() and 0<path.stat().st_size<=limit)
        check(hashlib.sha256(path.read_bytes()).hexdigest()==sha)
    manifest=json.loads(manifest_path.read_text())
    check(set(manifest)=={'format','parentPlanDigest','rows'})
    check(manifest['format']=='epilaniya.finance-refresh-manifest.v1')
    check(manifest['parentPlanDigest']==pins['parentPlanDigest'])
    all_candidates=manifest['rows']
    check(len(all_candidates)==pins['candidateCount'] and digest(all_candidates)==pins['candidateDigest'])
    seen=set()
    for row in all_candidates:
        check(set(row)=={'tenant','classification','freshKey'} and row['classification']=='candidate_create_after_baseline')
        check(row['tenant'] in pins['sources'] and row['freshKey'] not in seen)
        seen.add(row['freshKey'])
    with redirect_stdout(io.StringIO()):
        old,old_total=parse_finance(_load_sheet(baseline,'finance'),source['baselineSha'])
        new,new_total=parse_finance(_load_sheet(fresh,'finance'),source['freshSha'])
    check(len(old)==source['baselineRows'] and len(new)==source['freshRows'])
    check(str(old_total)==source['baselineTotalMinor'])
    check(max(row['fields']['occurred_at_local'] for row in old)==source['baselineLastLocal'])
    indexed={r['sourceKey']:r for r in new}; check(len(indexed)==len(new))
    candidate_keys=[row['freshKey'] for row in all_candidates if row['tenant']==tenant]
    check(len(candidate_keys)==source['candidateCount'])
    candidates=[indexed[key] for key in candidate_keys]
    check(str(sum(r['amountMinor'] for r in candidates))==source['candidateSignedMinor'])
    check(all(r['fields']['occurred_at_local']>source['baselineLastLocal'] and r['fields']['purpose']!='Перевод средств' for r in candidates))
    requested=request['rows']; check(1<=len(requested)<=100)
    keys=[r['sourceKey'] for r in requested]
    check(all(set(r)=={'sourceKey'} for r in requested) and len(set(keys))==len(keys) and set(keys)<=set(candidate_keys))
    def ledger(rows):
        return [{**{k:r[k] for k in ['sourceKind','sourceIdKind','sourceKey','sourceFileSha256','sourceBranchYclientsId','excelRow','amountMinor','contentHash']},'fields':{k:r['fields'][k] for k in ['occurred_at_local','cashbox','purpose','amount_rub','cash_balance_rub']}} for r in rows]
    # Baseline originals stay private; the domain checks their exact posted provenance.
    return {'ok':True,'sourceTenant':tenant,'manifestSha256':pins['manifestSha256'],'candidateDigest':pins['candidateDigest'],
            'parentPlanDigest':pins['parentPlanDigest'],'baselineRows':old,'baselineLedger':ledger(old),'freshLedger':ledger(new),
            'freshTotalMinor':str(new_total),'candidateKeys':candidate_keys,'candidateSignedMinor':source['candidateSignedMinor'],
            'verified':[indexed[key] for key in keys]}

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--baseline-xls',type=Path,required=True);parser.add_argument('--fresh-xls',type=Path,required=True);parser.add_argument('--manifest',type=Path,required=True);args=parser.parse_args()
    try:
        raw=sys.stdin.buffer.read(128*1024+1);check(len(raw)<=128*1024)
        result=verify(args.baseline_xls,args.fresh_xls,args.manifest,json.loads(raw))
        data=json.dumps(result,ensure_ascii=False,separators=(',',':'));check(len(data.encode())<=32*1024*1024)
        print(data);return 0
    except Exception:
        print(json.dumps({'ok':False,'error':'FINANCE_REFRESH_SOURCE_VERIFICATION_FAILED'}));return 1

if __name__=='__main__':raise SystemExit(main())
