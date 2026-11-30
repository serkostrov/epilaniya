import fs from 'node:fs';
import {mergeAccess} from '../../modules/domain/access/access-policy.mjs';
const defaults=JSON.parse(fs.readFileSync(new URL('../../config/design/access-defaults.json',import.meta.url),'utf8'));
export const testAccess=roles=>mergeAccess(roles.map(role=>defaults[role==='financier'?'epilaniya-accountant':role.startsWith('epilaniya-')?role:'epilaniya-'+role]).filter(Boolean));
