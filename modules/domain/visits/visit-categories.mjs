import {definitions} from '../config.mjs';
import {requireThat} from '../errors.mjs';
import {authorizeEdit,filterRecords,readPolicy,requireBranch,requireRecord} from '../access/auth.mjs';

const module='visit_categories';
const visible=(actor,handle,row)=>{
 requireRecord(actor,row);
 requireThat(filterRecords(actor,handle,[row]).length===1,'ROLE_FORBIDDEN','Нет доступа к записи',403);
 return row;
};
export const sameCategoryIds=(left=[],right=[])=>{
 const ids=new Set(left??[]);
 return ids.size===new Set(right??[]).size&&(right??[]).every(id=>ids.has(id));
};

/** A branch belongs to the create context, never to editable values. */
export async function saveVisitCategory(tx,actor,request,{recordId=null}={}){
 authorizeEdit(actor,module,{});
 requireThat(request&&typeof request==='object'&&!Array.isArray(request),'INVALID_REQUEST','Ожидается объект запроса');
 if(recordId)requireThat(!Object.hasOwn(request,'branchId'),'BRANCH_IMMUTABLE','Филиал категории неизменяем',422);
 const allowed=new Set(recordId?['values','expectedRevision']:['values','branchId']);
 requireThat(Object.keys(request).every(key=>allowed.has(key)),'INVALID_REQUEST','Неизвестные поля запроса категории',422);
 const values=request.values;
 requireThat(values&&typeof values==='object'&&!Array.isArray(values),'INVALID_REQUEST','Укажите поля категории',422);
 for(const key of Object.keys(values)){
  const field=definitions[module].fields.find(field=>field.name===key);
  requireThat(field&&!field.read_only,'READ_ONLY_FIELD','Поле недоступно для изменения',403,{field:key});
 }
 let current,branchId;
 if(recordId){
  requireThat(Number.isSafeInteger(request.expectedRevision)&&request.expectedRevision>0,'REVISION_REQUIRED','Передайте версию записи',409);
  current=await tx.get(module,recordId);requireRecord(actor,current);branchId=current.branch_id;
 }else{
  requireThat(typeof request.branchId==='string'&&/^[1-9][0-9]*$/.test(request.branchId),'BRANCH_REQUIRED','Укажите филиал категории',422);
  branchId=request.branchId;requireBranch(actor,branchId);
  const branch=visible(actor,'branches',await tx.get('branches',branchId,{lock:'share'}));
  requireThat(branch.active===true,'BRANCH_INACTIVE','Филиал не действует',422);
 }
 // All ordinary category writes share this lock before taking a category row
 // lock. Native direct writes remain denied by the standard configuration ACL.
 await tx.lock(`visit-categories:${tx.networkId}:${branchId}`);
 if(current){
  current=await tx.get(module,recordId,{lock:true});requireRecord(actor,current);
  requireThat(current.branch_id===branchId,'BRANCH_IMMUTABLE','Филиал категории изменился',409);
  requireThat(current.revision===request.expectedRevision,'REVISION_CONFLICT','Запись уже изменена; обновите данные',409);
 }
 const next={...current,...values};
 requireThat(next.color==null||typeof next.color==='string','INVALID_COLOR','Цвет категории должен быть строкой',422);
 for(const key of ['code','name'])requireThat(typeof next[key]==='string'&&next[key].trim().length>0,'REQUIRED_FIELD','Заполните код и название категории',422,{field:key});
 const duplicates=await tx.list(module,{where:{branch_id:branchId,code:next.code},limit:2});
 requireThat(!duplicates.some(row=>row.recordID!==recordId),'VISIT_CATEGORY_CODE_EXISTS','Код категории уже используется в этом филиале',409);
 return current?tx.update(module,recordId,values,{expectedRevision:request.expectedRevision,audit:true})
  :tx.create(module,{...values,branch_id:branchId},{audit:true});
}

export async function validateVisitCategoryIds(tx,actor,visit,ids){
 readPolicy(actor,module);
 requireThat(Array.isArray(ids)&&ids.length<=50&&ids.every(id=>typeof id==='string'&&/^[1-9][0-9]*$/.test(id))&&new Set(ids).size===ids.length,
  'INVALID_VISIT_CATEGORIES','Укажите не более 50 разных категорий записи',422);
 const existing=new Set(visit.category_ids??[]),sorted=[...ids].sort();
 for(const id of sorted){
  const category=visible(actor,module,await tx.get(module,id,{lock:'share'}));
  requireThat(category.branch_id===visit.branch_id,'VISIT_CATEGORY_BRANCH_MISMATCH','Категория относится к другому филиалу',422);
  requireThat(existing.has(id)||category.active===true,'VISIT_CATEGORY_INACTIVE','Нельзя добавить неактивную категорию',422);
 }
 return sorted;
}
