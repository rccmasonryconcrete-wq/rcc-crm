import { describe, it, expect } from "vitest";
import {
  calculateConcrete,
  concreteWorkValue,
  autoDaysForWork,
  CONCRETE_TYPES,
  PSI_OPTIONS,
  ADDITIVES,
  OVERHEAD_PER_DAY,
  OVERHEAD_DAY_STEP,
  PROFIT_MARKUP,
} from "./concreteCalc";

const type = (key: string) => CONCRETE_TYPES.find((t) => t.key === key)!;
const psi = (key: string) => PSI_OPTIONS.find((p) => p.key === key)!.adjustPerSf;
const additive = (key: string) => ADDITIVES.find((a) => a.key === key)!.pricePerSf;

// A simple slab job with no PSI/additive adjustments and a fixed day count, so
// each line item can be checked in isolation.
const baseInput = {
  sf: 0,
  typePerSf: 0,
  thicknessFt: 0,
  psiAdjustPerSf: 0,
  additivesPerSf: 0,
  days: 0,
};

describe("calculateConcrete line items", () => {
  it("base cost = SF × concrete type rate ($15/$16/$16/$20)", () => {
    expect(type("slab-4").pricePerSf).toBe(15);
    expect(type("slab-5").pricePerSf).toBe(16);
    expect(type("slab-6").pricePerSf).toBe(16);
    expect(type("stamped").pricePerSf).toBe(20);
    expect(type("exposed").pricePerSf).toBe(20);

    for (const t of CONCRETE_TYPES) {
      const { baseCost } = calculateConcrete({ ...baseInput, sf: 800, typePerSf: t.pricePerSf });
      expect(baseCost).toBe(800 * t.pricePerSf);
    }
  });

  it("PSI adjustment = SF × per-SF delta (−1 / 0 / +0.5 / +1)", () => {
    expect(psi("3000")).toBe(-1);
    expect(psi("4000")).toBe(0);
    expect(psi("5000")).toBe(0.5);
    expect(psi("6000")).toBe(1);

    const { adjustments } = calculateConcrete({
      ...baseInput,
      sf: 800,
      psiAdjustPerSf: psi("5000"),
    });
    expect(adjustments).toBe(800 * 0.5); // 400
  });

  it("additives add their per-SF rates ($1 fiberglass / $1 wire mesh / $1.50 rebar)", () => {
    expect(additive("fiberglass")).toBe(1);
    expect(additive("wireMesh")).toBe(1);
    expect(additive("rebar")).toBe(1.5);

    const additivesPerSf = additive("fiberglass") + additive("rebar"); // 2.5
    const { adjustments } = calculateConcrete({
      ...baseInput,
      sf: 800,
      additivesPerSf,
    });
    expect(adjustments).toBe(800 * 2.5); // 2000
  });

  it("PSI and additives combine into a single adjustment line", () => {
    const additivesPerSf = additive("wireMesh"); // 1
    const { adjustments, effectivePerSf } = calculateConcrete({
      ...baseInput,
      sf: 800,
      typePerSf: type("slab-4").pricePerSf,
      psiAdjustPerSf: psi("3000"), // -1
      additivesPerSf,
    });
    expect(adjustments).toBe(800 * (-1 + 1)); // 0
    expect(effectivePerSf).toBe(15 + (-1 + 1)); // 15
  });

  it("effective per-SF rate = type + PSI + additives", () => {
    const additivesPerSf = additive("fiberglass") + additive("wireMesh") + additive("rebar"); // 3.5
    const { effectivePerSf } = calculateConcrete({
      ...baseInput,
      sf: 100,
      typePerSf: type("stamped").pricePerSf, // 20
      psiAdjustPerSf: psi("6000"), // +1
      additivesPerSf,
    });
    expect(effectivePerSf).toBe(20 + 1 + 3.5); // 24.5
  });

  it("yards = SF × thickness (ft) ÷ 27", () => {
    for (const t of CONCRETE_TYPES) {
      const { yards } = calculateConcrete({ ...baseInput, sf: 800, thicknessFt: t.thicknessFt });
      expect(yards).toBeCloseTo((800 * t.thicknessFt) / 27, 6);
    }
    // 4" slab over 800 SF: 800 × (4/12) / 27 ≈ 9.876 yd³
    const { yards } = calculateConcrete({ ...baseInput, sf: 800, thicknessFt: 4 / 12 });
    expect(yards).toBeCloseTo(9.8765, 3);
  });
});

