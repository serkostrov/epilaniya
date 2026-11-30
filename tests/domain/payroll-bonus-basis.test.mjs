import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { parsePayrollBonusBasisQuery, readPayrollBonusBasis, publishPayrollBonusBasis } from '../../modules/domain/payroll/payroll-bonus-basis.mjs';
import { loadPayrollBonusAllocations } from '../../modules/domain/payroll/payroll-payment-proof.mjs';
import { buildCrmYclientsPayroll } from '../../modules/domain/payroll/payroll-crm-facts.mjs';
import { authorizeStoredReceiptReplay } from '../../modules/domain/operations/stored-receipt-replay.mjs';
import { localDateInZone } from '../../modules/domain/access/auth.mjs';
import { definitions } from '../../modules/domain/config.mjs';
import { encode } from '../../modules/domain/store.mjs';
import { fixture, row } from './payroll-crm-fixture.mjs';

const url = process.env.EPILANIYA_SYNTHETIC_PAYROLL_PG_URL;
const moment = '2026-10-05T10:00:00.000Z';
const allocation = (id, values) => row(id, { client_id:'50', branch_id:'20', visit_id:'101', sale_id:'900',
  sale_item_id:'901', receivable_id:'902', card_id:'80', entry_id:'81', amount_minor:'4000', effective_at:moment,
  operation_id:'190', card_client_id:'50', entry_kind:'debit', entry_source_type:'redemption', entry_amount_minor:'-4000',
  entry_total_minor:'4000', entry_matches:true, ...values });

async function settled({ bonus = '4000' } = {}) {
  const f = await fixture(), delivery = f.service('110', '1', '12500');
  const cash = String(10000n-BigInt(bonus));
  f.data.visits[0].recordID='101';
  Object.assign(f.data.visit_items[0], { recordID:'111',visit_id:'101',sale_item_id:'901',discount_bps:'2000',final_amount_minor:'10000' });
  Object.assign(delivery, { visit_id:'101',visit_item_id:'111',sale_item_id:'901',occurred_at:moment });
  f.data.sales.push(row('900',{state:'posted',client_id:'50',branch_id:'20',visit_id:'101'}));
  f.data.sale_items.push(row('901',{sale_id:'900',kind:'service',service_id:'70',quantity:'1',final_amount_minor:'10000'}));
  f.data.receivables=[row('902',{sale_item_id:'901',client_id:'50',origin_branch_id:'20',amount_minor:'10000',
    allocated_minor:cash,bonus_covered_minor:bonus,outstanding_minor:'0',cancelled_minor:'0'})];
  f.data.bonus_allocations=[allocation('82',{amount_minor:bonus,entry_amount_minor:`-${bonus}`,entry_total_minor:bonus})];
  f.data.money_movements=cash==='0' ? [] : [row('903',{client_id:'50',visit_id:'101',state:'posted',kind:'receipt',
    amount_minor:cash,occurred_at:moment,posted_at:moment})];
  f.data.payment_allocations=cash==='0' ? [] : [row('904',{receivable_id:'902',money_movement_id:'903',amount_minor:cash,allocated_at:moment})];
  const policy=(basis,effectiveFrom,version)=>({ branchId:'20',schemeId:f.options.scheme.recordID,version,basis,effectiveFrom,operationId:`10${version}` });
  const calculate=()=>buildCrmYclientsPayroll(f.data,{...f.options,requirePaymentProof:true,paymentAsOf:Date.parse('2026-10-14T00:00:00Z')});
  return {...f,policy,calculate,delivery};
}

test('bonus service uses the effective basis on the local service day, after ordinary discounts', async () => {
  const f=await settled();
  f.data.payroll_bonus_basis=[f.policy('net_service_price','2026-10-01',1),f.policy('paid_money','2026-10-06',2)];
  const [earlier]=f.calculate().lines;
  assert.equal(earlier.base_minor,'10000');
  assert.equal(earlier.amount_minor,'1000');
  assert.equal(earlier.parameters_snapshot_json.bonusCommissionPolicy.version,1);
  assert.deepEqual(earlier.parameters_snapshot_json.paymentCoverage,{moneyMinor:'6000',certificateMinor:'0',bonusMinor:'4000'});
  f.data.visits[0].starts_at='2026-10-05T21:15:00.000Z';
  const [later]=f.calculate().lines;
  assert.equal(later.parameters_snapshot_json.workDate,'2026-10-06');
  assert.equal(later.base_minor,'6000');
  assert.equal(later.amount_minor,'600');
  assert.equal(later.parameters_snapshot_json.bonusCommissionPolicy.version,2);
});

