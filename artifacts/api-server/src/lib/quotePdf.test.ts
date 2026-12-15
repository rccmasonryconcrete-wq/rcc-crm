import { describe, it, expect, vi } from "vitest";
import {
  CUSTOMER_DAMAGES_LIABILITY_TERM_EN,
  CUSTOMER_LEGAL_TERMS_EN,
  CUSTOMER_WATERPROOFING_TERM_EN,
  INVOICE_PAYMENT_TERMS_EN,
  QUOTE_PAYMENT_POLICY_TERMS_EN,
  formatCustomerTerm,
  snapshotCustomerTerms,
} from "@workspace/customer-terms";
import { generateInvoicePdf, type InvoicePdfData } from "./invoicePdf";

// generateQuotePdf pulls the company logo + identity from the DB and imports
// sharp for photo normalization — none of which matter for these layout
// assertions, so stub them all out.
vi.mock("sharp", () => ({ default: vi.fn() }));
vi.mock("./companyLogo", () => ({
  getCompanyLogo: vi.fn(async () => ({ buffer: Buffer.alloc(0) })),
}));
vi.mock("./companyIdentity", () => ({
  getCompanyIdentity: vi.fn(async () => ({
    name: "RCC Masonry & Concrete",
    shortName: "RCC",
    phone: null,
    email: null,
    website: null,
    address: null,
    isRcc: false,
  })),
  identityContactLines: vi.fn(() => []),
  identityFooterLine: vi.fn(() => "RCC Masonry & Concrete"),
}));

import { generateQuotePdf, type QuotePdfData } from "./quotePdf";

// pdfkit Flate-compresses content streams and encodes text as hex glyph
// strings — inflate + decode so we can assert on the rendered text.
async function extractPdfText(buf: Buffer): Promise<string> {
  const { inflateSync } = await import("node:zlib");
  const raw = buf.toString("latin1");
  let text = "";
  const re = /stream\r?\n([\s\S]*?)endstream/g;
  for (let m = re.exec(raw); m; m = re.exec(raw)) {
    try {
      text += inflateSync(Buffer.from(m[1], "latin1")).toString("latin1");
    } catch {
      text += m[1];
    }
  }
  return (text.match(/<([0-9a-fA-F]+)>/g) ?? [])
    .map((h) => Buffer.from(h.slice(1, -1), "hex").toString("latin1"))
    .join("");
}

function pageCount(buf: Buffer): number {
  return buf.toString("latin1").match(/\/Type\s*\/Page[^s]/g)?.length ?? 0;
}

function normalizePdfText(value: string): string {
  return value.normalize("NFKD").replace(/[^\x00-\x7F]/g, "").replace(/\s+/g, "");
}

function baseData(overrides: Partial<QuotePdfData> = {}): QuotePdfData {
  return {
    companyId: 42,
    estimateNumber: "7001",
    date: "2026-08-01",
    clientName: "Jane Doe",
    clientEmail: "jane@example.com",
    clientPhone: "555-0001",
    clientAddress: "1 Main St",
    projectManagerName: "Bob PM",
    scopeOfWork: "Pour a new driveway",
    lineItems: [{ description: "Driveway", total: 5000 }],
    subtotal: 5000,
    taxRate: 0,
    taxAmount: 0,
    total: 5000,
    ...overrides,
  };
}

describe("generateQuotePdf — solicitation number block", () => {
  it("renders the Government Contract / Solicitation No. block when set", async () => {
    const buf = await generateQuotePdf(
      baseData({ governmentContract: true, solicitationNumber: "W912QR-26-B-0007" }),
    );
    expect(buf.subarray(0, 5).toString()).toBe("%PDF-");
    const decoded = await extractPdfText(buf);
    expect(decoded).toContain("GOVERNMENT CONTRACT");
    expect(decoded).toContain("Solicitation No. W912QR-26-B-0007");
  }, 30_000);

  it("omits the block on a normal quote and keeps the layout unchanged", async () => {
    const normal = await generateQuotePdf(baseData());
    const gov = await generateQuotePdf(
      baseData({ governmentContract: true, solicitationNumber: "W912QR-26-B-0007" }),
    );
    const decoded = await extractPdfText(normal);
    expect(decoded).not.toContain("GOVERNMENT CONTRACT");
    expect(decoded).not.toContain("Solicitation No.");
    // The rightY logic in the Bill To/date row must not disturb pagination:
    // same page count with or without the solicitation block.
    expect(pageCount(normal)).toBeGreaterThanOrEqual(4);
    expect(pageCount(gov)).toBe(pageCount(normal));
    // The date still renders on the normal quote (rightY path intact).
    expect(decoded).toContain("August 1, 2026");
  }, 30_000);

  it("omits the block when governmentContract is on but the number is blank", async () => {
    const buf = await generateQuotePdf(
      baseData({ governmentContract: true, solicitationNumber: "   " }),
    );
    const decoded = await extractPdfText(buf);
    expect(decoded).not.toContain("Solicitation No.");
  }, 30_000);

  it("omits the block when a number is present but the quote is not a government contract", async () => {
    const buf = await generateQuotePdf(
      baseData({ governmentContract: false, solicitationNumber: "W912QR-26-B-0007" }),
    );
    const decoded = await extractPdfText(buf);
    expect(decoded).not.toContain("Solicitation No.");
    expect(decoded).not.toContain("GOVERNMENT CONTRACT");
  }, 30_000);
});

