// THE single source of truth for contractor (1099 sub) payout math, shared by
// both the API server and the masonry-crm frontend.
//
// Business rule: the suggested contractor payout = job value − RCC's cut, where
// RCC keeps 25% (profit) PLUS 14% (overhead — $700 per $5,000 of price, applied
// proportionally). So `payout = base * 0.61`, clamped at 0 so small jobs never
// go negative. This is only a *suggested* default — an explicit admin-set
// `leads.payout` always takes precedence (see `resolveWorkerPayout`).
//
// Change the rate (or rounding) here and every surface updates: the API server,
// the documents route, and all four frontend screens (view-quote, job-folder,
// invoice-folder, payroll-tab).
export const WORKER_PAYOUT_RATE = 0.61;

// Compute the suggested payout from a numeric price. Returns a cents-rounded,
// non-negative number. Non-finite input yields 0. Callers keep their own
// "no price set" null guards.
export function suggestedWorkerPayout(price: number): number {
  if (!Number.isFinite(price)) return 0;
  return Math.max(0, Math.round(price * WORKER_PAYOUT_RATE * 100) / 100);
}

// Compute the suggested payout from a raw estimated-value string (which may
// carry currency formatting). Returns null for missing / non-numeric /
// non-positive input so callers can hide the payout instead of showing $0.
export function workerPayoutFromEstimatedValue(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[^0-9.]/g, "");
  if (!cleaned) return null;
  const v = parseFloat(cleaned);
  if (!Number.isFinite(v) || v <= 0) return null;
  return suggestedWorkerPayout(v);
}

// Prefer the explicit payout an admin saved on the lead; fall back to the
// computed suggestion (estimated value minus RCC's 25% profit + 14% overhead)
// so leads that pre-date the explicit payout column still surface a useful
// number.
export function resolveWorkerPayout(
  stored: string | null | undefined,
  estimatedValue: string | null | undefined,
): number | null {
  if (stored != null) {
    const v = typeof stored === "number" ? stored : parseFloat(stored);
    if (Number.isFinite(v) && v >= 0) return Math.round(v * 100) / 100;
  }
  return workerPayoutFromEstimatedValue(estimatedValue);
}
