import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {ROOT} from '../config.mjs';
import {requireThat} from '../errors.mjs';

/** A reference alone is insufficient: require the private, readable backup pair. */
export function verifyMigrationBackup(reference){
 const prefix=path.join(ROOT,'.runtime/backups')+path.sep;
 requireThat(typeof reference==='string'&&reference.startsWith(prefix)&&
  /^[0-9]{8}T[0-9]{6}Z$/.test(reference.slice(prefix.length)),
  'MIGRATION_BACKUP_INVALID','Укажите резервную копию проекта',422);
 try{
  const directory=fs.lstatSync(reference);
  requireThat(directory.isDirectory()&&(directory.mode&0o077)===0,
   'MIGRATION_BACKUP_INVALID','Резервная копия недоступна',422);
  const database=path.join(reference,'database.dump'),runtime=path.join(reference,'runtime-private.tar.gz');
  for(const file of [database,runtime]){
   const stat=fs.lstatSync(file);
   requireThat(stat.isFile()&&stat.size>0&&(stat.mode&0o077)===0,
    'MIGRATION_BACKUP_INVALID','Резервная копия недоступна',422);
  }
  const pg=spawnSync(path.join(process.env.EPILANIYA_PG_BIN||'/usr/lib/postgresql/16/bin','pg_restore'),['--list',database],{stdio:'ignore',timeout:60000});
  const tar=spawnSync('tar',['-tzf',runtime],{stdio:'ignore',timeout:60000});
  requireThat(!pg.error&&pg.status===0&&!tar.error&&tar.status===0,
   'MIGRATION_BACKUP_INVALID','Резервная копия не читается',422);
 }catch(error){
  if(error.code==='MIGRATION_BACKUP_INVALID')throw error;
  requireThat(false,'MIGRATION_BACKUP_INVALID','Резервная копия недоступна',422);
 }
}
