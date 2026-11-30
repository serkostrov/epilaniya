// Hourly maintenance, after the explicit 0004 migration. No provider calls.
import { pathToFileURL } from 'node:url';
import { Database } from '../../modules/domain/store.mjs';
import { cleanupPhoneVerification } from '../../modules/public-booking/verification.mjs';

export async function run(db) {
  const totals={challenges:0,budgets:0,events:0};
  // Bound each transaction and the entire invocation; another run continues.
  for(let batch=0;batch<20;batch++) {
    const counts=await cleanupPhoneVerification(db,{limit:500});
    for(const key of Object.keys(totals)) totals[key]+=counts[key];
    if(Object.values(counts).every(count=>count<500)) break;
  }
  return totals;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const db=new Database();
  try {console.log(JSON.stringify(await run(db)));}
  catch {process.exitCode=1;console.error('Phone verification cleanup failed');}
  finally {await db.close();}
}
