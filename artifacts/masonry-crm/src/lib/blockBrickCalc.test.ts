import { describe, it, expect } from "vitest";
import {
  calculateBlockBrick,
  LABOR_PER_SF,
  FOOTING_PER_LF,
  HOUSE_WRAP_PER_100_SF,
  CAP_PER_LF,
  MORTAR_BAG_PRICE,
  OVERHEAD_PER_DAY,
  PROFIT_MARKUP,
} from "./blockBrickCalc";

const base = {
  sqft: 0,
  materialPricePerSqft: 0,
  footingsEnabled: false,
  footingLf: 0,
  houseWrapEnabled: false,
  capsEnabled: false,
  capLf: 0,
  mortarBags: 0,
  days: 0,
};

describe("calculateBlockBrick line items", () => {
  it("materials = sqft × user-entered $/sqft", () => {
    const r = calculateBlockBrick({ ...base, sqft: 400, materialPricePerSqft: 4.5 });
    expect(r.materials).toBeCloseTo(1800, 6);
  });

  it("labor = sqft × $22", () => {
    const r = calculateBlockBrick({ ...base, sqft: 400 });
    expect(r.labor).toBe(400 * LABOR_PER_SF); // 8800
    expect(LABOR_PER_SF).toBe(22);
  });

  it("footings = LF × $50 only when the toggle is on", () => {
    const off = calculateBlockBrick({ ...base, footingsEnabled: false, footingLf: 20 });
    expect(off.footings).toBe(0);
    const on = calculateBlockBrick({ ...base, footingsEnabled: true, footingLf: 20 });
    expect(on.footings).toBe(20 * FOOTING_PER_LF); // 1000
    expect(FOOTING_PER_LF).toBe(50);
  });

  it("house wrap = sqft/100 × $350 (prorated) only when the toggle is on", () => {
    const off = calculateBlockBrick({ ...base, sqft: 250, houseWrapEnabled: false });
    expect(off.houseWrap).toBe(0);
    const on = calculateBlockBrick({ ...base, sqft: 250, houseWrapEnabled: true });
    expect(on.houseWrap).toBeCloseTo((250 / 100) * HOUSE_WRAP_PER_100_SF, 6); // 875
    expect(HOUSE_WRAP_PER_100_SF).toBe(350);
  });

  it("limestone caps = LF × $125 (prorated from $750 per 6 LF) only when the toggle is on", () => {
    const off = calculateBlockBrick({ ...base, capsEnabled: false, capLf: 12 });
    expect(off.caps).toBe(0);
    const on = calculateBlockBrick({ ...base, capsEnabled: true, capLf: 12 });
    expect(on.caps).toBe(12 * CAP_PER_LF); // 1500
    expect(CAP_PER_LF).toBe(125);
    // 6 LF prorates to exactly the $750 anchor price.
    expect(6 * CAP_PER_LF).toBe(750);
  });

  it("mortar = bags × $90", () => {
    const r = calculateBlockBrick({ ...base, mortarBags: 14 });
    expect(r.mortar).toBe(14 * MORTAR_BAG_PRICE); // 1260
    expect(MORTAR_BAG_PRICE).toBe(90);
  });

  it("overhead = days × $750", () => {
    const r = calculateBlockBrick({ ...base, days: 3 });
    expect(r.overhead).toBe(3 * OVERHEAD_PER_DAY); // 2250
    expect(OVERHEAD_PER_DAY).toBe(750);
  });
});

describe("subtotal, 25% profit, and total", () => {
  it("sums every line and applies 25% profit on top", () => {
    const r = calculateBlockBrick({
      sqft: 400,
      materialPricePerSqft: 4.5,
      footingsEnabled: true,
      footingLf: 20,
      houseWrapEnabled: true,
      capsEnabled: true,
      capLf: 12,
      mortarBags: 14,
      days: 3,
    });
    // 1800 + 8800 + 1000 + 1400 (400/100×350) + 1500 + 1260 + 2250
    const expectedSubtotal = 1800 + 8800 + 1000 + 1400 + 1500 + 1260 + 2250; // 18010
    expect(r.subtotal).toBeCloseTo(expectedSubtotal, 6);
    expect(r.markup).toBeCloseTo(expectedSubtotal * PROFIT_MARKUP, 6); // 4502.50
    expect(PROFIT_MARKUP).toBe(0.25);
    expect(r.total).toBeCloseTo(expectedSubtotal * 1.25, 6); // 22512.50
  });
});

describe("edge cases", () => {
  it("all-zero inputs produce an all-zero result", () => {
    const r = calculateBlockBrick(base);
    for (const v of Object.values(r)) expect(v).toBe(0);
  });

  it("clamps negative and non-finite inputs to zero (never a negative price)", () => {
    const r = calculateBlockBrick({
      sqft: -100,
      materialPricePerSqft: NaN,
      footingsEnabled: true,
      footingLf: -5,
      houseWrapEnabled: true,
      capsEnabled: true,
      capLf: Infinity,
      mortarBags: -3,
      days: Number.NaN,
    });
    for (const v of Object.values(r)) expect(v).toBe(0);
  });

  it("disabled add-on LF values contribute nothing even when filled in", () => {
    const r = calculateBlockBrick({ ...base, sqft: 100, footingLf: 50, capLf: 50 });
    expect(r.footings).toBe(0);
    expect(r.caps).toBe(0);
    expect(r.houseWrap).toBe(0);
    expect(r.subtotal).toBe(100 * LABOR_PER_SF);
  });
});

describe("company pricing", () => {
  it("uses the company's overhead and markup when set", () => {
    const base = {
      sqft: 100, materialPricePerSqft: 0, footingsEnabled: false, footingLf: 0,
      houseWrapEnabled: false, capsEnabled: false, capLf: 0, mortarBags: 0, days: 2,
    };
    const def = calculateBlockBrick(base);
    const custom = calculateBlockBrick(base, { overheadPerDay: 500, markupPercent: 10 });
    expect(def.overhead).toBe(1500);
    expect(custom.overhead).toBe(1000);
    expect(custom.markup).toBeCloseTo(custom.subtotal * 0.1);
    expect(calculateBlockBrick(base, { overheadPerDay: null }).overhead).toBe(1500);
  });
});
