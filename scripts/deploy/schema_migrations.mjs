// Selected, transactional SQL migrations. Importing this module never connects.
import {createHash} from 'node:crypto';
import {lstat, readdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const JOURNAL = 'public.epilaniya_schema_migrations';
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };

export async function loadMigrations(directory) {
  const names = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
  const result = [];
  for (const name of names) {
    requireThat(/^\d{4}_[a-z0-9_]+\.sql$/.test(name), 'Invalid migration filename');
    const filename = path.join(directory, name), info = await lstat(filename);
    requireThat(info.isFile() && !info.isSymbolicLink(), 'Migration must be a regular file');
    const sql = await readFile(filename, 'utf8');
    requireThat(sql.trim(), 'Empty migration');
    result.push({id: name.slice(0, -4), sql, checksum: createHash('sha256').update(sql).digest('hex')});
  }
  requireThat(new Set(result.map(item => item.id.slice(0, 4))).size === result.length,
    'Duplicate migration number');
  return result;
}

export function migrationPlan(migrations, applied, through) {
  requireThat(applied.length <= migrations.length, 'Database has unknown migrations');
  for (const [index, row] of applied.entries()) {
    requireThat(row.id === migrations[index]?.id, 'Applied migrations are not a known prefix');
    requireThat(row.checksum === migrations[index].checksum, `Applied migration changed: ${row.id}`);
  }
  const end = through === undefined ? migrations.length : migrations.findIndex(item => item.id === through) + 1;
  requireThat(through === undefined || end > 0, 'Unknown target migration');
  requireThat(end >= applied.length, 'Schema downgrade is not supported');
  return migrations.slice(applied.length, end);
}

export async function runMigrations(client, migrations, {apply = false, through, commit} = {}) {
  requireThat(!apply || (typeof through === 'string' && /^[0-9a-f]{40}$/.test(commit || '')),
    'Apply requires an explicit target migration and release commit');
  // Validate the target before any database operation.
  migrationPlan(migrations, [], through);
  await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
  try {
    if (apply) {
      const lock = await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired',
        ['epilaniya:schema-migrations:v1']);
      requireThat(lock.rows[0]?.acquired === true, 'Another schema migration is running');
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query("SET LOCAL statement_timeout = '60s'");
    }
    const relation = await client.query('SELECT to_regclass($1) AS relation', [JOURNAL]);
    const applied = relation.rows[0]?.relation
      ? (await client.query(`SELECT id, checksum FROM ${JOURNAL} ORDER BY id`)).rows : [];
    const pending = migrationPlan(migrations, applied, through);
    if (apply && pending.length) {
      await client.query(`CREATE TABLE IF NOT EXISTS ${JOURNAL} (
        id text PRIMARY KEY, checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
        release_commit text NOT NULL CHECK (release_commit ~ '^[0-9a-f]{40}$'),
        applied_at timestamptz NOT NULL DEFAULT now(), applied_by text NOT NULL DEFAULT current_user)`);
      for (const item of pending) {
        await client.query(item.sql);
        await client.query(`INSERT INTO ${JOURNAL} (id,checksum,release_commit) VALUES ($1,$2,$3)`,
          [item.id, item.checksum, commit]);
      }
    }
    await client.query('COMMIT');
    return {mode: apply ? 'apply' : 'plan', applied: applied.map(item => item.id),
      pending: pending.map(({id, checksum}) => ({id, checksum})), executed: apply ? pending.length : 0};
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function main(args) {
  const {parseArgs} = await import('node:util');
  const {values} = parseArgs({args, options: {
    apply: {type: 'boolean', default: false}, through: {type: 'string'}, commit: {type: 'string'},
  }});
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const migrations = await loadMigrations(path.join(root, 'migrations/domain'));
  requireThat(!values.apply || (values.through && /^[0-9a-f]{40}$/.test(values.commit || '')),
    'Apply requires --through and --commit');
  migrationPlan(migrations, [], values.through);
  // Database uses the existing installation's env and native registry.
  const {Database} = await import('../../modules/domain/store.mjs');
  const db = new Database();
  let client;
  try {
    client = await db.pool.connect();
    console.log(JSON.stringify(await runMigrations(client, migrations, values)));
  } finally { client?.release(); await db.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    // Do not print DSNs or SQL parameters from a provider error.
    console.error(JSON.stringify({status: 'HOLD', error: error.code || 'MIGRATION_FAILED',
      message: error.code ? 'Проверьте миграцию и приватный журнал БД.' : error.message}));
    process.exitCode = 1;
  });
}
