"""Synthetic, private verifier protocol tests; no customer exports are fixtures."""
from pathlib import Path
import hashlib, importlib.util, json, sys, tempfile, unittest
from unittest.mock import patch
ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'scripts/migration'))
spec=importlib.util.spec_from_file_location('finance_refresh_verifier',ROOT/'scripts/migration/yclients/verify_finance_refresh_source.py')
verifier=importlib.util.module_from_spec(spec);spec.loader.exec_module(verifier)

class RefreshVerifierTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        self.old=self.root/'baseline.xls';self.old.write_bytes(b'synthetic baseline bytes')
        self.new=self.root/'fresh.xls';self.new.write_bytes(b'synthetic fresh bytes')
        self.manifest=self.root/'manifest.json'
        self.rows=[{'sourceKey':'b'*64,'amountMinor':3000,'fields':{'occurred_at_local':'2026-01-02 10:00:00','purpose':'income'}},{'sourceKey':'c'*64,'amountMinor':-500,'fields':{'occurred_at_local':'2026-01-02 10:00:01','purpose':'expense'}}]
        self.baseline=[{'sourceKey':'a'*64,'amountMinor':10000,'fields':{'occurred_at_local':'2026-01-01 10:00:00','purpose':'income'}}]
        for i,row in enumerate(self.baseline+self.rows):
            row.update(sourceKind='yclients_finance_report',sourceIdKind='synthetic_file_row',sourceFileSha256='d'*64,sourceBranchYclientsId=None,excelRow=i+2,contentHash='e'*64)
            row['fields'].update(cashbox='Synthetic cash',amount_rub='1.00',cash_balance_rub='1.00')
        self.body={'format':'epilaniya.finance-refresh-manifest.v1','parentPlanDigest':'f'*64,'rows':[{'tenant':'710247','classification':'candidate_create_after_baseline','freshKey':row['sourceKey']}for row in self.rows]}
        self.source={'baselineSha':hashlib.sha256(self.old.read_bytes()).hexdigest(),'freshSha':hashlib.sha256(self.new.read_bytes()).hexdigest(),'baselineRows':1,'freshRows':3,'baselineTotalMinor':'10000','baselineLastLocal':'2026-01-01 10:00:00','candidateCount':2,'candidateSignedMinor':'2500'}
        self.pins={'sources':{'710247':self.source},'parentPlanDigest':self.body['parentPlanDigest'],'candidateCount':2,'candidateDigest':verifier.digest(self.body['rows'])}
        self.save_manifest()
        self.request={'profile':'yclients-cash-source-refresh-v1','pins':self.pins,'sourceTenant':'710247','rows':[{'sourceKey':'c'*64}]}
        self.sheet=patch.object(verifier,'_load_sheet',side_effect=lambda path,_:path.name);self.sheet.start();self.addCleanup(self.sheet.stop)
        self.parser=patch.object(verifier,'parse_finance',side_effect=lambda sheet,_:(self.baseline,10000)if sheet=='baseline.xls'else(self.baseline+self.rows,12500));self.parser.start();self.addCleanup(self.parser.stop)
    def save_manifest(self):
        self.manifest.write_text(json.dumps(self.body,sort_keys=True,separators=(',',':')))
        self.pins['manifestSha256']=hashlib.sha256(self.manifest.read_bytes()).hexdigest()
    def verify(self):return verifier.verify(self.old,self.new,self.manifest,self.request)
    def test_selected_expense_exact_signed_totals_and_whole_baseline_proof(self):
        p=self.verify();self.assertEqual(p['candidateSignedMinor'],'2500');self.assertEqual(p['verified'][0]['amountMinor'],-500);self.assertEqual(len(p['baselineRows']),1);self.assertEqual(len(p['freshLedger']),3);self.assertEqual(len(p['candidateKeys']),2)
    def test_file_bytes_cannot_change_under_same_sha(self):
        for file in [self.old,self.new,self.manifest]:
            old=file.read_bytes();file.write_bytes(old+b' ')
            with self.assertRaises(ValueError):self.verify()
            file.write_bytes(old)
    def test_parent_candidate_digest_counts_and_manifest_shape_are_checked(self):
        for mutate in [lambda:self.body.update(parentPlanDigest='0'*64),lambda:self.body.update(extra='forbidden'),lambda:self.body['rows'].pop(),lambda:self.body['rows'][0].update(classification='unresolved_hold')]:
            self.setUp();mutate();self.save_manifest()
            with self.assertRaises(ValueError):self.verify()
    def test_even_unselected_candidate_must_follow_last_baseline_timestamp(self):
        self.rows[0]['fields']['occurred_at_local']='2025-12-31 10:00:00'
        with self.assertRaises(ValueError):self.verify()
    def test_changed_baseline_rows_total_or_last_source_timestamp_fail(self):
        for key,value in [('baselineRows',2),('baselineTotalMinor','10001'),('baselineLastLocal','2026-01-01 10:00:01')]:
            old=self.source[key];self.source[key]=value
            with self.assertRaises(ValueError):self.verify()
            self.source[key]=old
    def test_nonapproved_duplicate_and_extra_selected_fields_fail(self):
        for rows in [[{'sourceKey':'a'*64}],[{'sourceKey':'b'*64}]*2,[{'sourceKey':'b'*64,'amountMinor':1}],[]]:
            self.request['rows']=rows
            with self.assertRaises(ValueError):self.verify()

if __name__=='__main__':unittest.main()
