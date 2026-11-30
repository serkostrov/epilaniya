import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {requireThat} from '../errors.mjs';
import {digest} from '../store.mjs';
import {allBranches} from '../access/access-policy.mjs';

export const ZERO_SERVICE_MAPPING_VERSION='catalog-package-services-20260930-v1';
export const ZERO_SERVICE_PROOF_SHA256='dae4249e517a5a6a82a3beed5cf6ea0654b8937872b309e20c0543fc05f59d28';
export const ZERO_SERVICE_PACKET_SHA256='b9598fcafe438c0bc0df7f18d24c762f9f4279ea073ca1d74d4258a741e4eb52';
const branches=['641454','705004','710247','1039752'];
const expected={
 '12260770':{name:'Микротоковая терапия: Зона вокруг глаз или  нижняя треть лица (30 мин)',price:'100000'},
 '12260771':{name:'Микротоковая терапия: лицо + шея + декольте',price:'250000'},
};
export const zeroServiceProfile=request=>request.mappingVersion===ZERO_SERVICE_MAPPING_VERSION;
const iso=value=>typeof value==='string'&&/^2026-09-29T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)&&Number.isFinite(Date.parse(value));

// Pure parser remains independently testable. Admission also requires the
// byte-exact pinned attachment below; this parser cannot grant an exception.
export function inspectZeroServiceSource(document){
 requireThat(document?.sourceSystem==='yclients'&&document.sourceTenant==='624783'&&Array.isArray(document.services)&&Array.isArray(document.branchCatalogs),
  'ZERO_SERVICE_SOURCE_CONTEXT_INVALID','Недопустимое доказательство услуг источника');
 const proof=[];
 for(const [id,service]of Object.entries(expected))for(const branch of branches){
  const url=`https://yclients.ru/settings/services_edit/basic/${branch}/12258264/${id}`;
  const cards=document.services.filter(card=>card?.url===url);
  requireThat(cards.length===1,'ZERO_SERVICE_CARD_MISSING','Нужна единственная исходная карточка услуги для каждого филиала');
  const card=cards[0],controls=card.controls;
  requireThat(iso(card.capturedAt)&&typeof card.dom==='string'&&Array.isArray(controls),
   'ZERO_SERVICE_CARD_INVALID','Карточка услуги не содержит исходные поля');
  requireThat(controls[0]?.tag==='INPUT'&&controls[0].type==='text'&&controls[0].value===''&&
   controls[1]?.tag==='INPUT'&&controls[1].type==='text'&&controls[1].value===service.name&&
   controls[2]?.tag==='INPUT'&&controls[2].type==='number'&&controls[2].value===String(BigInt(service.price)/100n)&&controls[2].labels?.includes('₽'),
   'ZERO_SERVICE_CARD_FIELDS_CHANGED','Название или базовая цена исходной услуги изменены');
  const range=controls.filter(control=>control.locator==='range_price_checkbox');
  requireThat(range.length===1&&range[0].ariaChecked==='false'&&controls.indexOf(range[0])===3,
   'ZERO_SERVICE_RANGE_UNSUPPORTED','Услуга должна иметь подтверждённую цену без диапазона');
  const start=card.dom.indexOf('- generic: Длительность'),end=card.dom.indexOf('- generic: Технический перерыв после записи',start);
  const duration=start>=0&&end>start?card.dom.slice(start,end):'';
  requireThat(duration.match(/- combobox "0 ч"/g)?.length===1&&duration.match(/- combobox "0 мин"/g)?.length===1&&
   (duration.match(/- combobox /g)??[]).length===2,
   'ZERO_SERVICE_DURATION_CHANGED','Нулевая базовая длительность не подтверждена карточкой');
  requireThat(card.dom.includes('Аппаратная косметология'),'ZERO_SERVICE_CATEGORY_CHANGED','Категория услуги не подтверждена');
  const catalogs=document.branchCatalogs.filter(catalog=>catalog?.sourceBranchId===branch&&catalog.sourceCategoryId==='12258264'&&catalog.categoryName==='Аппаратная косметология');
  requireThat(catalogs.length===1&&catalogs[0].url===`https://yclients.ru/settings/service_categories/${branch}/`&&iso(catalogs[0].capturedAt)&&Array.isArray(catalogs[0].rows),
   'ZERO_SERVICE_BRANCH_PROOF_INVALID','Нужен фактический каталог услуги в филиале');
  const rows=catalogs[0].rows.filter(row=>row?.href===`/settings/services_edit/basic/${branch}/12258264/${id}`);
  requireThat(rows.length===1&&rows[0].name===service.name,'ZERO_SERVICE_BRANCH_PROOF_INVALID','Исходная услуга отсутствует в каталоге филиала');
  proof.push({sourceId:id,sourceBranchId:branch,url,capturedAt:card.capturedAt,name:service.name,category:'Аппаратная косметология',
   basePriceMinor:service.price,basePriceUpperMinor:null,durationMinutes:'0'});
 }
 return proof;
}

