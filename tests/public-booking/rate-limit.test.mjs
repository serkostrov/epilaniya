import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { clientAddress, createRateLimiter, normalizeAddress } from '../../modules/public-booking/rate-limit.mjs';
import { handlePublicBooking } from '../../modules/public-booking/http.mjs';
import { DomainError } from '../../modules/domain/errors.mjs';

const match = ['','example-widget','book'];
function req(peer, header, method = 'POST', rawHeaders = []) {
  return {socket:{remoteAddress:peer}, headers:{'x-real-ip':header}, rawHeaders, method};
}
test('only loopback proxies can supply one valid client IP, normalized across representations', () => {
  assert.equal(clientAddress(req('127.0.0.1','192.0.2.10')), '192.0.2.10');
  assert.equal(clientAddress(req('::ffff:127.0.0.1','2001:0DB8:0:0:0:0:0:1')), '2001:db8::1');
  assert.equal(clientAddress(req('::1','::ffff:c000:20a')), '192.0.2.10');
  for (const bad of ['192.0.2.1, 192.0.2.2', '192.0.2.1:443', 'fe80::1%lo', 'not-an-ip'])
    assert.equal(clientAddress(req('::1',bad)), '::1');
  assert.equal(clientAddress(req('::1','192.0.2.1','POST',['X-Real-IP','192.0.2.1','x-real-ip','192.0.2.2'])), '::1');
  assert.equal(clientAddress(req('198.51.100.2','192.0.2.10')), '198.51.100.2');
  assert.equal(normalizeAddress('::ffff:192.0.2.10'), '192.0.2.10');
});
test('clients have independent budgets; untrusted and malformed forwarded addresses cannot rotate them', () => {
  const limiter=createRateLimiter();
  for(let i=0;i<10;i++) assert.equal(limiter.check(req('127.0.0.1','192.0.2.1'),match),0);
  assert.ok(limiter.check(req('127.0.0.1','::ffff:c000:201'),match));
  assert.equal(limiter.check(req('127.0.0.1','192.0.2.2'),match),0);
  const untrusted=createRateLimiter();
  for(let i=0;i<10;i++) assert.equal(untrusted.check(req('198.51.100.1',`192.0.2.${i}`),match),0);
  assert.ok(untrusted.check(req('198.51.100.1','192.0.2.99'),match));
  const invalid=createRateLimiter();
  for(let i=0;i<10;i++) assert.equal(invalid.check(req('::1',`bad-${i}`),match),0);
  assert.ok(invalid.check(req('::1','bad-another'),match));
});
test('preflight has an independent budget; ingress bounds unknown routes and expiry releases capacity', () => {
  let time=1000; const limiter=createRateLimiter({now:()=>time,capacity:4});
  const post=req('::1','192.0.2.1'); const options=req('::1','192.0.2.1','OPTIONS');
  for(let i=0;i<60;i++) assert.equal(limiter.check(options,match),0);
  assert.equal(limiter.check(options,match),60);
  for(let i=0;i<10;i++) assert.equal(limiter.check(post,match),0);
  assert.equal(limiter.check(post,match),60);
  assert.equal(limiter.check(req('::1','192.0.2.2'),null),0);
  assert.equal(limiter.size,4);
  assert.equal(limiter.check(req('::1','192.0.2.3'),null),60);
  assert.equal(limiter.size,4);
  time+=60000;
  assert.equal(limiter.check(post,match),0);
  assert.equal(limiter.size,2);
  const ingress=createRateLimiter();
  for(let i=0;i<300;i++) assert.equal(ingress.check(req('::1','192.0.2.4','BAD'),null),0);
  assert.ok(ingress.check(req('::1','192.0.2.4','BAD'),null));
  assert.equal(ingress.size,1);
});
test('HTTP rejects before config reads and preserves live origin and preflight checks', async () => {
  let reads=0, verifies=0;
  const config={id:'rate-http',networkId:'1',machineActorId:'2',origins:['https://parent.test'],frameOrigin:'https://frame.test'};
  const db={transaction:fn=>fn({networkId:'1'})};
  const server=http.createServer((request,response)=>handlePublicBooking(request,response,{db,resolveBinding:()=>config,loadConfig:async()=>{reads++;return config},issue:()=> 'session',verify:()=>{verifies++}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${server.address().port}/public/booking/rate-http/`;
  const call=(action,ip,method='POST',origin='https://parent.test')=>fetch(url+action,{method,headers:{origin,'x-real-ip':ip,...(method==='POST'?{'content-type':'application/json'}:{})},...(method==='POST'?{body:'{}'}:{})});
  try {
    for(let i=0;i<60;i++) assert.equal((await call('bootstrap','192.0.2.10')).status,200);
    const before=reads, denied=await call('bootstrap','192.0.2.10');
    assert.equal(denied.status,429); assert.equal(denied.headers.get('retry-after'),'60');
    assert.equal(denied.headers.get('cache-control'),'no-store');
    assert.equal(denied.headers.get('access-control-allow-origin'),'https://parent.test');
    assert.equal(reads,before);
    assert.equal((await call('bootstrap','192.0.2.11')).status,200);
    config.origins=[];
    assert.equal((await call('bootstrap','192.0.2.11')).status,403);
    assert.equal((await call('bootstrap','192.0.2.11','OPTIONS')).status,403);
    config.origins=['https://parent.test'];
    assert.equal((await call('bootstrap','192.0.2.11','OPTIONS','https://evil.test')).status,403);
    for(let i=0;i<60;i++) assert.equal((await call('book','192.0.2.12','OPTIONS','https://frame.test')).status,204);
    const beforeOptions=reads;
    assert.equal((await call('book','192.0.2.12','OPTIONS','https://frame.test')).status,429);
    assert.equal(reads,beforeOptions);
    assert.equal((await call('book','192.0.2.12','POST','https://evil.test')).status,403);
    assert.equal(verifies,0);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});

test('unknown paths, invalid methods and query requests consume ingress before configuration reads', async () => {
  let reads=0, bindings=0;
  const config={id:'unknown',networkId:'1',machineActorId:'2',origins:['https://client.test'],frameOrigin:'https://client.test'};
  const db={transaction:fn=>fn({networkId:'1'})};
  const server=http.createServer((request,response)=>handlePublicBooking(request,response,{db,resolveBinding:()=>{bindings++;return config},loadConfig:async()=>{reads++;return config}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}/public/booking/`;
  try {
    for (let i=0;i<300;i++) {
      const path=i%3===0 ? 'unknown/invalid' : i%3===1 ? 'unknown/bootstrap?x=1' : 'unknown/bootstrap';
      const method=i%3===0 ? 'POST' : 'DELETE';
      const response=await fetch(base+path,{method,headers:{origin:'https://client.test','x-real-ip':'2001:db8::1'}});
      assert.equal(response.status,i%3===2 ? 405 : 404);
    }
    const response=await fetch(base+'unknown/invalid',{method:'DELETE',headers:{origin:'https://client.test','x-real-ip':'2001:0db8:0:0:0:0:0:1'}});
    assert.equal(response.status,429);
    assert.equal(response.headers.get('access-control-allow-origin'),'https://client.test');
    assert.ok(Number(response.headers.get('retry-after'))>0);
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(bindings,0);
    assert.equal(reads,0);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});

test('random valid widget IDs cannot bypass the client ingress budget', async () => {
  let bindings=0, reads=0;
  const db={transaction:fn=>{reads++;return fn({})}};
  const server=http.createServer((request,response)=>handlePublicBooking(request,response,{db,resolveBinding:()=>{bindings++;throw new DomainError('WIDGET_NOT_FOUND','unavailable',404)}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}/public/booking/`;
  try {
    for(let i=0;i<300;i++) {
      const response=await fetch(`${base}unknown-${i}/bootstrap`,{method:'POST',headers:{origin:'https://client.test','x-real-ip':'192.0.2.44'}});
      assert.equal(response.status,404);
    }
    const blocked=await fetch(`${base}unknown-300/bootstrap`,{method:'POST',headers:{origin:'https://client.test','x-real-ip':'192.0.2.44'}});
    assert.equal(blocked.status,429);
    assert.equal(bindings,300);
    assert.equal(reads,0);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});
