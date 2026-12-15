// Illinois payroll-tax constants. Used by the payroll calculator for W2
// workers. 1099 workers are paid gross with no deductions — the
// contractor handles their own taxes. Constants live in @workspace/api-zod
// so the frontend live preview, the PDF receipt, and the persisted run
// all derive from one source of truth.
export {
  IL_STATE_TAX_PERCENT,
  SOCIAL_SECURITY_PERCENT,
  MEDICARE_PERCENT,
} from "@workspace/api-zod";
import {
  IL_STATE_TAX_PERCENT,
  SOCIAL_SECURITY_PERCENT,
  MEDICARE_PERCENT,
} from "@workspace/api-zod";

export interface PayrollDeductions {
  gross: number;
  federalPercent: number;
  federalAmount: number;
  statePercent: number;
  stateAmount: number;
  socialSecurityPercent: number;
  socialSecurityAmount: number;
  medicarePercent: number;
  medicareAmount: number;
  totalDeductions: number;
  net: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function calculateW2Payroll(gross: number, federalPercent: number): PayrollDeductions {
  const fed = round2(gross * (federalPercent / 100));
  const state = round2(gross * (IL_STATE_TAX_PERCENT / 100));
  const ss = round2(gross * (SOCIAL_SECURITY_PERCENT / 100));
  const med = round2(gross * (MEDICARE_PERCENT / 100));
  const total = round2(fed + state + ss + med);
  const net = round2(gross - total);
  return {
    gross: round2(gross),
    federalPercent,
    federalAmount: fed,
    statePercent: IL_STATE_TAX_PERCENT,
    stateAmount: state,
    socialSecurityPercent: SOCIAL_SECURITY_PERCENT,
    socialSecurityAmount: ss,
    medicarePercent: MEDICARE_PERCENT,
    medicareAmount: med,
    totalDeductions: total,
    net,
  };
}

export function calculate1099Payroll(gross: number): PayrollDeductions {
  return {
    gross: round2(gross),
    federalPercent: 0,
    federalAmount: 0,
    statePercent: 0,
    stateAmount: 0,
    socialSecurityPercent: 0,
    socialSecurityAmount: 0,
    medicarePercent: 0,
    medicareAmount: 0,
    totalDeductions: 0,
    net: round2(gross),
  };
}