test('fully bonus-paid service has positive commission or confirmed zero from the chosen basis', async () => {
  const f=await settled({bonus:'10000'});
  f.data.payroll_bonus_basis=[f.policy('net_service_price','2026-10-01',1)];
  assert.equal(f.calculate().total_minor,'1000');
  f.data.payroll_bonus_basis=[f.policy('paid_money','2026-10-01',1)];
  const result=f.calculate();
  assert.equal(result.total_minor,'0');
  assert.equal(result.lines[0].parameters_snapshot_json.noFact,undefined);
  assert.equal(result.lines[0].parameters_snapshot_json.paymentCoverage.moneyMinor,'0');
});

test('unconfirmed or missing bonus proof and missing dated policy do not create payable amounts', async () => {
  const f=await settled();
  assert.throws(f.calculate,{code:'PAYROLL_BONUS_BASIS_REQUIRED'});
  const preview=buildCrmYclientsPayroll(f.data,{...f.options,requirePaymentProof:true,collectUnconfirmed:true});
  assert.equal(preview.lines.length,0);
  assert.equal(preview.issues[0].code,'PAYROLL_BONUS_BASIS_REQUIRED');
  f.data.payroll_bonus_basis=[f.policy('paid_money','2026-10-01',1)];
  f.data.bonus_allocations[0].entry_matches=false;
  assert.throws(f.calculate,{code:'PAYROLL_BONUS_SETTLEMENT_UNCONFIRMED'});
  f.data.bonus_allocations=[];
  assert.throws(f.calculate,{code:'PAYROLL_BONUS_SETTLEMENT_UNCONFIRMED'});
});

test('a full bonus-only refund reverses the original commission with the original policy', async () => {
  const f=await settled({bonus:'10000'});
  f.data.payroll_bonus_basis=[f.policy('net_service_price','2026-10-01',1),f.policy('paid_money','2026-10-06',2)];
  const refundAt='2026-10-07T13:00:00.000Z';
  Object.assign(f.data.receivables[0],{bonus_covered_minor:'0',cancelled_minor:'10000'});
  f.data.refunds=[row('710',{state:'posted',branch_id:'20',client_id:'50',sale_id:'900',operation_id:'191',bonus_restored_minor:'10000'})];
  f.data.refund_items=[row('711',{refund_id:'710',sale_item_id:'901',quantity:'1',refund_minor:'0',bonus_restored_minor:'10000'})];
  f.data.bonus_allocations.push(allocation('83',{amount_minor:'10000',effective_at:refundAt,operation_id:'191',
    entry_id:'84',entry_kind:'reversal',entry_source_type:'refund_restore:711',entry_amount_minor:'10000',entry_total_minor:'10000',reverses_id:'82',refund_item_id:'711'}));
  f.data.service_deliveries.push({...f.delivery,recordID:'112',reverses_id:'110',operation_id:'191',occurred_at:refundAt});
  const {lines}=f.calculate();
  assert.deepEqual(lines.map(line=>[line.amount_minor,line.parameters_snapshot_json.bonusCommissionPolicy.version]),[['1000',1],['-1000',1]]);
  f.data.bonus_allocations[1].refund_item_id='712';
  assert.throws(f.calculate,{code:'PAYROLL_BONUS_SETTLEMENT_UNCONFIRMED'});
});

test('the basis API accepts only one explicit network, branch and scheme', () => {
  assert.deepEqual(parsePayrollBonusBasisQuery(new URLSearchParams('networkId=1&branchId=2&schemeId=3')),
    {networkId:'1',branchId:'2',schemeId:'3'});
  assert.throws(()=>parsePayrollBonusBasisQuery(new URLSearchParams('networkId=1&branchId=2&branchId=3')),
    {code:'PAYROLL_BONUS_BASIS_CONTEXT'});
});

