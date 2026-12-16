// The contractor payout rate and rounding live in exactly one place:
// the shared `@workspace/payout` lib. This file just re-exports it so existing
// `@/lib/payout` imports keep working.
export {
  WORKER_PAYOUT_RATE,
  DEFAULT_SUB_PAYOUT_PERCENT,
  suggestedWorkerPayout,
  workerPayoutFromEstimatedValue,
  resolveWorkerPayout,
} from "@workspace/payout";
