#!/usr/bin/env node
import {payrollBackupBindingHash} from '../../modules/domain/payroll/payroll-backup-binding.mjs';
let input='';
for await (const chunk of process.stdin) {
 input+=chunk;
 if (Buffer.byteLength(input)>4*1024*1024) throw new Error('INPUT_TOO_LARGE');
}
const data=JSON.parse(input);
if (!data || Object.keys(data).sort().join(',') !== 'attachmentHashes,request') throw new Error('INVALID_INPUT');
process.stdout.write(JSON.stringify({bindingHash:payrollBackupBindingHash(data.request,data.attachmentHashes)})+'\n');
