import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' });
const page = await browser.newPage();
const config = { id:'epilaniya-demo', frameOrigin:'http://127.0.0.1:18086', version:'1', title:'Тест', legalReady:true, testMode:true, consents:[], phoneVerification:{required:true,methods:['vk','telegram','sms']} };
const catalog = { config, branches:[{id:'10',name:'Тестовый филиал',address:'Адрес',timezone:'Europe/Moscow',openingHours:null,mapUrl:null}], employees:[], services:[{id:'20',branchId:'10',name:'Услуга',category:'Услуги',priceMinor:'1000',durationMinutes:30}] };
let releaseStatus, statusRequested;
const requested = new Promise(resolve => { statusRequested = resolve; });
const pending = new Promise(resolve => { releaseStatus = resolve; });
const books=[], starts=[];
let statusCount=0, expiryMs=60000, failedSmsStart=false, codeCount=0;
await page.route('**/public/booking/epilaniya-demo/*', async route => {
 const req=route.request(), action=new URL(req.url()).pathname.split('/').at(-1);
 const headers={'access-control-allow-origin':req.headers().origin ?? '*','access-control-allow-headers':'content-type,x-widget-session,idempotency-key'};
 if(req.method()==='OPTIONS') return route.fulfill({status:204,headers});
 const expiresAt=()=>new Date(Date.now()+expiryMs).toISOString();
 let json;
 if(action==='bootstrap') json={config,session:'session-1'};
 else if(action==='catalog') json=catalog;
 else if(action==='slots-page') {
  const date=req.postDataJSON().date;
  const base=new Date(`${date}T12:00:00Z`);
  const days=Array.from({length:7},(_,i)=>{const d=new Date(base.getTime()+i*86400000).toISOString().slice(0,10);return {date:d,slots:[{startsAt:`${d}T18:00:00.000Z`,label:'21:00'}],totalMinor:'1000',durationMinutes:30,slotStepMinutes:15,openingHours:{weekdays:[1,2,3,4,5,6,7],from:'09:00',to:'23:00'}};});
  json={days,hasMore:true};
 } else if(action==='verify-start') { starts.push(req.postDataJSON()); if (starts.at(-1).method==='sms' && !failedSmsStart) { failedSmsStart=true; return route.fulfill({status:503,headers,json:{ok:false,error:{message:'Ошибка'}}}); } json={challengeId:`challenge-${starts.length}`,challengeToken:'secret',expiresAt:expiresAt(),...(starts.at(-1).method==='sms'?{deliveryStatus:'accepted'}:{authorizationUrl:'https://example.com/authorize'})}; }
 else if(action==='verify-status') { if(++statusCount===1){ statusRequested(); await pending; } json=statusCount===2 ? {status:'pending',expiresAt:expiresAt()} : {status:'verified',expiresAt:expiresAt(),phoneVerification:'old-proof'}; }
 else if(action==='verify-code') { codeCount++; if(codeCount===1) return route.fulfill({status:503,headers,json:{ok:false,error:{message:'Ошибка'}}}); if(codeCount===3) return route.fulfill({status:409,headers,json:{ok:false,error:{code:'PHONE_CHALLENGE_EXPIRED',message:'expired'}}}); json={status:'verified',expiresAt:expiresAt(),phoneVerification:'sms-proof'}; }
 else if(action==='book') { books.push({body:req.postData(),key:req.headers()['idempotency-key']}); if(books.length===1) return route.fulfill({status:503,headers,json:{ok:false,error:{message:'Ошибка'}}}); const startsAt=JSON.parse(books.at(-1).body).startsAt; json={ok:true,booking:{reference:'TEST',startsAt,endsAt:new Date(Date.parse(startsAt)+1800000).toISOString(),totalMinor:'1000'}}; }
 else throw Error(`Unexpected ${action}`);
 await route.fulfill({headers,json}).catch(()=>{});
});
try {
 await page.goto('http://127.0.0.1:18086/book/');
 await page.getByRole('button',{name:/Тестовый филиал/}).click();
 await page.getByRole('button',{name:'Продолжить'}).click();
 await page.getByRole('button',{name:'Продолжить'}).click();
 await page.getByRole('checkbox',{name:'Услуга'}).check();
 await page.getByRole('button',{name:'Продолжить'}).click();
 await page.getByRole('button',{name:/21:00/}).first().click();
 await page.getByRole('button',{name:'Продолжить'}).click();
 await page.getByRole('button',{name:'Продолжить'}).click();
 await page.getByLabel('Имя *').fill('Тест');
 await page.getByLabel('Телефон *').fill('+79990000000');
 await expect(page.getByRole('button',{name:'Записаться'})).toBeDisabled();
 await page.getByRole('button',{name:'Через VK'}).click();
 await requested;
 await expect(page.getByRole('link',{name:'Открыть подтверждение в VK'})).toHaveAttribute('rel','noopener noreferrer');
 await page.getByLabel('Телефон *').fill('+79990000001');
 releaseStatus();
 await expect(page.getByRole('button',{name:'Записаться'})).toBeDisabled();
 await expect(page.getByText('Телефон подтверждён.')).toHaveCount(0);
 await page.getByRole('button',{name:'Через Telegram'}).click();
 await expect(page.getByRole('link',{name:'Открыть подтверждение в Telegram'})).toBeVisible();
 await expect(page.getByText('Телефон подтверждён.')).toBeVisible({timeout:6000});
 assert.ok(statusCount >= 3);
 await page.getByLabel('Телефон *').fill('+79990000002');
 await expect(page.getByRole('button',{name:'Записаться'})).toBeDisabled();
 expiryMs=1200;
 await page.getByRole('button',{name:'По SMS'}).click();
 await expect(page.getByText('Способ подтверждения временно недоступен. Попробуйте ещё раз или выберите другой.')).toBeVisible();
 await page.getByRole('button',{name:'По SMS'}).click();
 assert.equal(starts.at(-1).requestId,starts.at(-2).requestId);
 await page.getByLabel('Код из SMS').fill('123456');
 await page.getByRole('button',{name:'Подтвердить',exact:true}).click();
 await expect(page.getByText('Не удалось связаться с сервисом подтверждения. Попробуйте снова.')).toBeVisible();
 await page.getByRole('button',{name:'Подтвердить',exact:true}).click();
 await expect(page.getByText('Телефон подтверждён.')).toBeVisible();
 await expect(page.getByRole('button',{name:'Записаться'})).toBeEnabled();
 await expect(page.getByText('Время подтверждения истекло. Начните заново.')).toBeVisible({timeout:5000});
 await expect(page.getByRole('button',{name:'Записаться'})).toBeDisabled();
 expiryMs=60000;
 await page.getByRole('button',{name:'По SMS'}).click();
 await page.getByLabel('Код из SMS').fill('123456');
 await page.getByRole('button',{name:'Подтвердить',exact:true}).click();
 await expect(page.getByText('Время подтверждения истекло. Начните подтверждение заново.')).toBeVisible();
 await page.getByRole('button',{name:'По SMS'}).click();
 await page.getByLabel('Код из SMS').fill('123456');
 assert.notEqual(starts.at(-1).requestId,starts.at(-2).requestId);
 await page.getByRole('button',{name:'Подтвердить',exact:true}).click();
 await page.getByRole('button',{name:'Записаться'}).click();
 await expect(page.getByRole('button',{name:'Повторить отправку'})).toBeVisible();
 await expect(page.getByRole('button',{name:'По SMS'})).toBeDisabled();
 await page.getByRole('button',{name:'Повторить отправку'}).click();
 await expect(page.getByRole('heading',{name:'Вы записаны'})).toBeVisible();
 assert.equal(books[0].body,books[1].body); assert.equal(books[0].key,books[1].key);
 assert.equal(JSON.parse(books[0].body).phoneVerification,'sms-proof');
 assert.ok(starts.every(x=>typeof x.requestId==='string'));
 console.log('phone verification browser mock passed');
} finally { releaseStatus?.(); await browser.close(); }
