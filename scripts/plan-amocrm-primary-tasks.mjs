#!/usr/bin/env node
// Offline only: pass a scoped, sanitized WF-24 snapshot and pipeline stages on stdin.
import {planAmocrmPrimaryTasks} from '../modules/domain/crm/amocrm-primary-task-plan.mjs';
let input='';
try {
 for await (const chunk of process.stdin) {
  input+=chunk;
  if(Buffer.byteLength(input)>5_000_000)throw new Error('INPUT_TOO_LARGE');
 }
 const result=planAmocrmPrimaryTasks(JSON.parse(input));
 process.stdout.write(`${JSON.stringify({dryRun:true,changesApplied:false,...result},null,2)}\n`);
} catch(error) {
 process.stderr.write(`PLAN_FAILED: ${error.message}\n`);
 process.exitCode=1;
}