describe("auto day-stepping ($750/day, 1 day per $3,000 of work)", () => {
  it("computes the work value as SF × (type + PSI + additives)", () => {
    const workValue = concreteWorkValue({
      sf: 800,
      typePerSf: 12,
      psiAdjustPerSf: 0.5,
      additivesPerSf: 1,
    });
    expect(workValue).toBe(800 * (12 + 0.5 + 1)); // 10800
  });

  it("uses 1 day when work is at or below one step", () => {
    expect(autoDaysForWork(OVERHEAD_DAY_STEP)).toBe(1); // exactly 3000 → 1 day
    expect(autoDaysForWork(1)).toBe(1);
  });

  it("rounds up to the next day just past a step boundary", () => {
    expect(autoDaysForWork(OVERHEAD_DAY_STEP + 1)).toBe(2); // 3001 → 2 days
  });

  it("scales days with larger work values", () => {
    expect(autoDaysForWork(6000)).toBe(2); // exactly 2 steps
    expect(autoDaysForWork(6001)).toBe(3);
    expect(autoDaysForWork(9000)).toBe(3);
  });

  it("returns 0 days when there is no work", () => {
    expect(autoDaysForWork(0)).toBe(0);
    expect(autoDaysForWork(-100)).toBe(0);
  });
});

describe("overhead and 20% markup", () => {
  it("overhead = $750 × days", () => {
    expect(PROFIT_MARKUP).toBe(0.2);
    expect(OVERHEAD_PER_DAY).toBe(750);

    const { overhead } = calculateConcrete({ ...baseInput, sf: 800, typePerSf: 12, days: 3 });
    expect(overhead).toBe(750 * 3); // 2250
  });

  it("markup = (work + overhead) × 20% and total sums work + overhead + markup", () => {
    // 800 SF 4" slab, 5000 PSI (+0.5), fiberglass (+1), 4 days on-site.
    const additivesPerSf = additive("fiberglass"); // 1
    const r = calculateConcrete({
      sf: 800,
      typePerSf: type("slab-4").pricePerSf, // 15
      thicknessFt: type("slab-4").thicknessFt,
      psiAdjustPerSf: psi("5000"), // +0.5
      additivesPerSf,
      days: 4,
    });

    const baseCost = 800 * 15; // 12000
    const adjustments = 800 * (0.5 + 1); // 1200
    const overhead = 750 * 4; // 3000
    const subtotal = baseCost + adjustments + overhead; // 16200 (work + overhead)
    const markup = subtotal * 0.2; // 3240

    expect(r.baseCost).toBe(baseCost);
    expect(r.adjustments).toBe(adjustments);
    expect(r.overhead).toBe(overhead);
    expect(r.subtotal).toBe(subtotal);
    expect(r.markup).toBeCloseTo(markup, 6);
    expect(r.total).toBeCloseTo(subtotal + markup, 6); // 16560
  });
});

describe("edge cases", () => {
  it("zero SF with zero days produces an all-zero total (no overhead, no markup)", () => {
    const r = calculateConcrete({
      sf: 0,
      typePerSf: type("slab-4").pricePerSf,
      thicknessFt: type("slab-4").thicknessFt,
      psiAdjustPerSf: psi("5000"),
      additivesPerSf: additive("rebar"),
      days: 0,
    });
    expect(r.baseCost).toBe(0);
    expect(r.adjustments).toBe(0);
    expect(r.overhead).toBe(0);
    expect(r.subtotal).toBe(0);
    expect(r.markup).toBe(0);
    expect(r.total).toBe(0);
    expect(r.yards).toBe(0);
  });

  it("a negative PSI adjustment can offset the base rate but is still markable", () => {
    // 100 SF 4" slab at 3000 PSI (−1): effective $14/SF, 1 day overhead.
    const r = calculateConcrete({
      sf: 100,
      typePerSf: type("slab-4").pricePerSf, // 15
      thicknessFt: type("slab-4").thicknessFt,
      psiAdjustPerSf: psi("3000"), // -1
      additivesPerSf: 0,
      days: 1,
    });
    expect(r.baseCost).toBe(1500);
    expect(r.adjustments).toBe(-100); // 100 × -1
    expect(r.overhead).toBe(750);
    expect(r.subtotal).toBe(1500 - 100 + 750); // 2150
    expect(r.markup).toBeCloseTo(2150 * 0.2, 6); // 430
    expect(r.total).toBeCloseTo(2150 + 430, 6); // 2580
  });

  it("no additives selected contribute nothing", () => {
    const { adjustments } = calculateConcrete({
      ...baseInput,
      sf: 500,
      typePerSf: type("slab-6").pricePerSf,
      psiAdjustPerSf: psi("4000"), // 0
      additivesPerSf: 0,
    });
    expect(adjustments).toBe(0);
  });
});
