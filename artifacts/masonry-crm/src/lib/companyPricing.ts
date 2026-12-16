// A company's own estimating numbers (Settings → Estimating pricing).
// Any value left blank falls back to the calculator's built-in default.
export type CompanyPricing = {
  overheadPerDay?: number | null;
  markupPercent?: number | null;
  crewRatePerHour?: number | null;
};

export function overheadPerDay(p: CompanyPricing | undefined, fallback: number): number {
  const v = p?.overheadPerDay;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
}

// Returns the markup as a rate (0.25 for 25%).
export function markupRate(p: CompanyPricing | undefined, fallbackRate: number): number {
  const v = p?.markupPercent;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v / 100 : fallbackRate;
}
