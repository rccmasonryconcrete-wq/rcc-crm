import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const query = vi.fn();
vi.mock("@workspace/db", () => ({ pool: { query: (...a: unknown[]) => query(...a) } }));

import { consumeAiCredit, aiMonthlyLimit, currentMonth } from "./aiQuota";

beforeEach(() => {
  query.mockReset();
  process.env.STRIPE_SECRET_KEY = "sk_test";
});
afterEach(() => {
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.AI_MONTHLY_LIMIT;
  delete process.env.BILLING_EXEMPT_COMPANY_IDS;
});

describe("AI monthly allowance", () => {
  it("allows a credit while under the limit", async () => {
    query
      .mockResolvedValueOnce({ rows: [{ subscription_status: "trialing" }] }) // exempt check
      .mockResolvedValueOnce({ rows: [] }) // create table
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ count: 5 }] }); // increment
    expect(await consumeAiCredit(7)).toBe(true);
    const last = query.mock.calls.at(-1)!;
    expect(last[1]).toEqual([7, currentMonth(), 200]);
  });

  it("refuses once the month's credits are used up", async () => {
    query
      .mockResolvedValueOnce({ rows: [{ subscription_status: "active" }] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] });
    expect(await consumeAiCredit(7)).toBe(false);
  });

  it("never limits exempt companies or servers without billing", async () => {
    process.env.BILLING_EXEMPT_COMPANY_IDS = "1";
    expect(await consumeAiCredit(1)).toBe(true);
    delete process.env.STRIPE_SECRET_KEY;
    expect(await consumeAiCredit(9)).toBe(true);
    expect(query).not.toHaveBeenCalled();
  });

  it("doesn't block work if counting fails", async () => {
    query.mockRejectedValueOnce(new Error("db down"));
    expect(await consumeAiCredit(7)).toBe(true);
  });

  it("reads the limit from AI_MONTHLY_LIMIT", () => {
    process.env.AI_MONTHLY_LIMIT = "50";
    expect(aiMonthlyLimit()).toBe(50);
  });
});
