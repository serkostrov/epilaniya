import {digest,identifier} from '../store.mjs';
import {requireThat} from '../errors.mjs';

const OLD_KEY=['employee_id','service_id'];
export const EMPLOYEE_SERVICE_KEY=['employee_id','branch_id','service_id'];
const indexKeys=definition=>[...definition.matchAll(/->\s*'([a-z_]+)'(?:::text)?/g)].map(match=>match[1]);
async function readIndex(tx,name,table){return(await tx.query('SELECT pg_get_indexdef(indexrelid) AS definition,indisunique AS unique,indisvalid AS valid,indisready AS ready,indrelid=to_regclass($2) AS correct_table,pg_get_expr(indpred,indrelid) AS predicate,pg_get_expr(indexprs,indrelid) AS expressions FROM pg_index WHERE indexrelid=to_regclass($1)',[name,table])).rows[0]??null;}
function validIndex(index,module,allowedKeys){
 const normalized=String(index.predicate??'').replace(/::(?:bigint|numeric|integer)/g,'').replace(/[\s()']/g,'').toLowerCase();
 const predicate=[`deleted_atisnullandrel_module=${module.moduleID}`,`rel_module=${module.moduleID}anddeleted_atisnull`].includes(normalized);
 const expressions=String(index.expressions??'').replace(/::(?:text|bigint|numeric|integer)/g,'').replace(/[\s()'"]/g,'');
 return index.unique===true&&index.valid===true&&index.ready===true&&index.correct_table===true&&predicate&&allowedKeys.some(keys=>expressions===keys.map(key=>`values->${key}->>0`).join(',')&&JSON.stringify(keys)===JSON.stringify(indexKeys(index.definition)));
}
export async function inspectEmployeeServiceKey(tx){
 const module=tx.module('employee_services');
 requireThat(EMPLOYEE_SERVICE_KEY.every(name=>module.fields.some(field=>field.name===name)),'ASSIGNMENT_BRANCH_FIELD_REQUIRED','Поле филиала должно быть настроено до миграции',409);
 const index=await readIndex(tx,'epi_uq_employee_services_0',module.table);
 if(index)requireThat(validIndex(index,module,[OLD_KEY,EMPLOYEE_SERVICE_KEY]),'UNEXPECTED_ASSIGNMENT_INDEX','Индекс назначений не соответствует проверенному контракту',409);
 const rows=(await tx.query(`SELECT id::text,revision,"values" FROM ${identifier(module.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL ORDER BY id`,[String(module.moduleID),String(tx.registry.namespaceID)])).rows;
 const seen=new Set();
 for(const row of rows){const parts=EMPLOYEE_SERVICE_KEY.map(key=>String(row.values?.[key]?.[0]??''));requireThat([...parts,String(row.values?.network_id?.[0]??'')].every(part=>/^[1-9]\d{0,18}$/.test(part)),'ASSIGNMENT_KEY_UNRESOLVED','Назначение без сети, сотрудника, филиала или услуги требует сверки до миграции',409);const key=parts.join(':');requireThat(!seen.has(key),'DUPLICATE_SERVICE_ASSIGNMENT','Повтор назначения требует сверки до миграции',409);seen.add(key);}
 const hash=digest({namespace:String(tx.registry.namespaceID),module:String(module.moduleID),table:module.table,index,rows});
 return{module,hash,index,rows,key:EMPLOYEE_SERVICE_KEY};
}
export async function applyEmployeeServiceKey(tx,expectedHash){
 const before=await inspectEmployeeServiceKey(tx);
 requireThat(before.hash===expectedHash,'ASSIGNMENT_MIGRATION_CHANGED','Состояние назначений изменилось после проверки',409);
 await tx.query(`LOCK TABLE ${identifier(before.module.table)} IN SHARE ROW EXCLUSIVE MODE`);
 const locked=await inspectEmployeeServiceKey(tx);requireThat(locked.hash===expectedHash,'ASSIGNMENT_MIGRATION_CHANGED','Состояние назначений изменилось после проверки',409);
 // Create and validate the replacement before removing the old restriction.
 const replacement='epi_uq_employee_services_branch';
 const existing=await readIndex(tx,replacement,before.module.table);
 if(existing)requireThat(validIndex(existing,before.module,[EMPLOYEE_SERVICE_KEY]),'UNEXPECTED_ASSIGNMENT_INDEX','Новый индекс имеет неожиданный контракт',409);
 const targetAlreadyInstalled=before.index&&JSON.stringify(indexKeys(before.index.definition))===JSON.stringify(EMPLOYEE_SERVICE_KEY);
 if(!targetAlreadyInstalled){
  if(!existing)await tx.query(`CREATE UNIQUE INDEX ${identifier(replacement)} ON ${identifier(before.module.table)} (${EMPLOYEE_SERVICE_KEY.map(key=>`("values"->'${key}'->>0)`).join(',')}) WHERE deleted_at IS NULL AND rel_module=${BigInt(before.module.moduleID)}`);
  if(before.index)await tx.query(`DROP INDEX ${identifier('epi_uq_employee_services_0')}`);
  await tx.query(`ALTER INDEX ${identifier(replacement)} RENAME TO ${identifier('epi_uq_employee_services_0')}`);
 }
 // Native Compose configuration writes take this same employee mutex. The
 // workflow can inspect/save a whole set while competing native writes get a
 // retryable conflict without waiting on a mutex while holding a tuple lock.
 const functionName=`epi_employee_services_lock_${before.module.moduleID}`;
 await tx.query(`CREATE OR REPLACE FUNCTION ${identifier(functionName)}() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE a text; b text; k text; BEGIN IF TG_OP<>'INSERT' THEN a='employee-services:'||(OLD."values"->'network_id'->>0)||':'||(OLD."values"->'employee_id'->>0); END IF; IF TG_OP<>'DELETE' THEN b='employee-services:'||(NEW."values"->'network_id'->>0)||':'||(NEW."values"->'employee_id'->>0); END IF; FOR k IN SELECT DISTINCT v FROM unnest(ARRAY[a,b]) AS v WHERE v IS NOT NULL ORDER BY v LOOP IF NOT pg_try_advisory_xact_lock(hashtextextended(k,0)) THEN RAISE EXCEPTION 'Employee service assignments are being changed' USING ERRCODE='40001'; END IF; END LOOP; IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF; END $$`);
 for(const operation of ['INSERT','UPDATE','DELETE']){
  const name=`epi_employee_services_${operation.toLowerCase()}_${before.module.moduleID}`;
  const existingTrigger=(await tx.query('SELECT pg_get_triggerdef(oid) AS definition,tgenabled,tgtype,tgrelid=to_regclass($2) AS correct_table,tgfoid=to_regprocedure($3) AS correct_function FROM pg_trigger WHERE tgname=$1 AND NOT tgisinternal',[name,before.module.table,`${functionName}()`])).rows[0];
  const condition=operation==='INSERT'?`NEW.rel_module=${BigInt(before.module.moduleID)}`:operation==='DELETE'?`OLD.rel_module=${BigInt(before.module.moduleID)}`:`OLD.rel_module=${BigInt(before.module.moduleID)} OR NEW.rel_module=${BigInt(before.module.moduleID)}`;
  if(existingTrigger){const compact=existingTrigger.definition.toLowerCase().replace(/::(?:bigint|numeric|integer)/g,'').replace(/[\s()'"]/g,'');const expected=condition.toLowerCase().replace(/[\s()]/g,'');requireThat(['O','A'].includes(existingTrigger.tgenabled)&&Number(existingTrigger.tgtype)===({INSERT:7,UPDATE:19,DELETE:11}[operation])&&existingTrigger.correct_table===true&&existingTrigger.correct_function===true&&compact.includes(`when${expected}executefunction${functionName}`),'UNEXPECTED_ASSIGNMENT_TRIGGER','Неожиданный или отключённый обработчик назначений',409);}
  else await tx.query(`CREATE TRIGGER ${identifier(name)} BEFORE ${operation} ON ${identifier(before.module.table)} FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION ${identifier(functionName)}()`);
 }
 return{moduleID:String(before.module.moduleID),namespaceID:String(tx.registry.namespaceID),beforeHash:before.hash,rowCount:before.rows.length,key:EMPLOYEE_SERVICE_KEY,nativeWritesSerialized:true};
}
