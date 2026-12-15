import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

function parsePositiveInt(
  value: string | undefined,
  fallback: number,
): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: parsePositiveInt(process.env.DB_POOL_MAX, 10),
  idleTimeoutMillis: parsePositiveInt(
    process.env.DB_POOL_IDLE_TIMEOUT_MS,
    30_000,
  ),
  connectionTimeoutMillis: parsePositiveInt(
    process.env.DB_POOL_CONNECT_TIMEOUT_MS,
    5_000,
  ),
  statement_timeout: parsePositiveInt(
    process.env.DB_STATEMENT_TIMEOUT_MS,
    15_000,
  ),
  idle_in_transaction_session_timeout: parsePositiveInt(
    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    30_000,
  ),
});
export const db = drizzle(pool, { schema });

export * from "./schema";
