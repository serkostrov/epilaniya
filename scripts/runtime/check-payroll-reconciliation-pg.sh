#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
workdir=$(mktemp -d /private/tmp/payroll-pg-XXXXXX)
trap 'pg_ctl -D "$workdir/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$workdir"' EXIT
initdb -D "$workdir/data" -A trust -U payroll --no-locale >/dev/null
pg_ctl -D "$workdir/data" -o "-k $workdir -c listen_addresses='' -p 57438" -l "$workdir/log" start >/dev/null
PGHOST="$workdir" PGPORT=57438 PGUSER=payroll PGDATABASE=postgres node --input-type=module -e 'import pg from "pg"; import {reportClientBatches} from "./modules/domain/reporting/report-candidates.mjs"; import {definitions} from "./modules/domain/config.mjs"; const pool=new pg.Pool();const c=await pool.connect();try{await c.query("CREATE TABLE records (id bigint,rel_module bigint,rel_namespace bigint,deleted_at timestamptz,\"values\" jsonb)");await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ");await c.query("SET TRANSACTION READ ONLY");const keys=Object.keys(definitions);const tx={networkId:"1",registry:{namespaceID:"1"},module(h){return {moduleID:String(keys.indexOf(h)+1),table:"records"}},query:(q,a)=>c.query(q,a)};let count=0;for await(const batch of reportClientBatches(tx,{start:"2026-10-01T00:00:00Z",end:"2026-11-01T00:00:00Z"},{employeeId:"30",readOnly:true}))count+=batch.length;await c.query("COMMIT");console.log(`PostgreSQL read-only candidate query passed; rows=${count}`)}finally{c.release();await pool.end()}'
