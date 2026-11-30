import fs from 'node:fs';
import path from 'node:path';
import {ROOT,settings} from '../config.mjs';
import {DomainError} from '../errors.mjs';

export function createNativeClient({file='capability-client.json',fetcher=(...args)=>fetch(...args),credentials=()=>JSON.parse(fs.readFileSync(path.join(ROOT,'.runtime',file),'utf8')),baseUrl=()=>settings().corteza}={}){
 let token,expiresAt=0,pending;
 async function accessToken(){
  if(token&&expiresAt>Date.now()+30000)return token;
  if(!pending)pending=(async()=>{
   const {clientID,clientSecret}=credentials();
   if(!/^\d+$/.test(String(clientID))||!clientSecret)throw new Error('OAuth client is not configured');
   const response=await fetcher(baseUrl()+'/auth/oauth2/token',{method:'POST',headers:{authorization:'Basic '+Buffer.from(`${clientID}:${clientSecret}`).toString('base64'),'content-type':'application/x-www-form-urlencoded'},body:'grant_type=client_credentials&scope=api',signal:AbortSignal.timeout(10000)});
   const result=await response.json();if(!response.ok||!result.access_token||!(Number(result.expires_in)>0))throw new Error('OAuth unavailable');
   token=result.access_token;expiresAt=Date.now()+Number(result.expires_in)*1000;return token;
  })().finally(()=>{pending=undefined;});
  return pending;
 }
 return async function native(path,{method='GET',body}={}){
  try{
   let response;
   for(let attempt=0;attempt<2;attempt++){
    response=await fetcher(baseUrl()+'/api'+path,{method,headers:{authorization:'Bearer '+await accessToken(),accept:'application/json','content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
    if(response.status!==401)break;token=undefined;expiresAt=0;
   }
   const result=await response.json();
   if(!response.ok||result.error)throw new DomainError('NATIVE_ACCESS_UNAVAILABLE','Corteza не подтвердила изменение доступа. Запрос сохранён для повторной проверки.',503);
   return result.response??result;
  }catch(error){if(error instanceof DomainError)throw error;throw new DomainError('NATIVE_ACCESS_UNAVAILABLE','Corteza временно недоступна. Запрос сохранён для повторной проверки.',503);}
 };
}

export const nativeAccessWriter=createNativeClient({file:'access-manager-client.json'});
