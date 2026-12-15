import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

// Atomic invoice-number allocator.
//
// Two routes need to allocate "the next" invoice number:
//   - POST /invoices
//   - POST /leads/:id/convert  (lead-completion path that creates an invoice)
//   - The startup backfill in `backfillCompletedLeadInvoices` also uses it.
//
// All three previously used a SELECT count(*) → +1 → INSERT pattern that is
// not race-safe under PostgreSQL's default read-committed isolation. Two
// concurrent transactions both see the same count before either inserts and
// produce duplicate invoice_numbers.
//
// The fix is a tiny per-company counter table backed by a single upsert
// statement. The upsert acquires a row-level lock on
// invoice_counters(company_id), so concurrent allocations serialize on it
// and each caller observes a unique `val`. We seed the counter from the
// existing MAX(invoice_number) the first time it is touched, and use
// GREATEST() in the conflict path so the counter stays correct even if
// historical / backfill code paths have inserted invoices that bypassed
// this helper.

// Loose executor type so callers can pass the top-level `db` or a Drizzle
// transaction handle (`tx`) without dragging the full transaction generic
// through every signature.
type Executor = {
  execute: (query: ReturnType<typeof sql>) => Promise<{ rows: Array<{ val: number | string }> }>;
};

export async function nextInvoiceNumber(
  companyId: number,
  executor: Executor = db as unknown as Executor,
): Promise<string> {
  if (!Number.isInteger(companyId) || companyId <= 0) {
    throw new Error("nextInvoiceNumber: companyId must be a positive integer");
  }

  // The CTE computes a seed = max(existing invoice numbers, 0). The INSERT
  // uses (seed + 1) so a fresh counter starts at 1 (or higher if historical
  // rows already exceed it). On conflict the existing row's val is bumped,
  // but we GREATEST it against the seed so any out-of-band INSERTs into
  // invoices (backfills, manual data fixes) are also caught up on the next
  // allocation.
  const result = await executor.execute(sql`
    WITH seed AS (
      SELECT COALESCE(
        (
          SELECT MAX(NULLIF(regexp_replace(invoice_number, '[^0-9]', '', 'g'), '')::bigint)
          FROM invoices
          WHERE company_id = ${companyId}
        ),
        0
      ) AS v
    )
    INSERT INTO invoice_counters (company_id, val)
    VALUES (${companyId}, ((SELECT v FROM seed) + 1)::integer)
    ON CONFLICT (company_id) DO UPDATE
      SET val = GREATEST(invoice_counters.val + 1, EXCLUDED.val),
          updated_at = now()
    RETURNING val
  `);

  const row = result.rows[0];
  if (!row || (typeof row.val !== "number" && typeof row.val !== "string")) {
    throw new Error("nextInvoiceNumber: failed to allocate counter value");
  }
  const num = Number(row.val);
  return `INV-${String(num).padStart(4, "0")}`;
}

// Recognises Postgres unique_violation (SQLSTATE 23505) coming from the
// invoices_company_invoice_number_unique constraint. Used by the call
// sites as a safety net so a "race that slipped through" surfaces as
// a clean 409 instead of a cryptic 500.
export function isInvoiceNumberConflict(err: unknown): boolean {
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
    if (name.includes("invoice_number")) return true;
    // Some drivers don't expose `constraint` on the top-level error; fall
    // back to the message text.
    if (typeof e.message === "string" && e.message.includes("invoices_company_invoice_number_unique")) {
      return true;
    }
    return false;
  }
  if (e.cause && e.cause !== err) return isInvoiceNumberConflict(e.cause);
  return false;
}
