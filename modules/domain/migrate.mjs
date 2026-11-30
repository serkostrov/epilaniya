import {readFileSync} from 'node:fs';
import {Database,identifier} from './store.mjs';
import {fileURLToPath} from 'node:url';
import {ensureQueryIndexes} from './query-indexes.mjs';
import {ensureReportStorage} from './reporting/report-storage.mjs';
export async function migrate(db) {
  await db.transaction(async tx=>{
    await tx.query(`CREATE SEQUENCE IF NOT EXISTS epilaniya_record_id_seq START 8000000000000000000`);
    await tx.query(`CREATE TABLE IF NOT EXISTS epilaniya_command_receipts (network_id bigint NOT NULL, operation_key text NOT NULL, actor_id bigint NOT NULL, command text NOT NULL, request_hash text NOT NULL, operation_id bigint, status integer, response jsonb, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(network_id,operation_key))`);
    await tx.query(`CREATE TABLE IF NOT EXISTS epilaniya_access_changes (id bigint PRIMARY KEY,network_id bigint NOT NULL,actor_id bigint NOT NULL,request jsonb NOT NULL,state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','applying','applied','failed')),attempts integer NOT NULL DEFAULT 0,next_attempt_at timestamptz NOT NULL DEFAULT now(),result jsonb,error jsonb,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now())`);
    await tx.query(`CREATE TABLE IF NOT EXISTS epilaniya_slot_locks (reservation_id bigint PRIMARY KEY, network_id bigint NOT NULL, branch_id bigint NOT NULL, resource_key text NOT NULL, starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, hold_expires_at timestamptz, CHECK(starts_at<ends_at))`);
    await tx.query('CREATE EXTENSION IF NOT EXISTS btree_gist');
    await tx.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='epilaniya_slot_no_overlap') THEN ALTER TABLE epilaniya_slot_locks ADD CONSTRAINT epilaniya_slot_no_overlap EXCLUDE USING gist (network_id WITH =,resource_key WITH =,tstzrange(starts_at,ends_at,'[)') WITH &&); END IF; END $$`);
    // Native metadata creates tables. These indexes also protect ordinary API writes.
    for(const [handle,m] of Object.entries(tx.registry.modules??{})){
      if(!m.moduleID)continue;
      for(const [index,keys] of (m.uniqueKeys??[]).entries()) {
        const columns=Array.isArray(keys)?keys:String(keys).split('+');
        if(!columns.every(k=>m.fields.some(f=>f.name===k)))continue;
        const expressions=columns.map(k=>`("values"->'${k}'->>0)`).join(',');
        await tx.query(`CREATE UNIQUE INDEX IF NOT EXISTS ${identifier('epi_uq_'+handle+'_'+index)} ON ${identifier(m.table)} (${expressions}) WHERE deleted_at IS NULL AND rel_module=${BigInt(m.moduleID)}`);
      }
    }
    await tx.query(readFileSync(new URL('../../migrations/domain/0005_call_recordings.sql', import.meta.url), 'utf8'));
    await tx.query(readFileSync(new URL('../../migrations/domain/0006_sipout_cdr_cursors.sql', import.meta.url), 'utf8'));
    await tx.query(readFileSync(new URL('../../migrations/domain/0007_network_call_recordings.sql', import.meta.url), 'utf8'));
    await tx.query(readFileSync(new URL('../../migrations/domain/0009_client_bonus_ledger.sql', import.meta.url), 'utf8'));
    await tx.query(readFileSync(new URL('../../migrations/domain/0010_client_bonus_card_policy.sql', import.meta.url), 'utf8'));
    await tx.query(readFileSync(new URL('../../migrations/domain/0011_client_bonus_allocations.sql', import.meta.url), 'utf8'));
    await tx.query(readFileSync(new URL('../../migrations/domain/0012_payroll_bonus_basis.sql', import.meta.url), 'utf8'));
    await tx.query(readFileSync(new URL('../../migrations/domain/0016_gift_wheel.sql', import.meta.url), 'utf8'));
    await ensureReportStorage(tx);
    await ensureQueryIndexes(tx);
  });
}
if(process.argv[1]===fileURLToPath(import.meta.url)){const db=new Database();try{await migrate(db);console.log('Domain schema ready');}finally{await db.close();}}
