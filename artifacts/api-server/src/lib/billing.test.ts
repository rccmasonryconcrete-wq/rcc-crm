import { describe, it, expect, afterEach } from "vitest";
import { billingState, trialEndDate, mapStripeStatus, billingEnforced, type BillingRow } from "./billing";

const now = new Date("2027-01-15T12:00:00Z");
const day = 24 * 60 * 60 * 1000;
const row = (over: Partial<BillingRow>): BillingRow => ({
  id: 42,
  subscriptionStatus: "trialing",
  trialEndsAt: null,
  currentPeriodEnd: null,
  createdAt: new Date(now.getTime() - 3 * day),
  ...over,
});

afterEach(() => {
  delete process.env.BILLING_EXEMPT_COMPANY_IDS;
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.BILLING_ENFORCED;
});

describe("billingState", () => {
  it("gives a new company 14 days from signup", () => {
    const s = billingState(row({}), now);
    expect(s.hasAccess).toBe(true);
    expect(s.trialDaysLeft).toBe(11);
  });
  it("locks a trial that has ended", () => {
    const s = billingState(row({ trialEndsAt: new Date(now.getTime() - 1000) }), now);
    expect(s.hasAccess).toBe(false);
    expect(s.trialDaysLeft).toBe(0);
  });
  it("active and exempt companies always have access", () => {
    expect(billingState(row({ subscriptionStatus: "active" }), now).hasAccess).toBe(true);
    expect(billingState(row({ subscriptionStatus: "exempt", createdAt: new Date(0) }), now).hasAccess).toBe(true);
  });
  it("exempts companies listed in BILLING_EXEMPT_COMPANY_IDS", () => {
    process.env.BILLING_EXEMPT_COMPANY_IDS = "1, 42";
    const s = billingState(row({ trialEndsAt: new Date(0) }), now);
    expect(s.status).toBe("exempt");
    expect(s.hasAccess).toBe(true);
  });
  it("past due keeps access for a 7-day grace period", () => {
    expect(billingState(row({ subscriptionStatus: "past_due", currentPeriodEnd: new Date(now.getTime() - 3 * day) }), now).hasAccess).toBe(true);
    expect(billingState(row({ subscriptionStatus: "past_due", currentPeriodEnd: new Date(now.getTime() - 8 * day) }), now).hasAccess).toBe(false);
  });
  it("canceled keeps access until the paid period ends", () => {
    expect(billingState(row({ subscriptionStatus: "canceled", currentPeriodEnd: new Date(now.getTime() + day) }), now).hasAccess).toBe(true);
    expect(billingState(row({ subscriptionStatus: "canceled", currentPeriodEnd: new Date(now.getTime() - day) }), now).hasAccess).toBe(false);
  });
});

describe("helpers", () => {
  it("trialEndDate is 14 days out", () => {
    expect(trialEndDate(now).getTime() - now.getTime()).toBe(14 * day);
  });
  it("maps Stripe statuses", () => {
    expect(mapStripeStatus("active")).toBe("active");
    expect(mapStripeStatus("unpaid")).toBe("past_due");
    expect(mapStripeStatus("incomplete_expired")).toBe("canceled");
  });
  it("only enforces billing once Stripe is configured", () => {
    expect(billingEnforced()).toBe(false);
    process.env.STRIPE_SECRET_KEY = "sk_test_x";
    expect(billingEnforced()).toBe(true);
    process.env.BILLING_ENFORCED = "false";
    expect(billingEnforced()).toBe(false);
  });
});
