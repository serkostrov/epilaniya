import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const ROOT = process.env.EPILANIYA_RUNTIME_ROOT ? path.resolve(process.env.EPILANIYA_RUNTIME_ROOT) : SOURCE_ROOT;
export function loadEnvironment(file = path.join(ROOT, '.runtime/domain.env')) {
  if (fs.existsSync(file)) for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) { try { value=JSON.parse(value); } catch { value=value.slice(1,-1); } }
    else if (value.startsWith("'") && value.endsWith("'")) value=value.slice(1,-1);
    process.env[match[1]]=value;
  }
}
loadEnvironment();
const providerSecretsFile = path.join(ROOT, '.runtime/providers.env');
if (fs.existsSync(providerSecretsFile)) {
  const mode = fs.statSync(providerSecretsFile).mode & 0o777;
  if (mode & 0o077) throw new Error('Provider secrets file must be private (chmod 600 .runtime/providers.env)');
  for (const line of fs.readFileSync(providerSecretsFile, 'utf8').split('\n')) {
    const match = line.match(/^(EPILANIYA_[A-Z0-9_]+)=(.*)$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    process.env[match[1]] = match[2].trim();
  }
}
export const blueprint=JSON.parse(fs.readFileSync(path.join(SOURCE_ROOT,'config/design/04-configuration-blueprint.json'),'utf8'));
export const definitions=Object.fromEntries(blueprint.module_definitions.map(m=>[m.handle,m]));
export function readRegistry() {
  const file=process.env.EPILANIYA_REGISTRY || path.join(ROOT,'config/generated/registry.json');
  if (!fs.existsSync(file)) throw new Error('Corteza configuration has not been provisioned: config/generated/registry.json');
  return JSON.parse(fs.readFileSync(file,'utf8'));
}
export const settings=()=>({database:process.env.DB_DSN, corteza:(process.env.CORTEZA_BASE_URL||'http://127.0.0.1:18082').replace(/\/$/,''),port:Number(process.env.DOMAIN_PORT||18083),workflowSecret:process.env.DOMAIN_WORKFLOW_SECRET});
