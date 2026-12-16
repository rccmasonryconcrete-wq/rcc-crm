import { overheadPerDay as companyOverhead, markupRate, type CompanyPricing } from "./companyPricing";
// Pure pricing math for the tuck point calculator. Extracted from
// tuck-point-calculator-dialog.tsx so the formulas can be unit-tested and a
// future rate change can't silently break pricing.

// Tuck point pricing rules.
export const LABOR_PER_SF = 15;
export const MATERIAL_PER_SF = 1;
export const INDOOR_ADD_PER_SF = 4;
export const BOOM_LIFT_PER_DAY = 1500;
export const BRICK_EACH = 100;

// Lintel pricing: $2,200 flat per lintel up to 4 feet, plus $500 per
// additional foot (partial feet round up). Lintels also add fixed overhead
// days — 2 days per group of up to 3 lintels — instead of feeding the
// $-based overhead day formula.
export const LINTEL_BASE = 2200;
export const LINTEL_BASE_FT = 4;
export const LINTEL_EXTRA_PER_FT = 500;
export const LINTEL_DAYS_PER_GROUP = 2;
export const LINTEL_GROUP_SIZE = 3;

// Overhead/markup convention mirrors the Concrete & Veneer calculators so
// pricing stays consistent across tools: 1 day of overhead per $3,000 of work
// (before overhead and markup), $750/day. Tuck point uses a 25% profit margin
// (higher than the 20% the other calculators use, per the business) applied to
// the work subtotal plus overhead.
export const OVERHEAD_PER_DAY = 750;
export const OVERHEAD_DAY_STEP = 3000;
export const PROFIT_MARKUP = 0.25;

export type TuckPointLocation = "indoor" | "outdoor";

export interface TuckPointInput {
  sf: number;
  location: TuckPointLocation;
  boomLift: boolean;
  boomDays: number;
  brick: number;
  /** Lintel sizes in feet. Non-positive sizes are ignored. */
  lintelSizesFt: number[];
}

export interface TuckPointResult {
  labor: number;
  material: number;
  indoorAddOn: number;
  boomLiftCost: number;
  brickCost: number;
  lintelUnits: number;
  lintelCost: number;
  subtotal: number;
  days: number;
  overhead: number;
  markup: number;
  total: number;
}

/** Cost of a single lintel: $2,200 up to 4 ft, +$500 per additional foot (partial feet round up). */
export function lintelPrice(sizeFt: number): number {
  const extraFt = Math.max(0, Math.ceil(sizeFt - LINTEL_BASE_FT));
  return LINTEL_BASE + extraFt * LINTEL_EXTRA_PER_FT;
}

/** Fixed overhead days for lintels: 2 days per group of up to 3 lintels. */
export function lintelOverheadDays(lintelUnits: number): number {
  return Math.ceil(lintelUnits / LINTEL_GROUP_SIZE) * LINTEL_DAYS_PER_GROUP;
}

export function computeTuckPointPricing(input: TuckPointInput, pricing?: CompanyPricing): TuckPointResult {
  const sf = Math.max(0, input.sf || 0);
  const brick = Math.max(0, Math.floor(input.brick || 0));
  const boomDays = input.boomLift ? Math.max(0, Math.floor(input.boomDays || 0)) : 0;

  const labor = sf * LABOR_PER_SF;
  const material = sf * MATERIAL_PER_SF;
  const indoorAddOn = input.location === "indoor" ? sf * INDOOR_ADD_PER_SF : 0;
  const boomLiftCost = input.boomLift ? BOOM_LIFT_PER_DAY * boomDays : 0;
  const brickCost = brick * BRICK_EACH;

  const sizedLintels = input.lintelSizesFt
    .map((size) => Math.max(0, size || 0))
    .filter((size) => size > 0);
  const lintelUnits = sizedLintels.length;
  const lintelCost = sizedLintels.reduce((sum, size) => sum + lintelPrice(size), 0);

  const subtotal = labor + material + indoorAddOn + boomLiftCost + brickCost + lintelCost;
  // Auto-derive on-site days: 1 day per $3,000 of non-lintel work (min 1 day
  // when there is any work), plus a fixed 2 days per group of up to 3
  // lintels. Lintel cost is deliberately excluded from the $-based formula.
  const nonLintelSubtotal = subtotal - lintelCost;
  const baseDays =
    nonLintelSubtotal <= 0 ? 0 : Math.max(1, Math.ceil(nonLintelSubtotal / OVERHEAD_DAY_STEP));
  const days = baseDays + lintelOverheadDays(lintelUnits);
  const overhead = companyOverhead(pricing, OVERHEAD_PER_DAY) * days;
  const markup = (subtotal + overhead) * markupRate(pricing, PROFIT_MARKUP);
  const total = subtotal + overhead + markup;

  return {
    labor,
    material,
    indoorAddOn,
    boomLiftCost,
    brickCost,
    lintelUnits,
    lintelCost,
    subtotal,
    days,
    overhead,
    markup,
    total,
  };
}
