import { describe, expect, it } from "vitest";
import {
  CUSTOMER_DAMAGES_LIABILITY_TERM_EN,
  CUSTOMER_LEGAL_TERMS_EN,
  CUSTOMER_PAYMENT_TERMS_EN,
  CUSTOMER_WATERPROOFING_TERM_EN,
  INVOICE_PAYMENT_TERMS_EN,
  QUOTE_PAYMENT_POLICY_TERMS_EN,
  formatCustomerTerm,
} from "./index";

describe("customer terms", () => {
  it("builds every PDF payment collection from the canonical payment terms", () => {
    const canonical = new Set(Object.values(CUSTOMER_PAYMENT_TERMS_EN));

    for (const term of [...QUOTE_PAYMENT_POLICY_TERMS_EN, ...INVOICE_PAYMENT_TERMS_EN]) {
      expect(canonical.has(term)).toBe(true);
    }
    expect(QUOTE_PAYMENT_POLICY_TERMS_EN).toContain(CUSTOMER_PAYMENT_TERMS_EN.processingFee);
    expect(QUOTE_PAYMENT_POLICY_TERMS_EN).toContain(CUSTOMER_PAYMENT_TERMS_EN.permitFees);
    expect(INVOICE_PAYMENT_TERMS_EN).toContain(CUSTOMER_PAYMENT_TERMS_EN.processingFee);
    expect(INVOICE_PAYMENT_TERMS_EN).toContain(CUSTOMER_PAYMENT_TERMS_EN.permitFees);
  });

  it("fills the company name in every company-specific legal term", () => {
    const terms = [
      ...CUSTOMER_LEGAL_TERMS_EN,
      CUSTOMER_WATERPROOFING_TERM_EN,
      CUSTOMER_DAMAGES_LIABILITY_TERM_EN,
    ];

    for (const term of terms) {
      const formatted = formatCustomerTerm(term, "Example Masonry");
      expect(formatted).not.toContain("{company}");
      if (term.includes("{company}")) {
        expect(formatted).toContain("Example Masonry");
      }
    }
  });
});