import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadEnvironment } from '../../modules/domain/config.mjs';
import { loadSipoutCdrSources } from '../../modules/integrations/sipout-cdr.mjs';

export function prepareSipoutCdrConfig(values, env = process.env) {
  const key = env[values['key-env']];
  if (!/^[1-9]\d{0,18}$/.test(values.network ?? '') || !/^[1-9]\d{0,18}$/.test(values.connection ?? '') ||
      !values['confirmed-account']?.trim() || values['confirmed-account'].length > 200 || !/^EPILANIYA_[A-Z0-9_]+$/.test(values['key-env'] ?? '') || !key?.trim()) {
    throw new Error('Укажите network, connection, confirmed-account и key-env с настроенным серверным ключом');
  }
  const cutoverAt = values.cutover ? new Date(values.cutover).toISOString() : new Date().toISOString();
  const timeZone = values.timezone ?? 'Europe/Moscow';
  new Intl.DateTimeFormat('en-GB', { timeZone }).format();
  return {
    version: 1,
    sources: [{
      networkId: values.network, connectionId: values.connection, accountId: values['confirmed-account'],
      apiKeyEnv: values['key-env'], apiKeySha256: createHash('sha256').update(key).digest('hex'),
      cutoverAt, timeZone,
    }],
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { values } = parseArgs({ options: {
      network: { type: 'string' }, connection: { type: 'string' }, 'confirmed-account': { type: 'string' },
      'key-env': { type: 'string' }, cutover: { type: 'string' }, timezone: { type: 'string' },
      output: { type: 'string' }, apply: { type: 'boolean', default: false },
    } });
    loadEnvironment();
    const config = prepareSipoutCdrConfig(values);
    const output = resolve(values.output ?? '.runtime/sipout-cdr.json');
    if (values.apply) {
      mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
      writeFileSync(output, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      loadSipoutCdrSources({ EPILANIYA_SIPOUT_CDR_CONFIG_FILE: output });
    }
    // Do not print the key, its fingerprint, account IDs or source rows.
    console.log(JSON.stringify({ applied: values.apply, sources: 1, cutoverAt: config.sources[0].cutoverAt }));
  } catch {
    console.error('SIPOUT_CDR_CONFIG_FAILED: проверьте параметры, ключ и отсутствие выходного файла');
    process.exitCode = 1;
  }
}