export async function guardZeroServiceImport(actor,request,{files=new Map()}={}){
 requireThat(zeroServiceProfile(request)&&request.sourceSystem==='yclients'&&request.sourceTenant==='624783',
  'ZERO_SERVICE_PROFILE_CONTEXT_INVALID','Недопустимый профиль исходных услуг');
 requireThat(actor.superuser===true&&allBranches(actor),
  'ZERO_SERVICE_IMPORT_FORBIDDEN','Профиль требует системного администратора со всеми филиалами',403);
 let source,packet;
 // Re-read/hash the same bounded bytes used for parsing, preventing a file
 // replacement between the ordinary attachment checksum and this guard.
 for(const id of request.sourceFileIds??[]){
  const file=files.get(String(id));
  if(!file)continue;
  const stat=fs.statSync(file);if(!stat.isFile()||stat.size>32*1024*1024)continue;
  const raw=fs.readFileSync(file),hash=createHash('sha256').update(raw).digest('hex');
  if(hash!==ZERO_SERVICE_PROOF_SHA256&&hash!==ZERO_SERVICE_PACKET_SHA256)continue;
  let parsed;try{parsed=JSON.parse(raw.toString('utf8'));}catch{requireThat(false,'ZERO_SERVICE_PROOF_INVALID','Исходное вложение повреждено');}
  requireThat(request.checksums?.[id]===hash,'ZERO_SERVICE_PROOF_CHECKSUM_INVALID','Контрольная сумма доказательства не совпадает');
  if(hash===ZERO_SERVICE_PROOF_SHA256){requireThat(!source,'ZERO_SERVICE_PROOF_DUPLICATE','Доказательство услуг приложено повторно');source=parsed;}
  else{requireThat(!packet,'ZERO_SERVICE_PACKET_DUPLICATE','Пакет услуг приложен повторно');packet=parsed;}
 }
 requireThat(source,'ZERO_SERVICE_PROOF_MISSING','Нужно исходное вложение с подтверждёнными карточками услуг');
 requireThat(Array.isArray(packet)&&digest(packet)===digest(request.records),
  'ZERO_SERVICE_PACKET_MISMATCH','Строки должны соответствовать закреплённому пакету услуг');
 const sourceProof=inspectZeroServiceSource(source),verifiedRows=new Set();
 for(const row of request.records){
  requireThat(row.module==='services','ZERO_SERVICE_PACKET_MODULE_INVALID','Профиль предназначен только для услуг');
  if(row.data.duration_minutes!=='0')continue;
  const service=expected[row.externalId];
  requireThat(service&&row.data.code===`YC-${row.externalId}`&&row.data.name===service.name&&row.data.category==='Аппаратная косметология'&&
   row.data.base_price_minor===service.price&&row.data.requires_resource===false&&row.data.is_promotion===false&&row.data.for_new_clients===false&&row.data.active===true,
   'ZERO_SERVICE_ROW_INVALID','Строка нулевой базовой длительности не подтверждена');
  verifiedRows.add(row);
 }
 requireThat(verifiedRows.size===2,'ZERO_SERVICE_ROWS_INCOMPLETE','Пакет должен содержать обе подтверждённые исходные услуги');
 return{verifiedRows,state:{proofSha256:ZERO_SERVICE_PROOF_SHA256,packetSha256:ZERO_SERVICE_PACKET_SHA256,sourceProof}};
}
