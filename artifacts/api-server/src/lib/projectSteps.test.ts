import { describe, expect, it } from "vitest";
import { depositDue, depositPercentFrom } from "./connect";
import { readableOn, thankYouText } from "./companyProfile";
import { decideStep, type EstimateFacts, type InvoiceFacts, type JobFacts } from "./projectSteps";

const day = (n: number) => new Date(Date.UTC(2026, 11, n));
const est = (o: Partial<EstimateFacts> = {}): EstimateFacts => ({
  id: 1, title: "Patio", status: "published", total: 4000, signed: false, customerRequest: false, depositPercent: 50, createdAt: day(1), updatedAt: day(1), ...o,
});
const job = (o: Partial<JobFacts> = {}): JobFacts => ({
  id: 9, title: "Patio", status: "scheduled", startDate: null, totalValue: 4000, depositsPaid: 0, depositPaidOverride: null,
  depositLink: null, depositEmailSentAt: null, archived: false, createdAt: day(3), updatedAt: day(3), ...o,
});
const inv = (o: Partial<InvoiceFacts> = {}): InvoiceFacts => ({ id: 5, jobId: 9, status: "sent", balance: 100, createdAt: day(9), updatedAt: day(9), ...o });
const step = (f: { estimates?: EstimateFacts[]; jobs?: JobFacts[]; invoices?: InvoiceFacts[] }) =>
  decideStep({ estimates: [], jobs: [], invoices: [], ...f }, 25, "2026-12-10")?.step ?? null;

describe("decideStep", () => {
  it("follows a job from request to paid", () => {
    const signed = [est({ signed: true })];
    expect(step({ estimates: [est({ status: "draft", customerRequest: true })] })).toBe("quote_needed");
    expect(step({ estimates: [est()] })).toBe("waiting_signature");
    expect(step({ estimates: signed, jobs: [job()] })).toBe("deposit");
    expect(step({ estimates: signed, jobs: [job({ depositsPaid: 2000 })] })).toBe("schedule");
    expect(step({ estimates: signed, jobs: [job({ depositsPaid: 2000, startDate: "2026-12-20" })] })).toBe("scheduled");
    expect(step({ estimates: signed, jobs: [job({ depositsPaid: 2000, startDate: "2026-12-10" })] })).toBe("in_progress");
    expect(step({ estimates: signed, jobs: [job({ status: "completed" })] })).toBe("final_invoice");
    expect(step({ estimates: signed, jobs: [job({ status: "completed" })], invoices: [inv({ status: "draft" })] })).toBe("final_invoice");
    expect(step({ estimates: signed, jobs: [job({ status: "completed" })], invoices: [inv()] })).toBe("final_payment");
    expect(step({ estimates: signed, jobs: [job({ status: "completed" })], invoices: [inv({ status: "paid", balance: 0 })] })).toBe("done");
  });
  it("treats a newer quote for a repeat client as a new project", () => {
    expect(step({ estimates: [est({ createdAt: day(8) })], jobs: [job({ status: "completed", archived: true })] })).toBe("waiting_signature");
  });
  it("ignores the contractor's own unfinished drafts", () => {
    expect(step({ estimates: [est({ status: "draft" })] })).toBeNull();
  });
  it("trusts the office when it marks the deposit paid by hand", () => {
    expect(step({ estimates: [est({ signed: true })], jobs: [job({ depositPaidOverride: true })] })).toBe("schedule");
  });
  it("skips the deposit when the contract has none", () => {
    expect(step({ estimates: [est({ signed: true, depositPercent: 0 })], jobs: [job()] })).toBe("schedule");
  });
});

describe("deposit and wording helpers", () => {
  it("uses the contract's deposit, then the company default", () => {
    expect(depositPercentFrom('{"deposits":{"scheduling":50}}', 25)).toBe(50);
    expect(depositPercentFrom('{"deposits":{"scheduling":0}}', 25)).toBe(0);
    expect(depositPercentFrom("not json", 25)).toBe(25);
  });
  it("works in whole cents", () => {
    expect(depositDue("4999.99", 50, 100)).toEqual({ percent: 50, dueCents: 250000, paidCents: 10000, remainingCents: 240000 });
  });
  it("fills in the company name and never promises email without an address", () => {
    expect(thankYouText("Smith Masonry", null, true)).toContain("Smith Masonry! We got your request and we're on it. All updates");
    expect(thankYouText("Smith Masonry", null, false)).not.toMatch(/email/i);
    expect(thankYouText("Smith", "Hi from {company}", true)).toBe("Hi from Smith");
  });
  it("picks lettering that can be read on the company color", () => {
    expect(readableOn("#1F3A5F")).toBe("#FFFFFF");
    expect(readableOn("#FFD400")).toBe("#111111");
  });
});
