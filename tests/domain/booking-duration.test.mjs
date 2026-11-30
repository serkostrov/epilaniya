import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveVisitDuration} from '../../modules/domain/visits/booking.mjs';
import {testAccess} from './access-fixture.mjs';

const actor=roles=>({roles,access:testAccess(roles),superuser:false});
const manager=actor(['manager','administrator']);
const administrator=actor(['administrator']);
const start='2026-09-25T09:00:00.000Z';

test('booking end equals calculated service duration without an override',()=>{
 assert.equal(resolveVisitDuration(administrator,start,60,{endsAt:'2026-09-25T10:00:00Z'}),60);
 assert.equal(resolveVisitDuration(administrator,start,60,{}),60);
});
test('different booking end requires override permission and reason',()=>{
 assert.throws(()=>resolveVisitDuration(administrator,start,60,{endsAt:'2026-09-25T10:30:00Z',reason:'Пожелание клиента'}),{code:'ROLE_FORBIDDEN'});
 assert.throws(()=>resolveVisitDuration(manager,start,60,{endsAt:'2026-09-25T10:30:00Z'}),{code:'REASON_REQUIRED'});
 assert.equal(resolveVisitDuration(manager,start,60,{endsAt:'2026-09-25T10:30:00Z',reason:'Пожелание клиента'}),90);
});
test('booking end cannot silently disagree with duration or have partial minutes',()=>{
 assert.throws(()=>resolveVisitDuration(manager,start,60,{endsAt:'2026-09-25T10:30:00Z',durationMinutes:60,reason:'Проверка'}),{code:'DURATION_END_MISMATCH'});
 assert.throws(()=>resolveVisitDuration(manager,start,60,{endsAt:'2026-09-25T10:00:30Z'}),{code:'INVALID_DURATION'});
 assert.throws(()=>resolveVisitDuration(manager,start,60,{endsAt:'2026-09-25T08:00:00Z'}),{code:'INVALID_DURATION'});
});
