import { db } from "@workspace/db";
import type { PgTable, PgColumn } from "drizzle-orm/pg-core";
import { and, eq, sql } from "drizzle-orm";
import { expectedUpdatedAtZ } from "@workspace/api-zod";

// Re-export the shared zod schema under a friendlier name for routes that
// compose it into their generated/local request schemas (e.g.
// `z.object({ expectedUpdatedAt: expectedUpdatedAtSchema })`). The two names
// resolve to the same instance — `expectedUpdatedAtZ` is the historical name
// used by the api-zod package, and `expectedUpdatedAtSchema` is the alias
// preferred by the worker-portal / photos / invoices routes.
export const expectedUpdatedAtSchema = expectedUpdatedAtZ;

// Optimistic-concurrency helpers shared by mutation endpoints that need to
// detect "modified by someone else" conflicts. Callers pass `expectedUpdatedAt`
// (the row's updatedAt as the client last saw it). The conditional UPDATE on
// the parent row's updatedAt only succeeds if the row hasn't been touched
// since, so two concurrent admins (or admin + worker / admin + customer
// upload) can't silently overwrite each other.
//
// The same helpers are used by the job mutation endpoints (photos, documents,
// worker-portal uploads) and the estimate photo endpoints. They are
// parameterized by the parent table so we don't drift across copies.

export type ParsedExpectedUpdatedAt =
  | { ok: true; date: Date }
  | { ok: false; status: number; error: string };

// Imperative wrapper around the shared `expectedUpdatedAtZ` zod schema for
// the few code paths that don't go through `validateBody` — chiefly
// DELETE endpoints that read the token from the query string and a
// handful of multipart/form-data routes that haven't been migrated to a
// generated request schema yet. Body-validating handlers should prefer
// the generated zod schemas (UpdateJobBody, UpdateEstimateBody, etc.)
// directly, which already use `expectedUpdatedAtZ` under the hood thanks
// to the post-codegen patch in `lib/api-spec/scripts/inject-expected-updated-at.mjs`.
export function parseExpectedUpdatedAt(value: unknown): ParsedExpectedUpdatedAt {
  const result = expectedUpdatedAtZ.safeParse(value);
  if (!result.success) {
    return {
      ok: false,
      status: 400,
      error: result.error.issues[0]?.message ?? "Invalid expectedUpdatedAt",
    };
  }
  return { ok: true, date: result.data };
}

export type StaleRowConflict = {
  error: string;
  code: "stale_write";
  current: { updatedAt: string };
};

// The shape every parent table we care about exposes: an `id` PK column, a
// tenant-scoped `companyId` column, and an `updatedAt` timestamp we bump on
// every mutation.
export type ConcurrencyTable = PgTable & {
  id: PgColumn;
  companyId: PgColumn;
  updatedAt: PgColumn;
};

export async function buildStaleRowConflict(
  table: ConcurrencyTable,
  id: number,
  companyId: number,
  message: string,
): Promise<StaleRowConflict | null> {
  const [latest] = await db
    .select({ updatedAt: table.updatedAt })
    .from(table)
    .where(and(eq(table.id, id), eq(table.companyId, companyId)));
  if (!latest) return null;
  return {
    error: message,
    code: "stale_write",
    current: { updatedAt: (latest.updatedAt as Date).toISOString() },
  };
}

// Bumps the parent row's updatedAt only if the row is still at the expected
// version. Returns the new updatedAt on success, or null if the row was
// modified elsewhere (caller should respond with the stale-write 409 envelope).
export async function bumpRowUpdatedAtIfFresh(
  table: ConcurrencyTable,
  id: number,
  companyId: number,
  expectedDate: Date,
): Promise<Date | null> {
  const newUpdatedAt = new Date();
  const updated = await db
    .update(table)
    // The generic ConcurrencyTable can't carry the table's full insert/update
    // shape into drizzle's typings, so we narrow the set source by hand.
    .set({ updatedAt: newUpdatedAt } as Record<string, unknown>)
    .where(and(
      eq(table.id, id),
      eq(table.companyId, companyId),
      sql`date_trunc('milliseconds', ${table.updatedAt}) = ${expectedDate}`,
    ))
    .returning({ updatedAt: table.updatedAt });
  if (updated.length === 0) return null;
  return updated[0].updatedAt as Date;
}
