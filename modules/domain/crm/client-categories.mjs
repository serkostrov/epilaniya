import {authorizeCommand,filterRecords,readPolicy,requireRecord} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';

const modes=new Set(['category_add','category_revoke']);
const identifier=value=>typeof value==='string'&&/^[0-9]+$/.test(value);
const validRevision=value=>Number.isSafeInteger(value)&&value>0;
const visible=(actor,handle,record)=>{
 requireRecord(actor,record);
 const row=filterRecords(actor,handle,[record])[0];
 requireThat(row,'ROLE_FORBIDDEN','Нет доступа к записи',403);
 return row;
};
const revision=(record,expected)=>requireThat(record.revision===expected,'REVISION_CONFLICT',
 'Запись уже изменена; обновите данные',409,{expected,actual:record.revision});

/** Each assignment is independent; only the exact non-rule link is revoked. */
export async function saveClientCategory(tx,actor,r){
 authorizeCommand(actor,'WF-01');
 requireThat(r.networkId===tx.networkId&&actor.networkId===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 const add=r.mode==='category_add',allowed=new Set(['networkId','mode','clientId','expectedRevision','reason',
  ...(add?['categoryId']:['linkId','expectedLinkRevision'])]);
 requireThat(modes.has(r.mode)&&Object.keys(r).every(key=>allowed.has(key))&&identifier(r.clientId)&&
  identifier(add?r.categoryId:r.linkId)&&(r.reason===undefined||typeof r.reason==='string'&&r.reason.trim()),
 'CLIENT_CATEGORY_REQUEST_INVALID','Некорректный запрос изменения категории');
 requireThat(validRevision(r.expectedRevision),'REVISION_REQUIRED','Передайте версию клиента',422,{field:'expectedRevision'});
 if(!add)requireThat(validRevision(r.expectedLinkRevision),'REVISION_REQUIRED','Передайте версию присвоения',422,{field:'expectedLinkRevision'});
 for(const handle of ['clients','client_categories','client_category_links'])readPolicy(actor,handle);
 await tx.lock(`client:${tx.networkId}:${r.clientId}`);
 let client=visible(actor,'clients',await tx.get('clients',r.clientId,{lock:true}));
 revision(client,r.expectedRevision);
 requireThat(client.active===true&&!client.merged_into_id,'CLIENT_INACTIVE','Карточка клиента неактивна',409);
 let link;
 if(!add){
  link=visible(actor,'client_category_links',await tx.get('client_category_links',r.linkId,{lock:true}));
  requireThat(link.client_id===client.recordID,'CLIENT_CATEGORY_LINK_MISMATCH','Категория присвоена другому клиенту',409);
  requireThat(['manual','import'].includes(link.origin)&&!link.rule_id,'CLIENT_CATEGORY_ORIGIN_FORBIDDEN','Это назначение нельзя снять вручную',403);
  revision(link,r.expectedLinkRevision);
 }
 const category=visible(actor,'client_categories',await tx.get('client_categories',add?r.categoryId:link.category_id,{lock:'share'}));
 if(add)requireThat(category.active===true,'CATEGORY_INACTIVE','Категория отключена',409);
 // Stored optional timestamps are absent when unset; two active manual rows
 // already violate uniqueness. History and other origins are never replaced.
 if(add||link.origin==='manual'){
  const manual=(await tx.list('client_category_links',{where:{client_id:client.recordID,category_id:category.recordID,origin:'manual',revoked_at:null},limit:2}))
   .map(row=>visible(actor,'client_category_links',row));
  requireThat(manual.length<=1,'CLIENT_CATEGORY_LINK_CONFLICT','Назначение категории неоднозначно',409);
  requireThat(manual.every(row=>!row.rule_id),'CLIENT_CATEGORY_ORIGIN_FORBIDDEN','Назначение категории недоступно для изменения',403);
  if(add&&manual.length)return{client,link:manual[0],changed:false};
 }
 if(!add&&link.revoked_at)return{client,link,changed:false};
 const at=new Date().toISOString();
 if(add)link=await tx.create('client_category_links',{client_id:client.recordID,category_id:category.recordID,origin:'manual',assigned_at:at},{audit:true});
 else link=await tx.update('client_category_links',link.recordID,{revoked_at:at},{expectedRevision:r.expectedLinkRevision,audit:true});
 client=await tx.update('clients',client.recordID,{},{expectedRevision:r.expectedRevision,audit:true});
 return{client:visible(actor,'clients',client),link:visible(actor,'client_category_links',link),changed:true};
}
