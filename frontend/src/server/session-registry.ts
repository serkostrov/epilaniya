import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { seal, unseal } from "./crypto";

const COOKIE = "epilaniya-session-v2";
const AUDIENCE = "epilaniya-session-registry-v2";
let pool: Pool | undefined;
export function sessionDatabase() {
  const connectionString = process.env.FRONTEND_SESSION_DATABASE_URL;
  if (!connectionString) throw new Error("Session registry is not configured");
  return (pool ??= new Pool({
    connectionString,
    max: 5,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 25000,
    query_timeout: 30000,
  }));
}
function hash(id: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(id)) return null;
  return createHash("sha256").update(id).digest("hex");
}
const secret = () => process.env.FRONTEND_SESSION_SECRET ?? "";
export { COOKIE, AUDIENCE };
export async function createSession(
  data: Record<string, unknown>,
  maxAge: number,
) {
  const id = randomBytes(32).toString("base64url");
  const encrypted = await seal(data, secret(), AUDIENCE, maxAge);
  await sessionDatabase().query(
    "INSERT INTO public.epilaniya_frontend_sessions (id_hash, payload, expires_at) VALUES ($1,$2,now() + $3 * interval '1 second')",
    [hash(id), encrypted, maxAge],
  );
  return id;
}
export async function revokeSession(id: string | undefined) {
  const key = id && hash(id);
  if (!key) return;
  // DELETE waits for any refresh row lock; after commit no refresh can recreate it.
  await sessionDatabase().query(
    "DELETE FROM public.epilaniya_frontend_sessions WHERE id_hash=$1",
    [key],
  );
}
export async function withSession<T>(
  id: string | undefined,
  fn: (payload: Record<string, unknown>) => Promise<{
    value: T;
    payload?: Record<string, unknown>;
    maxAge?: number;
  }>,
): Promise<T | null> {
  const key = id && hash(id);
  if (!key) return null;
  const client = await sessionDatabase().connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '20s'");
    await client.query("SET LOCAL statement_timeout = '25s'");
    const rows = await client.query(
      "SELECT payload FROM public.epilaniya_frontend_sessions WHERE id_hash=$1 AND expires_at > now() FOR UPDATE",
      [key],
    );
    if (!rows.rowCount) {
      await client.query("COMMIT");
      return null;
    }
    const payload = await unseal(rows.rows[0].payload, secret(), AUDIENCE);
    const result = await fn(payload);
    if (result.payload && result.maxAge && result.maxAge > 0) {
      const encrypted = await seal(
        result.payload,
        secret(),
        AUDIENCE,
        result.maxAge,
      );
      await client.query(
        "UPDATE public.epilaniya_frontend_sessions SET payload=$2, expires_at=LEAST(expires_at, now() + $3 * interval '1 second') WHERE id_hash=$1",
        [key, encrypted, result.maxAge],
      );
    }
    await client.query("COMMIT");
    return result.value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
