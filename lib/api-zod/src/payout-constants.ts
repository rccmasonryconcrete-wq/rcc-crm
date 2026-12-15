// The suggested contractor (1099 sub) payout rate is defined exactly once, in
// the shared `@workspace/payout` lib. This module re-exports it so existing
// `@workspace/api-zod` consumers of `WORKER_PAYOUT_RATE` keep working without
// duplicating the literal across the app/server boundary.
export { WORKER_PAYOUT_RATE } from "@workspace/payout";
