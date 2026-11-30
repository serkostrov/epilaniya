import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authenticate } from '../../modules/domain/access/auth.mjs';

test('concurrent identity checks share only the pending native request, not its result', async t => {
  const calls=[];
  t.mock.method(globalThis,'fetch',(_url,options)=>new Promise(resolve=>calls.push({bearer:options.headers.authorization,resolve})));
  const first=authenticate('Bearer TEST-one');
  const second=authenticate('Bearer TEST-one');
  const other=authenticate('Bearer TEST-two');
  assert.equal(calls.length,2);
  calls[0].resolve(Response.json({sub:'101'}));
  calls[1].resolve(Response.json({sub:'202'}));
  assert.deepEqual(await Promise.all([first,second,other]),['101','101','202']);
  const revoked=authenticate('Bearer TEST-one');
  assert.equal(calls.length,3,'completed checks must not be cached');
  calls[2].resolve(new Response(null,{status:401}));
  await assert.rejects(revoked,{code:'UNAUTHENTICATED'});
  const recovery=authenticate('Bearer TEST-one');
  assert.equal(calls.length,4,'failed checks must not be cached');
  calls[3].resolve(Response.json({sub:'101'}));
  assert.equal(await recovery,'101');
});

test('a failed shared native check fails closed for every caller and can retry', async t => {
  let finish;let count=0;
  t.mock.method(globalThis,'fetch',()=>{count++;return new Promise(resolve=>{finish=resolve;});});
  const checks=[authenticate('Bearer TEST-fail'),authenticate('Bearer TEST-fail')];
  finish(new Response(null,{status:429}));
  for(const result of await Promise.allSettled(checks)){
    assert.equal(result.status,'rejected');assert.equal(result.reason.code,'AUTH_TEMPORARILY_UNAVAILABLE');
  }
  assert.equal(count,1);
  const retry=authenticate('Bearer TEST-fail');
  assert.equal(count,2);finish(Response.json({sub:'303'}));assert.equal(await retry,'303');
  await assert.rejects(authenticate('invalid'),{code:'UNAUTHENTICATED'});
  assert.equal(count,2);
});
