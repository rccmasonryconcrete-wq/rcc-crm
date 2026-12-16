import { overheadPerDay as companyOverhead, markupRate, type CompanyPricing } from "./companyPricing";
// Pure pricing math for the brick veneer calculator. Extracted from
// veneer-calculator-dialog.tsx so the formulas can be unit-tested and a
// future rate change can't silently break pricing.
//
// Pricing model (Aug 2026): three factors.
//   1. Labor & material — a flat $18/SF that covers standard brick veneer
//      material, mortar, and labor. Material is quoted at a fixed price; a
//      premium veneer selection may incur additional cost (see
//      VENEER_FIXED_PRICE_NOTE, which is appended to the quote notes when
//      this calculator adds a line item).
//   2. Overhead — 1 day per 100 SF (rounded up, minimum 1 day when there is
//      any work), at $750/day.
//   3. Profit — 25% added on top of (work + overhead).
// Wall prep and corner pieces remain separate add-ons, included in the work
// subtotal before overhead and profit.

export type WallPrepKey = "scratch" | "lathe" | "cement-board";

export interface WallPrep {
  key: WallPrepKey;
  label: string;
  shortLabel: string;
  pricePerSf: number;
}

export const WALL_PREPS: WallPrep[] = [
  { key: "scratch", label: "Scratch coat — $1.50/SF", shortLabel: "scratch coat", pricePerSf: 1.5 },
  { key: "lathe", label: "Metal lathe — $2.50/SF", shortLabel: "metal lathe", pricePerSf: 2.5 },
  { key: "cement-board", label: "Cement board — $4.50/SF", shortLabel: "cement board", pricePerSf: 4.5 },
];

// Fixed rates applied automatically (not shown as input fields).
export const LABOR_MATERIAL_PER_SF = 18;
export const DEFAULT_CORNER_PER_LF = 15;

// Overhead: 1 day per 100 SF at $750/day. Profit: 25% on work + overhead.
export const OVERHEAD_PER_DAY = 750;
export const SF_PER_OVERHEAD_DAY = 100;
export const PROFIT_MARKUP = 0.25;

// Client-facing disclaimer automatically appended to the quote notes when a
// veneer calculator line item is added. Standard veneer material is baked
// into the fixed $18/SF rate, so premium selections can cost more.
export const VENEER_FIXED_PRICE_NOTE =
  "Brick veneer material costs are given at a fixed price amount. If a premium veneer is chosen, additional cost may be incurred.";

export interface VeneerCalcInput {
  sf: number;
  wallPrepPerSf: number;
  cornerLf: number;
  cornerPrice: number;
}

export interface VeneerCalcResult {
  laborMaterial: number;
  wallPrepCost: number;
  corners: number;
  subtotal: number;
  days: number;
  overhead: number;
  markup: number;
  total: number;
}

export function calculateVeneer({
  sf,
  wallPrepPerSf,
  cornerLf,
  cornerPrice,
}: VeneerCalcInput, pricing?: CompanyPricing): VeneerCalcResult {
  const laborMaterial = sf * LABOR_MATERIAL_PER_SF;
  const wallPrepCost = sf * wallPrepPerSf;
  const corners = cornerLf * cornerPrice;
  const subtotal = laborMaterial + wallPrepCost + corners;
  // 1 overhead day per 100 SF, rounded up — with a 1-day minimum whenever
  // there is any billable work (e.g. a corners-only line still costs a day).
  const days = subtotal <= 0 ? 0 : Math.max(1, Math.ceil(sf / SF_PER_OVERHEAD_DAY));
  const overhead = companyOverhead(pricing, OVERHEAD_PER_DAY) * days;
  const markup = (subtotal + overhead) * markupRate(pricing, PROFIT_MARKUP);
  const total = subtotal + overhead + markup;
  return { laborMaterial, wallPrepCost, corners, subtotal, days, overhead, markup, total };
}
