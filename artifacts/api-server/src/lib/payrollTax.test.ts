import { describe, it, expect } from "vitest";
import {
  calculateW2Payroll,
  calculate1099Payroll,
  IL_STATE_TAX_PERCENT,
  SOCIAL_SECURITY_PERCENT,
  MEDICARE_PERCENT,
} from "./payrollTax";

describe("calculateW2Payroll", () => {
  it("applies IL 4.95% + SS 6.2% + Medicare 1.45% plus federal % with cent rounding", () => {
    const r = calculateW2Payroll(1000, 10);
    expect(r.gross).toBe(1000);
    expect(r.federalPercent).toBe(10);
    expect(r.federalAmount).toBe(100);
    expect(r.stateAmount).toBe(49.5);
    expect(r.socialSecurityAmount).toBe(62);
    expect(r.medicareAmount).toBe(14.5);
    expect(r.totalDeductions).toBe(226);
    expect(r.net).toBe(774);
  });

  it("exposes the IL constants on the result so PDFs and UI stay in sync", () => {
    const r = calculateW2Payroll(500, 0);
    expect(r.statePercent).toBe(IL_STATE_TAX_PERCENT);
    expect(r.socialSecurityPercent).toBe(SOCIAL_SECURITY_PERCENT);
    expect(r.medicarePercent).toBe(MEDICARE_PERCENT);
  });

  it("zeros out federal when percent is 0", () => {
    const r = calculateW2Payroll(800, 0);
    expect(r.federalAmount).toBe(0);
    // 4.95 + 6.2 + 1.45 = 12.6% of 800 = 100.80
    expect(r.totalDeductions).toBe(100.8);
    expect(r.net).toBe(699.2);
  });

  it("rounds half-cent values consistently", () => {
    // 123.45 * 6.2% = 7.6539 -> 7.65
    const r = calculateW2Payroll(123.45, 0);
    expect(r.socialSecurityAmount).toBe(7.65);
    expect(r.medicareAmount).toBe(1.79); // 123.45 * 1.45% = 1.79002 -> 1.79
    expect(r.stateAmount).toBe(6.11); // 123.45 * 4.95% = 6.110775 -> 6.11
  });

  it("handles a zero gross (no shift, no payroll)", () => {
    const r = calculateW2Payroll(0, 22);
    expect(r.gross).toBe(0);
    expect(r.totalDeductions).toBe(0);
    expect(r.net).toBe(0);
  });
});

describe("calculate1099Payroll", () => {
  it("returns gross with no deductions — contractor handles their own taxes", () => {
    const r = calculate1099Payroll(2500);
    expect(r.gross).toBe(2500);
    expect(r.federalAmount).toBe(0);
    expect(r.stateAmount).toBe(0);
    expect(r.socialSecurityAmount).toBe(0);
    expect(r.medicareAmount).toBe(0);
    expect(r.totalDeductions).toBe(0);
    expect(r.net).toBe(2500);
  });

  it("rounds cents on net", () => {
    const r = calculate1099Payroll(1234.567);
    expect(r.gross).toBe(1234.57);
    expect(r.net).toBe(1234.57);
  });
});
