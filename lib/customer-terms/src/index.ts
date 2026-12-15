import { SPANISH_CUSTOMER_TERMS } from "./spanish";
export { SPANISH_CUSTOMER_TERMS } from "./spanish";
const COMPANY_TOKEN = "{company}";

export const CUSTOMER_PAYMENT_TERMS_EN = {
  schedulingDeposit:
    "A 25% scheduling deposit is required to reserve your project date. This deposit confirms your place on our schedule.",
  commencementPayment: "A 50% commencement payment is due on the first day work begins.",
  completionBalance: "The remaining 25% balance is due upon completion of the project.",
  processingFee:
    "All jobs are subject to a 3.5% fee covering processing, site visits, and administrative costs.",
  permitFees:
    "Permit fees charged by the city or other governing authority are not included unless specifically listed in this document. The client is responsible for all required permit fees, which will be added to the project total at the actual amount charged.",
  checks: "Checks are accepted but must clear before work begins.",
  paymentLinks:
    "Payment links may be sent directly to your phone so you can pay by debit or credit card.",
  documentation:
    "Invoices, receipts, and other available project documentation will be provided upon request.",
  latePayments:
    "Late payments are subject to a 1.5% monthly finance charge on any outstanding balance.",
} as const;

export const QUOTE_PAYMENT_POLICY_TERMS_EN = [
  CUSTOMER_PAYMENT_TERMS_EN.processingFee,
  CUSTOMER_PAYMENT_TERMS_EN.permitFees,
  CUSTOMER_PAYMENT_TERMS_EN.checks,
  CUSTOMER_PAYMENT_TERMS_EN.paymentLinks,
  CUSTOMER_PAYMENT_TERMS_EN.documentation,
  CUSTOMER_PAYMENT_TERMS_EN.latePayments,
] as const;

export const INVOICE_PAYMENT_TERMS_EN = [
  CUSTOMER_PAYMENT_TERMS_EN.paymentLinks,
  CUSTOMER_PAYMENT_TERMS_EN.checks,
  CUSTOMER_PAYMENT_TERMS_EN.processingFee,
  CUSTOMER_PAYMENT_TERMS_EN.permitFees,
  CUSTOMER_PAYMENT_TERMS_EN.documentation,
] as const;

export const CUSTOMER_LEGAL_TERMS_EN = [
  "This quote is valid for 30 days from the date issued. Prices are subject to change after this period based on material and labor costs.",
  "This document is a binding agreement between the contractor and client when the client agrees to pay for the services described. The agreement ends when the contractor completes the services. Cancellation or circumstances leading to termination may incur a fee. Either party may terminate the agreement with at least 5 days' notice when both parties agree.",
  `This agreement covers only the work explicitly described in the Scope of Work. Tasks, services, or materials not specifically listed are not included. Additional work must be requested in writing and approved by ${COMPANY_TOKEN} through a separate change order or written amendment with revised cost and timing. Verbal agreements or assumptions are not binding.`,
  `Changes to the original Scope of Work—including design, materials, or labor changes requested after signing—require a written Change Order. ${COMPANY_TOKEN} will provide a revised estimate based on the additional labor, materials, and time required. A minimum fee of $500 applies to approved Change Orders, with the final cost based on the requested changes. No change will be performed or honored without a signed Change Order and agreed payment terms.`,
  `${COMPANY_TOKEN} is fully licensed and insured. All work is performed in accordance with local building codes and industry standards.`,
  "After installation, new concrete and masonry must cure before waterproofing sealer is applied: allow 28 days for concrete and 14 days for masonry.",
] as const;

export const CUSTOMER_WATERPROOFING_TERM_EN =
  `Concrete and masonry are porous materials and may absorb water over time. While we take every precaution to ensure proper drainage and sealing, ${COMPANY_TOKEN} is not responsible for water intrusion caused by pre-existing conditions, grading issues, or factors outside our control. We recommend periodic sealing to maintain the longevity of your installation.`;

export const CUSTOMER_DAMAGES_LIABILITY_TERM_EN =
  `${COMPANY_TOKEN} is not liable for damage to underground utilities, sprinkler systems, or other unmarked structures. The homeowner is responsible for marking any private lines prior to the start of work. We are not responsible for minor cracking that may occur naturally as concrete cures.`;

export function formatCustomerTerm(term: string, companyName: string): string {
  return term.replaceAll(COMPANY_TOKEN, companyName);
}

/** Bump when canonical quote policy wording changes. Snapshots retain the text too. */
export const CUSTOMER_TERMS_VERSION = "2026-10-29";

export interface CustomerTermsSnapshot {
  spanish?: CustomerTermsSnapshot;
  version: string;
  companyName: string;
  payment: string[];
  legal: string[];
  waterproofing: string;
  damages: string;
}

export function snapshotCustomerTerms(companyName: string): CustomerTermsSnapshot {
  return {
    spanish: {
      version: CUSTOMER_TERMS_VERSION,
      companyName,
      ...SPANISH_CUSTOMER_TERMS,
      payment: [...SPANISH_CUSTOMER_TERMS.payment],
      legal: [...SPANISH_CUSTOMER_TERMS.legal],
    },
    version: CUSTOMER_TERMS_VERSION,
    companyName,
    payment: [
      CUSTOMER_PAYMENT_TERMS_EN.schedulingDeposit,
      CUSTOMER_PAYMENT_TERMS_EN.commencementPayment,
      CUSTOMER_PAYMENT_TERMS_EN.completionBalance,
      ...QUOTE_PAYMENT_POLICY_TERMS_EN,
    ],
    legal: [...CUSTOMER_LEGAL_TERMS_EN],
    waterproofing: CUSTOMER_WATERPROOFING_TERM_EN,
    damages: CUSTOMER_DAMAGES_LIABILITY_TERM_EN,
  };
}

export function customerTermsForLocale(terms: CustomerTermsSnapshot | null | undefined, locale: string) {
  if (!terms) return null;
  // Use the frozen company reference for either language, including SQL snapshots.
  return locale.startsWith("es") && terms.spanish
    ? { ...terms.spanish, companyName: terms.companyName }
    : terms;
}