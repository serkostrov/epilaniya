import fs from 'node:fs';
import path from 'node:path';
import {ROOT} from '../domain/config.mjs';
import {requireThat} from '../domain/errors.mjs';
import {giftSnapshot} from './settings.mjs';
import {validateSettings} from './validation.mjs';
const bindings=()=>JSON.parse(fs.readFileSync(process.env.GIFT_WHEEL_BINDINGS??path.join(ROOT,'.runtime/gift-wheel-bindings.json'),'utf8')).widgets;
export function giftBinding(id){
 let entries;try{entries=bindings();}catch{}const matches=Array.isArray(entries)?entries.filter(w=>w.id===id):[];const b=matches[0];
 const origin=x=>{try{const u=new URL(x);return u.origin===x&&(u.protocol==='https:'||u.protocol==='http:'&&['localhost','127.0.0.1'].includes(u.hostname));}catch{return false;}};
 requireThat(/^[a-zA-Z0-9_-]{3,80}$/.test(id??'')&&matches.length===1&&/^[1-9]\d*$/.test(b.networkId)&&/^[1-9]\d*$/.test(b.machineActorId)&&Array.isArray(b.origins)&&b.origins.length>0&&b.origins.every(origin)&&origin(b.frameOrigin),'WIDGET_NOT_FOUND','Виджет недоступен',404);return b;
}
export function isGiftMachine(actorId,roles=[]){if(roles.some(r=>r.startsWith('epilaniya-gift-wheel-')))return true;try{return bindings().some(w=>w.machineActorId===String(actorId));}catch(e){if(e.code==='ENOENT')return false;throw e;}}
export function authorizeGiftInvocation(actor,code,request){
 if(isGiftMachine(actor.id,actor.roles))requireThat(code==='WF-02'&&request.mode==='public_gift_wheel','PUBLIC_MODE_REQUIRED','Технический аккаунт может выполнять только выдачу подарка',403);
 if(code==='WF-02'&&request.mode==='public_gift_wheel'){const binding=giftBinding(request.widgetId);requireThat(binding.machineActorId===actor.id&&binding.networkId===actor.networkId,'PUBLIC_ACTOR_FORBIDDEN','Виджет недоступен',403);}
}
export async function loadGiftConfig(tx,id){const binding=giftBinding(id);requireThat(tx.networkId===binding.networkId,'WIDGET_NOT_FOUND','Виджет недоступен',404);const {settings,version}=await giftSnapshot(tx);return {...validateSettings(settings),...binding,version};}
