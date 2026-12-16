import { overheadPerDay as companyOverhead, markupRate, type CompanyPricing } from "./companyPricing";
// Pure pricing math for the Block/Brick wall calculator. The AI endpoint
// supplies the two estimated quantities (60 lb mortar bags and job days);
// everything else here is deterministic so the formulas can be unit-tested
// and a rate change can't silently break pricing.

export type BlockMaterialType = "brick" | "stone" | "block";

export const BLOCK_MATERIAL_TYPES: { key: BlockMaterialType; label: string }[] = [
  { key: "brick", label: "Brick" },
  { key: "stone", label: "Stone" },
  { key: "block", label: "Block" },
];

// Fixed rates applied automatically (not shown as input fields).
export const LABOR_PER_SF = 22;
export const FOOTING_PER_LF = 50;
// House wrap: $350 per 100 SF, prorated on the same wall square footage.
export const HOUSE_WRAP_PER_100_SF = 350;
// Limestone caps: $750 per 6 LF, prorated → $125/LF.
export const CAP_PER_LF = 125;
export const MORTAR_BAG_PRICE = 90; // per 60 lb bag
export const OVERHEAD_PER_DAY = 750;
export const PROFIT_MARKUP = 0.25;

export interface BlockBrickCalcInput {
  sqft: number;
  materialPricePerSqft: number;
  footingsEnabled: boolean;
  footingLf: number;
  houseWrapEnabled: boolean;
  capsEnabled: boolean;
  capLf: number;
  /** AI-estimated 60 lb mortar bag count. */
  mortarBags: number;
  /** AI-estimated job duration in days. */
  days: number;
}

export interface BlockBrickCalcResult {
  materials: number;
  labor: number;
  footings: number;
  houseWrap: number;
  caps: number;
  mortar: number;
  overhead: number;
  subtotal: number;
  markup: number;
  total: number;
}

const clamp0 = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

export function calculateBlockBrick(input: BlockBrickCalcInput, pricing?: CompanyPricing): BlockBrickCalcResult {
  const sqft = clamp0(input.sqft);
  const price = clamp0(input.materialPricePerSqft);
  const footingLf = clamp0(input.footingLf);
  const capLf = clamp0(input.capLf);
  const bags = clamp0(input.mortarBags);
  const days = clamp0(input.days);

  const materials = sqft * price;
  const labor = sqft * LABOR_PER_SF;
  const footings = input.footingsEnabled ? footingLf * FOOTING_PER_LF : 0;
  const houseWrap = input.houseWrapEnabled ? (sqft / 100) * HOUSE_WRAP_PER_100_SF : 0;
  const caps = input.capsEnabled ? capLf * CAP_PER_LF : 0;
  const mortar = bags * MORTAR_BAG_PRICE;
  const overhead = days * companyOverhead(pricing, OVERHEAD_PER_DAY);
  const subtotal = materials + labor + footings + houseWrap + caps + mortar + overhead;
  const markup = subtotal * markupRate(pricing, PROFIT_MARKUP);
  const total = subtotal + markup;
  return { materials, labor, footings, houseWrap, caps, mortar, overhead, subtotal, markup, total };
}
