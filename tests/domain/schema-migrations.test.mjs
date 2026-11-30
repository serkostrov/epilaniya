import assert from 'node:assert/strict';
import {test} from 'node:test';
import {migrationPlan, runMigrations} from '../../scripts/deploy/schema_migrations.mjs';

const migrations = [
  {id:'0001_baseline',checksum:'a'.repeat(64),sql:'SELECT baseline_ready'},
  {id:'0002_add_field',checksum:'b'.repeat(64),sql:'ALTER TABLE fixture ADD COLUMN note text'},
];
const commit = 'c'.repeat(40);
function fixture(applied=[]) {
  const queries=[], state={applied:structuredClone(applied), exists:applied.length>0};
  let before;
  return {queries,state,async query(sql,args=[]) {
    queries.push({sql,args});
    if(sql.startsWith('BEGIN'))before=structuredClone(state);
    if(sql==='ROLLBACK')Object.assign(state,before);
    if(sql.includes('pg_try_advisory_xact_lock'))return {rows:[{acquired:true}]};
    if(sql.startsWith('SELECT to_regclass'))return {rows:[{relation:state.exists?'journal':null}]};
    if(sql.startsWith('SELECT id, checksum'))return {rows:structuredClone(state.applied)};
    if(sql.startsWith('CREATE TABLE'))state.exists=true;
    if(sql.startsWith('INSERT INTO'))state.applied.push({id:args[0],checksum:args[1]});
    return {rows:[]};
  }};
}

test('plan is read-only and does not create a journal on an existing DB',async()=>{
  const db=fixture();const result=await runMigrations(db,migrations);
  assert.equal(result.executed,0);assert.equal(result.pending.length,2);
  assert.equal(db.queries[0].sql,'BEGIN READ ONLY');assert.equal(db.state.exists,false);
  assert.ok(db.queries.every(({sql})=>!sql.startsWith('CREATE')&&!sql.startsWith('INSERT')&&!sql.startsWith('ALTER')));
});
test('apply is explicit, ordered, records checksums and is idempotent',async()=>{
  const db=fixture();const options={apply:true,through:'0002_add_field',commit};
  assert.equal((await runMigrations(db,migrations,options)).executed,2);
  const before=db.queries.length;
  assert.equal((await runMigrations(db,migrations,options)).executed,0);
  assert.ok(db.queries.slice(before).every(({sql})=>!sql.startsWith('ALTER')&&!sql.startsWith('INSERT')));
  assert.equal(db.state.applied.length,2);
});
test('missing target or commit refuses before connecting or writing',async()=>{
  for(const options of [{apply:true},{apply:true,through:'0001_baseline'},
    {apply:true,through:'missing',commit}]){
    const db=fixture();await assert.rejects(runMigrations(db,migrations,options));assert.equal(db.queries.length,0);
  }
});
test('unknown versions, modified checksums, gaps and downgrades are rejected',()=>{
  assert.throws(()=>migrationPlan(migrations,[{id:'0001_baseline',checksum:'changed'}]));
  assert.throws(()=>migrationPlan(migrations,[migrations[1]]));
  assert.throws(()=>migrationPlan(migrations,[...migrations,{id:'0003_unknown'}]));
  assert.throws(()=>migrationPlan(migrations,migrations,'0001_baseline'));
});
test('failed migration rolls back its journal and previous migrations in the batch',async()=>{
  const db=fixture(),query=db.query.bind(db);
  db.query=async(sql,args)=>{if(sql.startsWith('ALTER TABLE'))throw new Error('DDL failed');return query(sql,args);};
  await assert.rejects(runMigrations(db,migrations,{apply:true,through:'0002_add_field',commit}),/DDL failed/);
  assert.equal(db.queries.at(-1).sql,'ROLLBACK');assert.equal(db.state.applied.length,0);assert.equal(db.state.exists,false);
});
test('concurrent migration refuses before DDL',async()=>{
  const db=fixture(),query=db.query.bind(db);
  db.query=async(sql,args)=>sql.includes('pg_try_advisory_xact_lock')?{rows:[{acquired:false}]}:query(sql,args);
  await assert.rejects(runMigrations(db,migrations,{apply:true,through:'0001_baseline',commit}),/Another schema/);
  assert.ok(db.queries.every(({sql})=>!sql.startsWith('CREATE')&&!sql.startsWith('INSERT')));
});
