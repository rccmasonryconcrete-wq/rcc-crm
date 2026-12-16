import { db, leadsTable, jobsTable, estimatesTable } from "@workspace/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { suggestedWorkerPayout } from "@workspace/payout";
import { getCompanySubPayoutPercent } from "./payout";

type Database = typeof db;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type DbOrTx = Database | Transaction;

// Keep the pipeline's displayed pricing in lockstep with the quote it came
// from. The Scheduled Leads / RTP cards show `leads.estimated_value`, and the
// RTP deposit math reads `jobs.total_value` — both are snapshotted when the
// lead/job is created and were never refreshed when the quote was later
// edited, so an updated quote total silently kept showing the old price.
//
// Matching is deliberately the PRECISE tier only: leads whose rcc_number
// equals the estimate's estimateNumber (same company). Those were created
// together with the quote, so the link is unambiguous. We never fall back to
// client-id/contact matching here — a client can have several projects and
// blindly repricing the wrong one is worse than leaving a stale number.
//
// Completed/cancelled work is left untouched: its price is history that
// invoices and bookkeeping were built on.
export interface SyncQuotePricingResult {
  leadsUpdated: number;
  jobsUpdated: number;
  payoutsUpdated: number;
}

export interface SyncQuotePricingOptions {
  // When true (used by the one-time backfill), an explicitly stored payout
  // that no longer matches the suggested 61% of the CURRENT quote total is
  // re-synced even if the displayed price didn't change in this call. Live
  // quote edits use the default (false): a stored payout only re-follows
  // when the quote total actually changed, so an admin's custom payout
  // sticks until the next price update.
  repairStalePayouts?: boolean;
}

export async function syncQuotePricingForEstimate(
  estimate: { companyId: number; estimateNumber: string | null; total: string | number | null },
  executor: DbOrTx = db,
  options: SyncQuotePricingOptions = {},
): Promise<SyncQuotePricingResult> {
  const result: SyncQuotePricingResult = { leadsUpdated: 0, jobsUpdated: 0, payoutsUpdated: 0 };
  const total = estimate.total != null ? Number(estimate.total) : NaN;
  if (!estimate.estimateNumber || !Number.isFinite(total) || total < 0) return result;

  // Precise-tier leads for this quote, excluding finished pipelines.
  const leads = await executor
    .select({
      id: leadsTable.id,
      convertedToClientId: leadsTable.convertedToClientId,
      estimatedValue: leadsTable.estimatedValue,
      payout: leadsTable.payout,
    })
    .from(leadsTable)
    .where(
      and(
        eq(leadsTable.companyId, estimate.companyId),
        eq(leadsTable.rccNumber, estimate.estimateNumber),
        sql`${leadsTable.stage} NOT IN ('completed', 'cancelled')`,
      ),
    );
  if (leads.length === 0) return result;

  const leadIds = leads.map((l) => l.id);
  await executor
    .update(leadsTable)
    .set({ estimatedValue: String(total), updatedAt: new Date() })
    .where(and(eq(leadsTable.companyId, estimate.companyId), inArray(leadsTable.id, leadIds)));
  result.leadsUpdated = leadIds.length;

  // Sub payout follows the price. A NULL stored payout already tracks the
  // price automatically (every surface falls back to the suggested 61% of
  // estimated value), so only explicitly stored payouts need re-syncing:
  //   - live edits: re-follow whenever the quote total changed
  //   - backfill (repairStalePayouts): also re-follow when the stored payout
  //     drifted from the suggested amount for the current total
  const payoutPercent = await getCompanySubPayoutPercent(estimate.companyId, executor);
  const suggested = suggestedWorkerPayout(total, payoutPercent);
  const payoutLeadIds = leads
    .filter((l) => {
      if (l.payout == null) return false;
      const prevPrice = l.estimatedValue != null ? Number(l.estimatedValue) : NaN;
      const priceChanged = !Number.isFinite(prevPrice) || prevPrice !== total;
      if (priceChanged) return true;
      return options.repairStalePayouts === true && Number(l.payout) !== suggested;
    })
    .map((l) => l.id);
  if (payoutLeadIds.length > 0) {
    await executor
      .update(leadsTable)
      .set({ payout: String(suggested), updatedAt: new Date() })
      .where(and(eq(leadsTable.companyId, estimate.companyId), inArray(leadsTable.id, payoutLeadIds)));
    result.payoutsUpdated = payoutLeadIds.length;
  }

  // Refresh the live job's total for those leads' clients (the row the RTP
  // deposit threshold reads). Only active jobs — completed/cancelled keep
  // their historical value.
  const clientIds = [...new Set(leads.map((l) => l.convertedToClientId).filter((c): c is number => c != null))];
  if (clientIds.length > 0) {
    const updated = await executor
      .update(jobsTable)
      .set({ totalValue: String(total), updatedAt: new Date() })
      .where(
        and(
          eq(jobsTable.companyId, estimate.companyId),
          inArray(jobsTable.clientId, clientIds),
          sql`${jobsTable.status} NOT IN ('completed', 'cancelled')`,
        ),
      )
      .returning({ id: jobsTable.id });
    result.jobsUpdated = updated.length;
  }

  return result;
}

// One-time repair: re-sync every non-draft quote's total onto its precise-tier
// lead(s) and their live jobs, so prices that drifted before this fix (quote
// edited after the lead was created) catch up. Latest-updated estimate wins
// when the same estimate number has multiple rows.
export async function backfillQuotePricingSync(
  options: SyncQuotePricingOptions = {},
): Promise<void> {
  const estimates = await db
    .select({
      companyId: estimatesTable.companyId,
      estimateNumber: estimatesTable.estimateNumber,
      total: estimatesTable.total,
      updatedAt: estimatesTable.updatedAt,
    })
    .from(estimatesTable)
    .where(sql`${estimatesTable.status} <> 'draft'`);

  // Latest estimate per (company, number).
  const latest = new Map<string, (typeof estimates)[number]>();
  for (const e of estimates) {
    if (!e.estimateNumber) continue;
    const key = `${e.companyId}:${e.estimateNumber}`;
    const prev = latest.get(key);
    if (!prev || (e.updatedAt && (!prev.updatedAt || e.updatedAt > prev.updatedAt))) latest.set(key, e);
  }

  let leadsUpdated = 0;
  let jobsUpdated = 0;
  let payoutsUpdated = 0;
  for (const est of latest.values()) {
    const r = await syncQuotePricingForEstimate(est, db, options);
    leadsUpdated += r.leadsUpdated;
    jobsUpdated += r.jobsUpdated;
    payoutsUpdated += r.payoutsUpdated;
  }
  console.log(
    `[Backfill] Quote pricing sync: updated ${leadsUpdated} lead(s), ${jobsUpdated} job(s), ${payoutsUpdated} payout(s) from quote totals`,
  );
}
