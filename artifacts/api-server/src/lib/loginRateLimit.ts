// Login rate limiter / lockout, keyed by a scope + identifier (e.g.
// "admin-login:jane@x.com") so one account being brute-forced never locks
// anyone else out. After MAX_LOGIN_FAILURES failed attempts within
// WINDOW_MS the key is locked for LOCK_MS; any success clears the slate.
//
// State is persisted in Postgres (login_rate_limits) so lockouts survive
// API-server restarts and are shared across instances when the server
// scales out. The database is AUTHORITATIVE:
//  - recording a failure and crossing the lock threshold happen in ONE
//    atomic upsert, so the instant the counter reaches the limit every
//    instance sees the lock (no increment→lock gap another instance could
//    slip a login attempt through, and no crash window that leaves a
//    threshold-reaching count unlocked);
//  - lock checks read the row from Postgres on every call, so a clear on
//    any instance (successful login, password reset) is immediately
//    honored everywhere — no per-process cache can keep 429ing a user
//    whose lock was already cleared elsewhere.
// A small in-memory mirror exists ONLY as a fallback for when Postgres is
// unreachable or the driver response is unrecognizable (fail open on
// cross-instance sharing rather than 500ing every login).
//
// All DB access goes through raw `db.execute(sql...)` on purpose: route
// tests replace `db` with a queue-based mock whose `execute` does NOT
// consume the staged result queue, so the limiter never shifts test
// fixtures meant for the route under test. That mock resolves to a bare
// array (not a pg QueryResult), which the code below treats as "no usable
// DB" — so unit/route tests exercise the in-memory fallback path.

import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

const WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;
export const MAX_LOGIN_FAILURES = 5;

interface Entry {
  failures: number[]; // timestamps (ms)
  lockedUntil: number;
}

// Fallback-only state; never consulted while Postgres answers.
const entries = new Map<string, Entry>();

function key(scope: string, identifier: string): string {
  return `${scope}:${identifier.trim().toLowerCase()}`;
}

// drizzle's node-postgres `db.execute` resolves to a pg QueryResult with a
// `.rows` array. Anything else (e.g. the test mock's bare array) is not a
// usable database answer — return null so the caller falls back to memory.
function queryRows(res: unknown): Array<Record<string, unknown>> | null {
  const rows = (res as { rows?: unknown })?.rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : null;
}

function tsMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" || typeof value === "number") {
    const t = new Date(value).getTime();
    return Number.isFinite(t) ? t : 0;
  }
  return 0;
}

function secondsLeft(lockedUntil: number, now: number): number {
  return lockedUntil > now ? Math.ceil((lockedUntil - now) / 1000) : 0;
}

/** Returns remaining lock time in seconds, or 0 when not locked. */
export async function lockedForSeconds(
  scope: string,
  identifier: string,
  now = Date.now(),
): Promise<number> {
  const k = key(scope, identifier);
  try {
    const res = await db.execute(sql`
      SELECT locked_until FROM login_rate_limits WHERE key = ${k}
    `);
    const rows = queryRows(res);
    if (rows) {
      // Authoritative answer (including "no row / not locked"). Never
      // overlay cached state on top — a clear on another instance must
      // take effect here immediately.
      return secondsLeft(tsMs(rows[0]?.locked_until), now);
    }
  } catch (err) {
    console.error("[LoginRateLimit] lock lookup failed (falling back to in-memory state):", err);
  }
  const entry = entries.get(k);
  return entry ? secondsLeft(entry.lockedUntil, now) : 0;
}

export async function recordLoginFailure(
  scope: string,
  identifier: string,
  now = Date.now(),
): Promise<void> {
  const k = key(scope, identifier);

  // In-memory fallback mirror (drives behavior only when the DB is down
  // or mocked). Same thresholds as the durable path.
  const entry = entries.get(k) ?? { failures: [], lockedUntil: 0 };
  entry.failures = entry.failures.filter((t) => now - t < WINDOW_MS);
  entry.failures.push(now);
  if (entry.failures.length >= MAX_LOGIN_FAILURES) {
    entry.lockedUntil = now + LOCK_MS;
    entry.failures = [];
  }
  entries.set(k, entry);

  // Durable, ATOMIC counter + lock: a single upsert either starts a new
  // 15-minute window or increments the current one, and — in the same
  // statement — stamps locked_until the moment the incremented count
  // reaches the threshold. `nc` (new count) is the post-increment value:
  // 1 when the previous window expired, failure_count + 1 otherwise.
  try {
    const nowTs = now / 1000;
    const cutTs = (now - WINDOW_MS) / 1000;
    const lockTs = (now + LOCK_MS) / 1000;
    const res = await db.execute(sql`
      INSERT INTO login_rate_limits AS lrl (key, failure_count, window_started_at, locked_until)
      VALUES (
        ${k},
        CASE WHEN 1 >= ${MAX_LOGIN_FAILURES} THEN 0 ELSE 1 END,
        to_timestamp(${nowTs}),
        CASE WHEN 1 >= ${MAX_LOGIN_FAILURES} THEN to_timestamp(${lockTs}) ELSE NULL END
      )
      ON CONFLICT (key) DO UPDATE SET
        failure_count = CASE
          WHEN (CASE WHEN lrl.window_started_at <= to_timestamp(${cutTs}) THEN 1 ELSE lrl.failure_count + 1 END) >= ${MAX_LOGIN_FAILURES}
          THEN 0
          ELSE (CASE WHEN lrl.window_started_at <= to_timestamp(${cutTs}) THEN 1 ELSE lrl.failure_count + 1 END)
        END,
        window_started_at = CASE
          WHEN lrl.window_started_at <= to_timestamp(${cutTs})
          THEN to_timestamp(${nowTs})
          ELSE lrl.window_started_at
        END,
        locked_until = CASE
          WHEN (CASE WHEN lrl.window_started_at <= to_timestamp(${cutTs}) THEN 1 ELSE lrl.failure_count + 1 END) >= ${MAX_LOGIN_FAILURES}
          THEN to_timestamp(${lockTs})
          ELSE lrl.locked_until
        END
      RETURNING locked_until
    `);
    const rows = queryRows(res);
    if (rows) {
      // Keep the fallback mirror consistent with the authoritative answer.
      const lockedUntil = tsMs(rows[0]?.locked_until);
      if (lockedUntil > now) entries.set(k, { failures: [], lockedUntil });
    }
  } catch (err) {
    console.error("[LoginRateLimit] failed to persist failure (in-memory only):", err);
  }
}

export async function clearLoginFailures(scope: string, identifier: string): Promise<void> {
  const k = key(scope, identifier);
  entries.delete(k);
  try {
    // Also opportunistically prune long-expired locks so the table can't
    // grow without bound.
    await db.execute(sql`
      DELETE FROM login_rate_limits
      WHERE key = ${k}
         OR (locked_until IS NOT NULL AND locked_until < now() - interval '1 day')
    `);
  } catch (err) {
    console.error("[LoginRateLimit] failed to clear persisted failures:", err);
  }
}

/** Test helper: wipe all in-memory limiter state. */
export function resetLoginRateLimit(): void {
  entries.clear();
}

/** Standard 429 body for a locked identifier. */
export function lockedResponse(seconds: number): { error: string } {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return { error: `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` };
}
