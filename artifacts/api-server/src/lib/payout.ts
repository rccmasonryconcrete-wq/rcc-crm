// The contractor payout rate and rounding live in exactly one place:
// the shared `@workspace/payout` lib. This file re-exports it so existing
// `./payout` / `../lib/payout` imports keep working, and adds the lookup for
// each company's own sub payout percent (set in Settings).
import { db, companiesTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { DEFAULT_SUB_PAYOUT_PERCENT } from "@workspace/payout";

export {
  WORKER_PAYOUT_RATE,
  DEFAULT_SUB_PAYOUT_PERCENT,
  suggestedWorkerPayout,
  workerPayoutFromEstimatedValue,
  resolveWorkerPayout,
} from "@workspace/payout";

type Executor = Pick<typeof db, "select">;

// The company's suggested sub payout percent. Falls back to the default (61)
// if the company row is missing or the column hasn't been migrated yet.
export async function getCompanySubPayoutPercent(
  companyId: number,
  executor: Executor = db,
): Promise<number> {
  try {
    const [row] = await executor
      .select({ percent: companiesTable.subPayoutPercent })
      .from(companiesTable)
      .where(eq(companiesTable.id, companyId));
    return row?.percent ?? DEFAULT_SUB_PAYOUT_PERCENT;
  } catch {
    return DEFAULT_SUB_PAYOUT_PERCENT;
  }
}
