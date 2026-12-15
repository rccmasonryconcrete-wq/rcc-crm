import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

// Atomic estimate-number allocator.
//
// Three routes need to allocate "the next" RCC/estimate number:
//   - POST /estimates
//   - POST /leads (convert-to-client step)
//   - POST /request-info  (customer-form draft estimate)
//
// All three previously used a SELECT MAX → compute → INSERT pattern that is
// not race-safe under PostgreSQL's default read-committed isolation. Two
// concurrent transactions both see the same MAX before either inserts and
// produce duplicate estimate_numbers.
//
// The fix is a tiny per-company counter table backed by a single upsert
// statement. The upsert acquires a row-level lock on
// estimate_counters(company_id), so concurrent allocations serialize on it
// and each caller observes a unique `val`. We seed the counter from the
// existing MAX(estimate_number) the first time it is touched, and use
// GREATEST() in the conflict path so the counter stays correct even if
// historical / backfill code paths have inserted estimates that bypassed
// this helper.

const BASE_NUM = 4380;

// Loose executor type so callers can pass the top-level `db` or a Drizzle
// transaction handle (`tx`) without dragging the full transaction generic
// through every signature.
type Executor = {
  execute: (query: ReturnType<typeof sql>) => Promise<{ rows: Array<{ val: number | string }> }>;
};

export async function nextEstimateNumber(
  companyId: number,
  executor: Executor = db as unknown as Executor,
): Promise<string> {
  if (!Number.isInteger(companyId) || companyId <= 0) {
    throw new Error("nextEstimateNumber: companyId must be a positive integer");
  }

  // The CTE computes a seed = max(existing estimate numbers, BASE_NUM - 1).
  // The INSERT uses (seed + 1) so a fresh counter starts at BASE_NUM (or
  // higher if historical rows already exceed it). On conflict the existing
  // row's val is bumped, but we GREATEST it against the seed so any
  // out-of-band INSERTs into estimates (backfills, manual data fixes) are
  // also caught up on the next allocation.
  const result = await executor.execute(sql`
    WITH seed AS (
      SELECT GREATEST(
        COALESCE(
          (
            SELECT MAX(NULLIF(regexp_replace(estimate_number, '[^0-9]', '', 'g'), '')::bigint)
            FROM estimates
            WHERE company_id = ${companyId}
          ),
          0
        ),
        ${BASE_NUM - 1}::bigint
      ) AS v
    )
    INSERT INTO estimate_counters (company_id, val)
    VALUES (${companyId}, ((SELECT v FROM seed) + 1)::integer)
    ON CONFLICT (company_id) DO UPDATE
      SET val = GREATEST(estimate_counters.val + 1, EXCLUDED.val),
          updated_at = now()
    RETURNING val
  `);

  const row = result.rows[0];
  if (!row || (typeof row.val !== "number" && typeof row.val !== "string")) {
    throw new Error("nextEstimateNumber: failed to allocate counter value");
  }
  return String(row.val);
}

// Recognises Postgres unique_violation (SQLSTATE 23505) coming from the
// estimates_company_estimate_number_unique constraint. Used by the three
// call sites as a safety net so a "race that slipped through" surfaces as
// a clean 409 instead of a cryptic 500.
export function isEstimateNumberConflict(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    code?: string;
    constraint?: string;
    constraint_name?: string;
    cause?: unknown;
    message?: string;
  };
  if (e.code === "23505") {
    const name = e.constraint || e.constraint_name || "";
    if (name.includes("estimate_number")) return true;
    // Some drivers don't expose `constraint` on the top-level error; fall
    // back to the message text.
    if (typeof e.message === "string" && e.message.includes("estimates_company_estimate_number_unique")) {
      return true;
    }
    return false;
  }
  if (e.cause && e.cause !== err) return isEstimateNumberConflict(e.cause);
  return false;
}
