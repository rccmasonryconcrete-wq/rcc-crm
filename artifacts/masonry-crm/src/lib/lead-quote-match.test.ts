import { describe, it, expect } from "vitest";
import { findLinkedQuote, estIsBlank, normPhone, type QuoteLike } from "./lead-quote-match";

function quote(overrides: Partial<QuoteLike>): QuoteLike {
  return {
    estimateNumber: null,
    status: "published",
    clientId: 1,
    clientEmail: null,
    clientPhone: null,
    total: "0.00",
    lineItems: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("normPhone", () => {
  it("keeps last 10 digits, stripping formatting", () => {
    expect(normPhone("+1 (224) 800-2284")).toBe("2248002284");
    expect(normPhone("224-800-2284")).toBe("2248002284");
  });
  it("returns short numbers as-is (won't reach 10)", () => {
    expect(normPhone("12345")).toBe("12345");
  });
});

describe("estIsBlank", () => {
  it("true for $0 with no line items", () => {
    expect(estIsBlank({ total: "0.00", lineItems: [] })).toBe(true);
  });
  it("false when there is a total", () => {
    expect(estIsBlank({ total: "100", lineItems: [] })).toBe(false);
  });
  it("false when there are line items", () => {
    expect(estIsBlank({ total: "0", lineItems: [{ x: 1 }] })).toBe(false);
  });
});

describe("findLinkedQuote", () => {
  it("prefers a direct RCC link over email/phone matching", () => {
    const ests = [
      quote({ estimateNumber: "4545", clientId: 9, total: "100", clientEmail: "other@x.com" }),
      quote({ estimateNumber: "4500", clientId: 1, total: "200", clientEmail: "a@x.com" }),
    ];
    const res = findLinkedQuote({ rccNumber: "4545", email: "a@x.com" }, ests);
    expect(res?.estimateNumber).toBe("4545");
  });

  it("matches a published quote by email when there is no RCC link", () => {
    const ests = [quote({ estimateNumber: "4529", clientId: 5, total: "4551.92", clientEmail: "fab@yahoo.com" })];
    const res = findLinkedQuote({ email: "Fab@Yahoo.com", phone: null }, ests);
    expect(res?.estimateNumber).toBe("4529");
  });

  it("picks the most recent NON-blank quote for the same client", () => {
    const ests = [
      quote({ estimateNumber: "4518", clientId: 225, total: "0.00", lineItems: [], clientEmail: "f@x.com", createdAt: "2026-05-26T00:00:00Z" }),
      quote({ estimateNumber: "4529", clientId: 225, total: "4551.92", clientEmail: "f@x.com", createdAt: "2026-05-28T00:00:00Z" }),
      quote({ estimateNumber: "4545", clientId: 225, total: "3574.32", clientEmail: "f@x.com", createdAt: "2026-06-01T00:00:00Z" }),
    ];
    const res = findLinkedQuote({ email: "f@x.com" }, ests);
    expect(res?.estimateNumber).toBe("4545");
  });

  it("falls back to a blank quote only when no real quote exists", () => {
    const ests = [quote({ estimateNumber: "4518", clientId: 225, total: "0.00", lineItems: [], clientEmail: "f@x.com" })];
    const res = findLinkedQuote({ email: "f@x.com" }, ests);
    expect(res?.estimateNumber).toBe("4518");
  });

  it("does NOT link when matches span multiple distinct clients (ambiguous)", () => {
    const ests = [
      quote({ estimateNumber: "1", clientId: 10, total: "100", clientPhone: "224-800-2284" }),
      quote({ estimateNumber: "2", clientId: 20, total: "200", clientPhone: "(224) 800-2284" }),
    ];
    const res = findLinkedQuote({ phone: "2248002284" }, ests);
    expect(res).toBeNull();
  });

  it("rejects a phone-only match when both emails are present and disagree", () => {
    const ests = [quote({ estimateNumber: "1", clientId: 30, total: "100", clientEmail: "someone@else.com", clientPhone: "224-800-2284" })];
    const res = findLinkedQuote({ email: "fab@yahoo.com", phone: "2248002284" }, ests);
    expect(res).toBeNull();
  });

  it("still links by email even if the phone differs (email is the strong identifier)", () => {
    const ests = [quote({ estimateNumber: "9", clientId: 7, total: "100", clientEmail: "fab@yahoo.com", clientPhone: "999-999-9999" })];
    const res = findLinkedQuote({ email: "fab@yahoo.com", phone: "2248002284" }, ests);
    expect(res?.estimateNumber).toBe("9");
  });

  it("ignores non-published quotes for the fallback", () => {
    const ests = [quote({ estimateNumber: "1", clientId: 4, total: "100", status: "draft", clientEmail: "f@x.com" })];
    const res = findLinkedQuote({ email: "f@x.com" }, ests);
    expect(res).toBeNull();
  });

  it("does not match a short (non-10-digit) phone", () => {
    const ests = [quote({ estimateNumber: "1", clientId: 4, total: "100", clientPhone: "12345" })];
    const res = findLinkedQuote({ phone: "12345" }, ests);
    expect(res).toBeNull();
  });

  it("returns null when lead has neither email nor phone and no RCC", () => {
    const ests = [quote({ estimateNumber: "1", clientId: 4, total: "100", clientEmail: "f@x.com" })];
    const res = findLinkedQuote({}, ests);
    expect(res).toBeNull();
  });
});