test('PostgreSQL stores scope-safe dated versions and proves split ledger entries', {skip:!url}, async () => {
  const target=new URL(url);
  assert.ok(['localhost','127.0.0.1','[::1]'].includes(target.hostname) && target.pathname==='/synthetic_payroll');
  const sql=new pg.Client({connectionString:url});
  await sql.connect();
  try {
    await sql.query('BEGIN');
    for (const name of ['0008_payroll_service_projection','0009_client_bonus_ledger','0011_client_bonus_allocations','0012_payroll_bonus_basis']) {
      await sql.query(await readFile(new URL(`../../migrations/domain/${name}.sql`,import.meta.url),'utf8'));
    }
    await sql.query(`CREATE TABLE public.payroll_test_native (id bigint PRIMARY KEY, rel_module bigint, rel_namespace bigint,
      revision integer, created_at timestamptz, updated_at timestamptz, deleted_at timestamptz, owned_by bigint, meta jsonb, values jsonb);
      INSERT INTO public.epilaniya_payroll_source_tracking VALUES (1,'fixture');`);
    const tx={networkId:'1',operationId:'90',registry:{namespaceID:'99'},
      query:(query,args)=>sql.query(query,args),lock:key=>sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[key]),
      module:handle=>({moduleID:'55',table:'payroll_test_native',definition:definitions[handle]}),
      get:async(handle,id)=>({recordID:id,module:handle,network_id:'1',active:true,timezone:'Europe/Moscow',
        publication_state:'published',calculation_mode:'yclients_v1',effective_from:'2025-01-01T00:00:00.000Z'}),
      list:async()=>[{network_id:'1',branch_id:'20'}]};
    const actor={networkId:'1',id:'10',branches:['20'],allowedActions:['WF-24','WF-41'],access:{
      readableModules:['motivation_schemes','payroll_scheme_rules'],editableModules:['motivation_schemes']}};
    const today=localDateInZone('Europe/Moscow');
    const yesterday=new Date(Date.parse(`${today}T00:00:00Z`)-86400000).toISOString().slice(0,10);
    const tomorrow=new Date(Date.parse(`${today}T00:00:00Z`)+86400000).toISOString().slice(0,10);
    const request={networkId:'1',action:'bonus_basis_publish',values:{branchId:'20',schemeId:'30',effectiveFrom:yesterday,
      expectedVersion:0,bonusCommissionBasis:'paid_money'}};
    const saved=await publishPayrollBonusBasis(tx,actor,request);
    assert.equal(saved.basis.version,1);
    assert.equal(saved.basis.effectiveFrom,yesterday);
    assert.deepEqual(await authorizeStoredReceiptReplay(tx,actor,'WF-41',request,saved),saved);
    await assert.rejects(authorizeStoredReceiptReplay(tx,{...actor,allowedActions:['WF-41']},'WF-41',request,saved),{code:'ROLE_FORBIDDEN'});
    await assert.rejects(publishPayrollBonusBasis(tx,actor,request),{code:'REVISION_CONFLICT'});
    await sql.query(`INSERT INTO public.payroll_test_native VALUES (2,55,99,1,now(),NULL,NULL,10,'{}',$1)`,[
      JSON.stringify(encode('payroll_periods',{network_id:'1',state:'closed',period_from:today,period_to:tomorrow}))]);
    tx.operationId='91';
    const future={...request,values:{...request.values,effectiveFrom:tomorrow,expectedVersion:1,bonusCommissionBasis:'net_service_price'}};
    await assert.rejects(publishPayrollBonusBasis(tx,actor,future),{code:'PAYROLL_PERIOD_CLOSED'});
    await sql.query('DELETE FROM public.payroll_test_native');
    await publishPayrollBonusBasis(tx,actor,future);
    const view=await readPayrollBonusBasis(tx,actor,{networkId:'1',branchId:'20',schemeId:'30'});
    assert.equal(view.current.basis,'paid_money');
    assert.equal(view.latest.basis,'net_service_price');
    assert.equal(view.editable,true);

    await sql.query(`INSERT INTO public.epilaniya_client_bonus_cards
      (id,network_id,client_id,type,name,status,source_system,source_tenant,source_card_id) VALUES (80,1,50,'bonus','fixture','active','crm','native','80');
      INSERT INTO public.epilaniya_client_bonus_entries
      (id,network_id,card_id,branch_id,kind,amount_minor,effective_at,actor_id,reason,operation_id,source_system,source_tenant,source_type)
      VALUES (81,1,80,20,'debit',-5000,'${moment}',10,'fixture',190,'crm','native','redemption');
      INSERT INTO public.epilaniya_bonus_allocations
      (id,network_id,client_id,branch_id,visit_id,sale_id,sale_item_id,receivable_id,card_id,entry_id,amount_minor,effective_at,operation_id)
      VALUES (82,1,50,20,101,900,901,902,80,81,4000,'${moment}',190), (83,1,50,20,101,900,907,908,80,81,1000,'${moment}',190);`);
    const [proof]=await loadPayrollBonusAllocations(tx,['902']);
    assert.equal(proof.entry_matches,true);
    assert.equal(proof.entry_total_minor,'5000');
    const facts=await settled();facts.data.bonus_allocations=[proof];
    facts.data.payroll_bonus_basis=[facts.policy('paid_money','2026-10-01',1)];
    assert.equal(facts.calculate().total_minor,'600');
    assert.equal((await sql.query('SELECT count(*)::int AS count FROM public.epilaniya_payroll_source_changes')).rows[0].count,1);
  } finally {
    await sql.query('ROLLBACK').catch(()=>{});
    await sql.end();
  }
});