describe("generateQuotePdf — shared customer terms", () => {
  it("does not contradict custom saved deposit percentages with default-schedule prose", async () => {
    const customerTerms = snapshotCustomerTerms("Original Contractor");
    const decoded = normalizePdfText(await extractPdfText(await generateQuotePdf(baseData({
      customerTerms,
      depositScheduling: 10,
      depositCommencement: 40,
      depositCompletion: 50,
    }))));
    for (const pct of ["10%", "40%", "50%"]) expect(decoded).toContain(pct);
    for (const term of customerTerms.payment.slice(0, 3)) {
      expect(decoded).not.toContain(normalizePdfText(term));
    }
    for (const term of customerTerms.payment.slice(3)) {
      expect(decoded).toContain(normalizePdfText(term));
    }
  });
  it("regenerates retained wording after canonical policy and branding change", async () => {
    const retained = snapshotCustomerTerms("Original Contractor");
    const original = CUSTOMER_LEGAL_TERMS_EN[0];
    const policies = CUSTOMER_LEGAL_TERMS_EN as unknown as string[];
    const before = normalizePdfText(await extractPdfText(await generateQuotePdf(baseData({ customerTerms: retained }))));
    try {
      policies[0] = "New policy applies only to newly published quotes.";
      const regenerated = normalizePdfText(await extractPdfText(await generateQuotePdf(baseData({ customerTerms: retained }))));
      expect(regenerated).toContain(normalizePdfText(original));
      expect(regenerated).not.toContain(normalizePdfText(policies[0]));
      expect(regenerated).toContain("OriginalContractor");
      expect(regenerated).toBe(before);
      const draft = normalizePdfText(await extractPdfText(await generateQuotePdf(baseData())));
      expect(draft).toContain(normalizePdfText(policies[0]));
      expect(draft).not.toContain(normalizePdfText(original));
    } finally {
      policies[0] = original;
    }
  }, 30_000);

  it("renders the canonical payment and legal wording", async () => {
    const buf = await generateQuotePdf(baseData());
    const decoded = await extractPdfText(buf);
    const normalized = normalizePdfText(decoded);

    for (const term of QUOTE_PAYMENT_POLICY_TERMS_EN) {
      expect(normalized).toContain(normalizePdfText(term));
    }
    for (const term of [
      ...CUSTOMER_LEGAL_TERMS_EN,
      CUSTOMER_WATERPROOFING_TERM_EN,
      CUSTOMER_DAMAGES_LIABILITY_TERM_EN,
    ]) {
      expect(normalized).toContain(normalizePdfText(formatCustomerTerm(term, "RCC")));
    }
  }, 30_000);
});

describe("generateInvoicePdf — shared customer terms", () => {
  it("renders the canonical payment wording", async () => {
    const data: InvoicePdfData = {
      companyId: 42,
      invoiceNumber: "INV-7001",
      date: "2026-08-01",
      clientName: "Jane Doe",
      lineItems: [{ description: "Driveway", total: 5000 }],
      subtotal: 5000,
      taxRate: 0,
      taxAmount: 0,
      total: 5000,
      amountPaid: 0,
      balance: 5000,
    };
    const decoded = await extractPdfText(await generateInvoicePdf(data));
    const normalized = normalizePdfText(decoded);

    for (const term of INVOICE_PAYMENT_TERMS_EN) {
      expect(normalized).toContain(normalizePdfText(term));
    }
  }, 30_000);
});
