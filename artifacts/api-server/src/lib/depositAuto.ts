// Shared deposit auto-paid rule, used by both the RTP checklist and the
// client portal so the two can never diverge.
//
// Compute the deposit threshold (dollar amount that must be collected) and
// whether recorded deposits auto-satisfy it. When no quote total is known we
// fall back gracefully to the old "any deposit recorded" rule so a missing
// total never permanently blocks the checklist (or shows a homeowner a
// pay-deposit button for a deposit they already paid).
export const DEPOSIT_THRESHOLD_FRACTION = 0.25;

export function computeDepositAuto(depositsTotal: number, quoteTotal: number | null) {
  const hasTotal = quoteTotal != null && quoteTotal > 0;
  const depositThreshold = hasTotal
    ? Math.round(quoteTotal * DEPOSIT_THRESHOLD_FRACTION * 100) / 100
    : null;
  const depositAutoPaid =
    depositThreshold != null
      ? depositsTotal >= depositThreshold
      : depositsTotal > 0;
  return { depositThreshold, depositAutoPaid };
}
