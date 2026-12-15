import { describe, expect, it } from "vitest";
import {
  computeTuckPointPricing,
  lintelOverheadDays,
  lintelPrice,
  LINTEL_DAYS_PER_GROUP,
  OVERHEAD_PER_DAY,
  PROFIT_MARKUP,
  type TuckPointInput,
} from "./tuckPointCalc";

const baseInput = (overrides: Partial<TuckPointInput> = {}): TuckPointInput => ({
  sf: 0,
  location: "outdoor",
  boomLift: false,
  boomDays: 0,
  brick: 0,
  lintelSizesFt: [],
  ...overrides,
});

describe("lintelPrice", () => {
  it("charges $2,200 flat for lintels up to 4 ft", () => {
    expect(lintelPrice(1)).toBe(2200);
    expect(lintelPrice(3.5)).toBe(2200);
    expect(lintelPrice(4)).toBe(2200);
  });

  it("adds $500 per additional foot over 4 ft", () => {
    expect(lintelPrice(5)).toBe(2700);
    expect(lintelPrice(6)).toBe(3200);
    expect(lintelPrice(10)).toBe(2200 + 6 * 500);
  });

  it("rounds partial extra feet up to the next foot", () => {
    expect(lintelPrice(4.5)).toBe(2700);
    expect(lintelPrice(4.01)).toBe(2700);
    expect(lintelPrice(5.1)).toBe(3200);
  });
});

describe("lintelOverheadDays", () => {
  it("adds 2 fixed days per group of up to 3 lintels", () => {
    expect(lintelOverheadDays(0)).toBe(0);
    expect(lintelOverheadDays(1)).toBe(2);
    expect(lintelOverheadDays(2)).toBe(2);
    expect(lintelOverheadDays(3)).toBe(2);
    expect(lintelOverheadDays(4)).toBe(4);
    expect(lintelOverheadDays(6)).toBe(4);
    expect(lintelOverheadDays(7)).toBe(6);
  });
});

describe("computeTuckPointPricing", () => {
  it("prices a lintel-only job: cost, fixed days, overhead, and 25% markup", () => {
    const r = computeTuckPointPricing(baseInput({ lintelSizesFt: [4] }));
    expect(r.lintelUnits).toBe(1);
    expect(r.lintelCost).toBe(2200);
    expect(r.subtotal).toBe(2200);
    // No non-lintel work → 0 base days, just the fixed 2 lintel days.
    expect(r.days).toBe(2);
    expect(r.overhead).toBe(2 * OVERHEAD_PER_DAY); // $1,500
    expect(r.markup).toBeCloseTo((2200 + 1500) * PROFIT_MARKUP, 10);
    expect(r.total).toBeCloseTo((2200 + 1500) * 1.25, 10);
  });

  it("sums mixed lintel sizes including fractional feet", () => {
    const r = computeTuckPointPricing(baseInput({ lintelSizesFt: [3, 6, 4.5] }));
    expect(r.lintelUnits).toBe(3);
    expect(r.lintelCost).toBe(2200 + 3200 + 2700);
    expect(r.days).toBe(LINTEL_DAYS_PER_GROUP); // one group of 3
  });

  it("ignores zero/negative/blank lintel sizes", () => {
    const r = computeTuckPointPricing(baseInput({ lintelSizesFt: [0, -2, NaN, 4] }));
    expect(r.lintelUnits).toBe(1);
    expect(r.lintelCost).toBe(2200);
  });

  it("excludes lintel cost from the $3,000/day overhead formula", () => {
    // 100 SF outdoor = $1,600 of non-lintel work → 1 base day.
    // A 6 ft lintel adds $3,200; if it fed the $-based formula the base days
    // would jump to ceil(4800/3000) = 2. It must stay at 1 (+2 lintel days).
    const withLintel = computeTuckPointPricing(baseInput({ sf: 100, lintelSizesFt: [6] }));
    const withoutLintel = computeTuckPointPricing(baseInput({ sf: 100 }));
    expect(withoutLintel.days).toBe(1);
    expect(withLintel.days).toBe(1 + 2);
    expect(withLintel.lintelCost).toBe(3200);
    expect(withLintel.subtotal).toBe(1600 + 3200);
  });

  it("stacks lintel group days on top of $-derived base days", () => {
    // 500 SF outdoor = $8,000 → ceil(8000/3000) = 3 base days; 4 lintels → 4 days.
    const r = computeTuckPointPricing(
      baseInput({ sf: 500, lintelSizesFt: [4, 4, 4, 4] }),
    );
    expect(r.days).toBe(3 + 4);
    expect(r.lintelCost).toBe(4 * 2200);
  });

  it("applies $750/day overhead and 25% markup on subtotal + overhead", () => {
    // 200 SF outdoor: subtotal 3200, days ceil(3200/3000)=2, overhead 1500.
    const r = computeTuckPointPricing(baseInput({ sf: 200 }));
    expect(r.subtotal).toBe(3200);
    expect(r.days).toBe(2);
    expect(r.overhead).toBe(1500);
    expect(r.markup).toBeCloseTo(4700 * 0.25, 10);
    expect(r.total).toBeCloseTo(4700 * 1.25, 10);
  });

  it("computes indoor add-on, boom lift, and brick line items", () => {
    const r = computeTuckPointPricing(
      baseInput({ sf: 100, location: "indoor", boomLift: true, boomDays: 2, brick: 5 }),
    );
    expect(r.labor).toBe(1500);
    expect(r.material).toBe(100);
    expect(r.indoorAddOn).toBe(400);
    expect(r.boomLiftCost).toBe(3000);
    expect(r.brickCost).toBe(500);
    expect(r.subtotal).toBe(5500);
  });

  it("returns zeros for an empty job", () => {
    const r = computeTuckPointPricing(baseInput());
    expect(r.subtotal).toBe(0);
    expect(r.days).toBe(0);
    expect(r.total).toBe(0);
  });
});
