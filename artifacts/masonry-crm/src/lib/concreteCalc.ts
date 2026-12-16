import { overheadPerDay as companyOverhead, markupRate, type CompanyPricing } from "./companyPricing";
// Pure pricing math for the concrete calculator. Extracted from
// concrete-calculator-dialog.tsx so the formulas can be unit-tested and a
// future rate change can't silently break pricing.

export type ConcreteTypeKey = "slab-4" | "slab-5" | "slab-6" | "stamped" | "exposed";

export interface ConcreteType {
  key: ConcreteTypeKey;
  label: string;
  shortLabel: string;
  pricePerSf: number;
  thicknessFt: number;
}

export const CONCRETE_TYPES: ConcreteType[] = [
  { key: "slab-4", label: '4" slab — $15/SF', shortLabel: '4" slab — concrete', pricePerSf: 15, thicknessFt: 4 / 12 },
  { key: "slab-5", label: '5" slab — $16/SF', shortLabel: '5" slab — concrete', pricePerSf: 16, thicknessFt: 5 / 12 },
  { key: "slab-6", label: '6" slab — $16/SF', shortLabel: '6" slab — concrete', pricePerSf: 16, thicknessFt: 6 / 12 },
  { key: "stamped", label: "Stamped concrete — $20/SF", shortLabel: "stamped concrete", pricePerSf: 20, thicknessFt: 4 / 12 },
  { key: "exposed", label: "Exposed aggregate — $20/SF", shortLabel: "exposed aggregate concrete", pricePerSf: 20, thicknessFt: 4 / 12 },
];

export type PsiKey = "3000" | "4000" | "5000" | "6000";

export interface PsiOption {
  key: PsiKey;
  label: string;
  shortLabel: string;
  adjustPerSf: number;
}

export const PSI_OPTIONS: PsiOption[] = [
  { key: "3000", label: "3000 PSI (−$1.00/SF)", shortLabel: "3000 PSI", adjustPerSf: -1 },
  { key: "4000", label: "4000 PSI (standard)", shortLabel: "4000 PSI", adjustPerSf: 0 },
  { key: "5000", label: "5000 PSI (+$0.50/SF)", shortLabel: "5000 PSI", adjustPerSf: 0.5 },
  { key: "6000", label: "6000 PSI (+$1.00/SF)", shortLabel: "6000 PSI", adjustPerSf: 1 },
];

export type AdditiveKey = "fiberglass" | "wireMesh" | "rebar";

export interface Additive {
  key: AdditiveKey;
  label: string;
  shortLabel: string;
  pricePerSf: number;
}

export const ADDITIVES: Additive[] = [
  { key: "fiberglass", label: "Fiberglass additive (+$1.00/SF)", shortLabel: "fiberglass", pricePerSf: 1 },
  { key: "wireMesh", label: "Wire mesh (+$1.00/SF)", shortLabel: "wire mesh", pricePerSf: 1 },
  { key: "rebar", label: "Rebar (+$1.50/SF)", shortLabel: "rebar", pricePerSf: 1.5 },
];

// Overhead/markup convention mirrors the Veneer Calculator so pricing stays
// consistent across tools: 1 day of overhead per $3,000 of concrete work
// (before overhead and markup), $750/day, plus a 20% profit markup applied to
// the work + overhead.
export const OVERHEAD_PER_DAY = 750;
export const OVERHEAD_DAY_STEP = 3000;
export const PROFIT_MARKUP = 0.2;

// The concrete work value (base + PSI/additive adjustments, per SF, before
// overhead and markup) drives the suggested on-site days.
export function concreteWorkValue({
  sf,
  typePerSf,
  psiAdjustPerSf,
  additivesPerSf,
}: {
  sf: number;
  typePerSf: number;
  psiAdjustPerSf: number;
  additivesPerSf: number;
}): number {
  return sf * (typePerSf + psiAdjustPerSf + additivesPerSf);
}

// Suggested on-site days: 1 day for the first $3,000 of work and one more day
// for each additional $3,000. No work means no days.
export function autoDaysForWork(workValue: number): number {
  return workValue <= 0 ? 0 : Math.max(1, Math.ceil(workValue / OVERHEAD_DAY_STEP));
}

export interface ConcreteCalcInput {
  sf: number;
  typePerSf: number;
  thicknessFt: number;
  psiAdjustPerSf: number;
  additivesPerSf: number;
  days: number;
}

export interface ConcreteCalcResult {
  baseCost: number;
  adjustments: number;
  overhead: number;
  subtotal: number;
  markup: number;
  total: number;
  yards: number;
  effectivePerSf: number;
}

export function calculateConcrete({
  sf,
  typePerSf,
  thicknessFt,
  psiAdjustPerSf,
  additivesPerSf,
  days,
}: ConcreteCalcInput, pricing?: CompanyPricing): ConcreteCalcResult {
  const adjustmentPerSf = psiAdjustPerSf + additivesPerSf;
  const effectivePerSf = typePerSf + adjustmentPerSf;
  const baseCost = sf * typePerSf;
  const adjustments = sf * adjustmentPerSf;
  const overhead = companyOverhead(pricing, OVERHEAD_PER_DAY) * days;
  const subtotal = baseCost + adjustments + overhead;
  const markup = subtotal * markupRate(pricing, PROFIT_MARKUP);
  const total = subtotal + markup;
  const yards = (sf * thicknessFt) / 27;
  return { baseCost, adjustments, overhead, subtotal, markup, total, yards, effectivePerSf };
}
