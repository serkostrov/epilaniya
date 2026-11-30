import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";

function digest(value: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error("Invalid identifier");
  return createHash("sha256").update(value).digest("hex");
}
async function transaction<T>(
  pool: Pool,
  action: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout = '20s'");
    await db.query("SET LOCAL statement_timeout = '25s'");
    const result = await action(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}
export async function beginAttempt(pool: Pool, lineage: string, state: string) {
  const owner = digest(lineage),
    attempt = digest(state);
  return transaction(pool, async (db) => {
    await db.query(
      "INSERT INTO public.epilaniya_oauth_lineages(lineage_hash, expires_at) VALUES ($1, now() + interval '31 days') ON CONFLICT (lineage_hash) DO NOTHING",
      [owner],
    );
    const row = await db.query(
      "SELECT generation, logout_pending FROM public.epilaniya_oauth_lineages WHERE lineage_hash=$1 FOR UPDATE",
      [owner],
    );
    if (row.rows[0].logout_pending) return false;
    await db.query(
      "UPDATE public.epilaniya_oauth_lineages SET expires_at=GREATEST(expires_at, now() + interval '31 days') WHERE lineage_hash=$1",
      [owner],
    );
    await db.query(
      "INSERT INTO public.epilaniya_oauth_attempts(attempt_hash,lineage_hash,generation,expires_at) VALUES ($1,$2,$3,now()+interval '10 minutes')",
      [attempt, owner, row.rows[0].generation],
    );
    return true;
  });
}
export async function finishAttempt(
  pool: Pool,
  lineage: string,
  state: string,
  sessionId: string,
  payload: string,
  lifetime: number,
): Promise<string | null> {
  const owner = digest(lineage),
    attempt = digest(state),
    session = digest(sessionId);
  if (!Number.isInteger(lifetime) || lifetime <= 0 || lifetime > 30 * 86400)
    throw new Error("Invalid session lifetime");
  return transaction(pool, async (db) => {
    const row = await db.query(
      "SELECT generation, logout_pending FROM public.epilaniya_oauth_lineages WHERE lineage_hash=$1 FOR UPDATE",
      [owner],
    );
    if (!row.rowCount || row.rows[0].logout_pending) return null;
    const pending = await db.query(
      "SELECT generation FROM public.epilaniya_oauth_attempts WHERE attempt_hash=$1 AND lineage_hash=$2 AND completed=false AND expires_at > clock_timestamp() FOR UPDATE",
      [attempt, owner],
    );
    if (
      !pending.rowCount ||
      pending.rows[0].generation !== row.rows[0].generation
    )
      return null;
    await db.query(
      "INSERT INTO public.epilaniya_frontend_sessions(id_hash,payload,expires_at) VALUES ($1,$2,now()+$3*interval '1 second')",
      [session, payload, lifetime],
    );
    await db.query(
      "UPDATE public.epilaniya_oauth_attempts SET completed=true, session_hash=$2, expires_at=GREATEST(expires_at, now()+$3*interval '1 second') WHERE attempt_hash=$1",
      [attempt, session, lifetime],
    );
    return String(row.rows[0].generation);
  });
}
// First commit the CRM revocation. A provider timeout must leave login blocked,
// with enough state to retry only the original native logout.
export async function beginLogout(
  pool: Pool,
  lineage: string,
  sessionId: string,
  nativeCookie: string | undefined,
) {
  const owner = digest(lineage);
  const session = digest(sessionId);
  const native = nativeCookie
    ? createHash("sha256").update(nativeCookie).digest("hex")
    : null;
  return transaction(pool, async (db) => {
    const row = (
      await db.query(
        "SELECT generation, logout_pending, logout_session_hash, logout_cookie_hash FROM public.epilaniya_oauth_lineages WHERE lineage_hash=$1 FOR UPDATE",
        [owner],
      )
    ).rows[0];
    if (!row) return "stale";
    if (row.logout_session_hash === session) {
      if (!row.logout_pending) return "done";
      return row.logout_cookie_hash === native ? "pending" : "stale";
    }
    if (row.logout_pending) return "stale";
    const ownsSession = await db.query(
      "SELECT 1 FROM public.epilaniya_oauth_attempts WHERE lineage_hash=$1 AND generation=$2 AND session_hash=$3",
      [owner, row.generation, session],
    );
    if (!ownsSession.rowCount) return "stale";
    await db.query(
      "DELETE FROM public.epilaniya_frontend_sessions WHERE id_hash IN (SELECT session_hash FROM public.epilaniya_oauth_attempts WHERE lineage_hash=$1 AND generation=$2)",
      [owner, row.generation],
    );
    await db.query(
      "UPDATE public.epilaniya_oauth_lineages SET generation=generation+1, logout_pending=true, logout_session_hash=$2, logout_cookie_hash=$3 WHERE lineage_hash=$1",
      [owner, session, native],
    );
    return "pending";
  });
}

export async function finishLogout(
  pool: Pool,
  lineage: string,
  sessionId: string,
  endNativeSession: () => Promise<void>,
) {
  const owner = digest(lineage);
  const session = digest(sessionId);
  return transaction(pool, async (db) => {
    const row = (
      await db.query(
        "SELECT logout_pending, logout_session_hash FROM public.epilaniya_oauth_lineages WHERE lineage_hash=$1 FOR UPDATE",
        [owner],
      )
    ).rows[0];
    if (row?.logout_session_hash !== session) return false;
    if (!row.logout_pending) return true;
    await endNativeSession();
    await db.query(
      "UPDATE public.epilaniya_oauth_lineages SET logout_pending=false, logout_cookie_hash=NULL WHERE lineage_hash=$1",
      [owner],
    );
    return true;
  });
}
