import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';

// Start the widget on port 18086 with WIDGET_ID=epilaniya-demo and
// WIDGET_API_ORIGIN=http://127.0.0.1:18083 before running this isolated mock.
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' });
const page = await browser.newPage();
const config = { id:'epilaniya-demo', frameOrigin:'http://127.0.0.1:18086', version:'1', title:'Тест', legalReady:true, testMode:true, consents:[{id:'consent',text:'Тестовое согласие',required:true}], phoneVerification:{required:false,methods:[]} };
const catalog = { config, branches:[{id:'10',name:'Тестовый филиал',address:'Адрес',timezone:'Europe/Moscow',openingHours:null,mapUrl:null}], employees:[], services:[{id:'20',branchId:'10',name:'Услуга',category:'Услуги',priceMinor:'1000',durationMinutes:30}] };
const calls = [];
let book;
await page.route('**/public/booking/epilaniya-demo/*', async route => {
 const req=route.request(), action=new URL(req.url()).pathname.split('/').at(-1);
 const headers={'access-control-allow-origin':req.headers().origin ?? '*','access-control-allow-headers':'content-type,x-widget-session,idempotency-key'};
 if(req.method()==='OPTIONS') return route.fulfill({status:204,headers});
 calls.push(action);
 let json;
 if(action==='bootstrap') json={config,session:'fixture-session'};
 else if(action==='catalog') json=catalog;
 else if(action==='slots-page') {
  const base=new Date(`${req.postDataJSON().date}T12:00:00Z`);
  json={days:Array.from({length:7},(_,i)=>{const date=new Date(base.getTime()+i*86400000).toISOString().slice(0,10);return {date,slots:[{startsAt:`${date}T18:00:00.000Z`,label:'21:00'}],totalMinor:'1000',durationMinutes:30,slotStepMinutes:15,openingHours:{weekdays:[1,2,3,4,5,6,7],from:'09:00',to:'23:00'}};}),hasMore:true};
 } else if(action==='book') {
  book=req.postDataJSON();
  json={ok:true,booking:{reference:'TEST',startsAt:book.startsAt,endsAt:new Date(Date.parse(book.startsAt)+1800000).toISOString(),totalMinor:'1000'}};
 } else throw Error(`Unexpected API action: ${action}`);
 await route.fulfill({headers,json});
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
 await expect(page.getByText('Подтвердите телефон')).toHaveCount(0);
 await expect(page.getByRole('button',{name:'Записаться'})).toBeDisabled();
 await page.getByRole('checkbox',{name:'Тестовое согласие'}).check();
 await expect(page.getByRole('button',{name:'Записаться'})).toBeEnabled();
 await page.getByRole('button',{name:'Записаться'}).click();
 await expect(page.getByRole('heading',{name:'Вы записаны'})).toBeVisible();
 assert.ok(book);
 assert.equal(Object.hasOwn(book,'phoneVerification'),false);
 assert.equal(book.customer.phone,'+79990000000');
 assert.equal(book.consents.consent,true);
 assert.ok(!calls.some(action=>action.startsWith('verify-')));
 console.log('direct booking without phone verification browser mock passed');
} finally { await browser.close(); }
