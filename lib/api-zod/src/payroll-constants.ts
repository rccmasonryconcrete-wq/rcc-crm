// Single source of truth for the IL payroll-tax percentages used by
// the W2 deduction calculator. Imported by both the api-server
// (payrollTax.ts) and the masonry-crm frontend (payroll-tab.tsx) so
// the live preview, the PDF receipt, and the persisted run can never
// disagree on the rates.
export const IL_STATE_TAX_PERCENT = 4.95;
export const SOCIAL_SECURITY_PERCENT = 6.2;
export const MEDICARE_PERCENT = 1.45;
