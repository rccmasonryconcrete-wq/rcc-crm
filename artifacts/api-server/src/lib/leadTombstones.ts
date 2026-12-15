import { db, leadDeletionTombstonesTable, leadsTable } from "@workspace/db";
import { and, eq, or, sql } from "drizzle-orm";

type Database = typeof db;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type DbOrTx = Database | Transaction;

// Record an intentional lead deletion so the startup repair sweeps
// (backfillLeadsForOrphanedEstimates and the admin orphan repairs) never
// resurrect the lead from its still-existing quote(s). Captures every key
// the sweeps could use to rebuild the lead: RCC number (strongest), client
// pointer, and normalized-able contact info.
export async function recordLeadDeletionTombstone(
  lead: Pick<
    typeof leadsTable.$inferSelect,
    "companyId" | "rccNumber" | "convertedToClientId" | "email" | "phone" | "firstName" | "lastName"
  >,
  executor: DbOrTx = db,
): Promise<void> {
  await executor.insert(leadDeletionTombstonesTable).values({
    companyId: lead.companyId,
    rccNumber: lead.rccNumber || null,
    clientId: lead.convertedToClientId ?? null,
    email: lead.email || null,
    phone: lead.phone || null,
    firstName: lead.firstName || null,
    lastName: lead.lastName || null,
  });
}

export interface TombstoneMatchRef {
  rccNumber?: string | null;
  clientId?: number | null;
  email?: string | null;
  phone?: string | null;
}

// True when a deletion tombstone in this company matches the given
// quote/lead identity. Matching mirrors what the backfill sweeps use to
// (re)create a lead: exact RCC number first, then the client pointer, then
// normalized email / last-10-digits phone. Any hit means "an admin
// intentionally deleted this lead — do not recreate it".
export async function hasLeadDeletionTombstone(
  companyId: number,
  ref: TombstoneMatchRef,
  executor: DbOrTx = db,
): Promise<boolean> {
  const conds = [];
  const rcc = (ref.rccNumber || "").trim();
  if (rcc) {
    conds.push(eq(leadDeletionTombstonesTable.rccNumber, rcc));
  }
  if (ref.clientId != null) {
    conds.push(eq(leadDeletionTombstonesTable.clientId, ref.clientId));
  }
  const email = (ref.email || "").trim().toLowerCase();
  if (email) {
    conds.push(sql`lower(trim(${leadDeletionTombstonesTable.email})) = ${email}`);
  }
  const phone10 = (ref.phone || "").replace(/[^0-9]/g, "").slice(-10);
  if (phone10.length === 10) {
    conds.push(
      sql`right(regexp_replace(${leadDeletionTombstonesTable.phone}, '[^0-9]', '', 'g'), 10) = ${phone10}`,
    );
  }
  if (conds.length === 0) return false;

  const rows = await executor
    .select({ id: leadDeletionTombstonesTable.id })
    .from(leadDeletionTombstonesTable)
    .where(and(eq(leadDeletionTombstonesTable.companyId, companyId), or(...conds)))
    .limit(1);
  return rows.length > 0;
}
