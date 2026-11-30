import assert from 'node:assert/strict';
import test from 'node:test';
import {localDateInZone} from '../../modules/domain/access/auth.mjs';

test('branch assignment date follows network civil day, not UTC day',()=>{
  const instant=new Date('2026-09-27T22:10:00Z');
  assert.equal(localDateInZone('Europe/Volgograd',instant),'2026-09-28');
  assert.equal(localDateInZone('America/Los_Angeles',instant),'2026-09-27');
  assert.notEqual(localDateInZone('Europe/Volgograd',instant),instant.toISOString().slice(0,10));
});
