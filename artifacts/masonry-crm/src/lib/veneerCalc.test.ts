import { describe, it, expect } from "vitest";
import {
  calculateVeneer,
  WALL_PREPS,
  LABOR_MATERIAL_PER_SF,
  OVERHEAD_PER_DAY,
  SF_PER_OVERHEAD_DAY,
  PROFIT_MARKUP,
  VENEER_FIXED_PRICE_NOTE,
} from "./veneerCalc";

const prep = (key: string) => WALL_PREPS.find((w) => w.key === key)!.pricePerSf;

describe("calculateVeneer line items", () => {
  it("labor & material = SF × $18 flat rate", () => {
    const { laborMaterial } = calculateVeneer({
      sf: 400,
      wallPrepPerSf: prep("scratch"),
      cornerLf: 0,
      cornerPrice: 0,
    });
    expect(laborMaterial).toBe(400 * LABOR_MATERIAL_PER_SF); // 7200
    expect(LABOR_MATERIAL_PER_SF).toBe(18);
  });

  it("wall prep cost = SF × selected rate (1.50 / 2.50 / 4.50)", () => {
    expect(prep("scratch")).toBe(1.5);
    expect(prep("lathe")).toBe(2.5);
    expect(prep("cement-board")).toBe(4.5);

    for (const w of WALL_PREPS) {
      const { wallPrepCost } = calculateVeneer({
        sf: 200,
        wallPrepPerSf: w.pricePerSf,
        cornerLf: 0,
        cornerPrice: 0,
      });
      expect(wallPrepCost).toBe(200 * w.pricePerSf);
    }
  });

  it("corners = LF × corner price", () => {
    const { corners } = calculateVeneer({
      sf: 0,
      wallPrepPerSf: prep("scratch"),
      cornerLf: 24,
      cornerPrice: 15,
    });
    expect(corners).toBe(24 * 15); // 360
  });

  it("subtotal = labor & material + wall prep + corners (add-ons kept before overhead/profit)", () => {
    const r = calculateVeneer({
      sf: 100,
      wallPrepPerSf: prep("cement-board"),
      cornerLf: 10,
      cornerPrice: 15,
    });
    expect(r.subtotal).toBe(100 * 18 + 100 * 4.5 + 10 * 15); // 2400
  });
});

describe("overhead: 1 day per 100 SF at $750/day", () => {
  it("charges exactly 1 day at 100 SF", () => {
    const r = calculateVeneer({ sf: 100, wallPrepPerSf: 0, cornerLf: 0, cornerPrice: 0 });
    expect(r.days).toBe(1);
    expect(r.overhead).toBe(OVERHEAD_PER_DAY); // 750
    expect(SF_PER_OVERHEAD_DAY).toBe(100);
    expect(OVERHEAD_PER_DAY).toBe(750);
  });

  it("rounds partial hundreds up to the next day", () => {
    const r = calculateVeneer({ sf: 101, wallPrepPerSf: 0, cornerLf: 0, cornerPrice: 0 });
    expect(r.days).toBe(2);
    expect(r.overhead).toBe(OVERHEAD_PER_DAY * 2); // 1500
  });

  it("scales with square footage (450 SF → 5 days)", () => {
    const r = calculateVeneer({ sf: 450, wallPrepPerSf: 0, cornerLf: 0, cornerPrice: 0 });
    expect(r.days).toBe(5);
    expect(r.overhead).toBe(OVERHEAD_PER_DAY * 5); // 3750
  });

  it("charges a 1-day minimum for a corners-only line (work exists, SF is 0)", () => {
    const r = calculateVeneer({ sf: 0, wallPrepPerSf: 0, cornerLf: 10, cornerPrice: 15 });
    expect(r.subtotal).toBe(150);
    expect(r.days).toBe(1);
    expect(r.overhead).toBe(OVERHEAD_PER_DAY);
  });
});

describe("25% profit applies to work + overhead", () => {
  it("markup = (subtotal + overhead) × 0.25 and total sums all three", () => {
    const r = calculateVeneer({
      sf: 400,
      wallPrepPerSf: prep("scratch"),
      cornerLf: 24,
      cornerPrice: 15,
    });

    // subtotal = 7200 (labor & material) + 600 (prep) + 360 (corners)
    const expectedSubtotal = 7200 + 600 + 360; // 8160
    expect(r.subtotal).toBeCloseTo(expectedSubtotal, 6);

    // 400 SF → 4 overhead days → $3,000
    expect(r.days).toBe(4);
    expect(r.overhead).toBe(3000);

    const expectedMarkup = (expectedSubtotal + 3000) * PROFIT_MARKUP; // 2790
    expect(r.markup).toBeCloseTo(expectedMarkup, 6);
    expect(PROFIT_MARKUP).toBe(0.25);

    expect(r.total).toBeCloseTo(expectedSubtotal + 3000 + expectedMarkup, 6); // 13950
  });
});

describe("edge cases", () => {
  it("zero SF with no corners produces an all-zero total (no overhead, no markup)", () => {
    const r = calculateVeneer({
      sf: 0,
      wallPrepPerSf: prep("scratch"),
      cornerLf: 0,
      cornerPrice: 0,
    });
    expect(r.laborMaterial).toBe(0);
    expect(r.wallPrepCost).toBe(0);
    expect(r.corners).toBe(0);
    expect(r.subtotal).toBe(0);
    expect(r.days).toBe(0);
    expect(r.overhead).toBe(0);
    expect(r.markup).toBe(0);
    expect(r.total).toBe(0);
  });

  it("zero corners contribute nothing", () => {
    const r = calculateVeneer({
      sf: 100,
      wallPrepPerSf: prep("lathe"),
      cornerLf: 0,
      cornerPrice: 15,
    });
    expect(r.corners).toBe(0);
  });
});

describe("fixed-price material note", () => {
  it("wording matches the client-facing disclaimer added to quotes", () => {
    expect(VENEER_FIXED_PRICE_NOTE).toBe(
      "Brick veneer material costs are given at a fixed price amount. If a premium veneer is chosen, additional cost may be incurred.",
    );
  });
});
