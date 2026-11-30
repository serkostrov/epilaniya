import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium, expect } from '@playwright/test';
const servers = await Promise.all([18087, 18088].map(port => new Promise(resolve => { const server = http.createServer((req,res) => { const origin = `http://127.0.0.1:${port}`; res.writeHead(200, {'content-type':'text/html; charset=utf-8'}); res.end(`<script>window.addEventListener("message",e=>{if(e.data?.type==="epilaniya:ready")window.widgetReady=true})</script><iframe style="width:1000px;height:900px" title="Запись" src="http://127.0.0.1:18086/book/#${encodeURIComponent(origin)}"></iframe>`); }); server.listen(port, '127.0.0.1', () => resolve(server)); })));
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium'});
const config={version:'1',title:'Тест',legalReady:true,testMode:true,consents:[],phoneVerification:{required:true,methods:['vk']}};
const catalog={config,branches:[{id:'10',name:'Тестовый филиал',address:'Адрес',timezone:'Europe/Moscow',openingHours:null,mapUrl:null}],employees:[],services:[{id:'20',branchId:'10',name:'Услуга',category:'Услуги',priceMinor:'1000',durationMinutes:30}]};
const wait=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function runCase(kind){
 const page=await browser.newPage(), requested=wait(), released=wait();
 let completed=0;

 await page.route('**/public/booking/**',async route=>{
  const req=route.request(),action=new URL(req.url()).pathname.split('/').at(-1),headers={'access-control-allow-origin':req.headers().origin ?? '*','access-control-allow-headers':'content-type,x-widget-session,idempotency-key'};
  if(req.method()==='OPTIONS')return route.fulfill({status:204,headers});
  let json;
  if(action==='catalog') json=catalog;
  else if(action==='slots-page'){
   const base=new Date(`${req.postDataJSON().date}T12:00:00Z`);
   json={days:Array.from({length:7},(_,i)=>{const date=new Date(base.getTime()+i*86400000).toISOString().slice(0,10);return {date,slots:[{startsAt:`${date}T18:00:00.000Z`,label:'21:00'}],totalMinor:'1000',durationMinutes:30,slotStepMinutes:15,openingHours:{weekdays:[1,2,3,4,5,6,7],from:'09:00',to:'23:00'}};}),hasMore:true};
  }else if(action==='verify-start') json={challengeId:'old',challengeToken:'secret',expiresAt:new Date(Date.now()+60000).toISOString(),authorizationUrl:'https://example.com/authorize'};
  else if(action==='verify-status'){requested.resolve();await released.promise;completed++;json={status:'verified',expiresAt:new Date(Date.now()+60000).toISOString(),phoneVerification:'old-proof'};}
  else throw Error(`Unexpected ${action}`);
  await route.fulfill({headers,json}).catch(()=>{});
 });
 const init=async (widgetId='widget-one',api='http://127.0.0.1:18083',session='session-1')=>page.evaluate(({widgetId,api,session})=>document.querySelector('iframe').contentWindow.postMessage({type:'epilaniya:init',widgetId,api,session},'http://127.0.0.1:18086'),{widgetId,api,session});
 const frame=()=>page.frameLocator('iframe[title="Запись"]');
 async function enterContact(start){
  const f=frame();
  if(start===0){await f.getByText('Тестовый филиал', {exact:true}).click();await f.getByRole('button',{name:'Продолжить'}).click();await f.getByRole('button',{name:'Продолжить'}).click();}
  const service=f.getByRole('checkbox',{name:'Услуга'});if(!await service.isChecked())await service.check();
  await f.getByRole('button',{name:'Продолжить'}).click();await f.getByRole('button',{name:/21:00/}).first().click();await f.getByRole('button',{name:'Продолжить'}).click();await f.getByRole('button',{name:'Продолжить'}).click();
  await f.getByLabel('Имя *').fill('Тест');await f.getByLabel('Телефон *').fill('+79990000000');
 }
 try{
  await page.goto('http://127.0.0.1:18087/');await page.locator('iframe').waitFor();await page.waitForFunction(()=>window.widgetReady===true);await init();
  await enterContact(0);await frame().getByRole('button',{name:'Через VK'}).click();await requested.promise;
  if(kind==='session'){await init('widget-one','http://127.0.0.1:18083','session-2');await expect(frame().getByRole('checkbox',{name:'Услуга'})).toBeVisible();}
  else if(kind==='widget'){await init('widget-two');await expect(frame().getByText('Тестовый филиал', {exact:true})).toBeVisible();}
  else if(kind==='api'){await init('widget-one','http://127.0.0.1:18084');await expect(frame().getByText('Тестовый филиал', {exact:true})).toBeVisible();}
  else if(kind==='parent'){await page.goto('http://127.0.0.1:18088/');await page.locator('iframe').waitFor();await page.waitForFunction(()=>window.widgetReady===true);await init();await expect(frame().getByText('Тестовый филиал', {exact:true})).toBeVisible();}
  else {await page.evaluate(()=>document.querySelector('iframe').remove());}
  released.resolve();await expect.poll(()=>completed).toBe(1);
  if(kind!=='dispose'){
   await enterContact(kind==='session'?2:0);
   await expect(frame().getByRole('button',{name:'Записаться'})).toBeDisabled();
   await expect(frame().getByText('Телефон подтверждён.')).toHaveCount(0);
  } else assert.equal(await page.locator('iframe').count(),0);
  console.log(`${kind}: delayed verification discarded`);
 } catch(error) { console.error('frame:', await page.locator('iframe').count() ? await page.frames().at(-1).locator('body').innerText().catch(()=>'<unavailable>') : '<removed>'); throw error; } finally {released.resolve();await page.close();}
}
try{for(const kind of ['session','widget','api','parent','dispose'])await runCase(kind);}finally{await browser.close();await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));}
