// CRM subscription billing (Stripe).
//
// Plain-language rules:
//  - A new company gets a 14-day free trial.
//  - After the trial, the office side of the CRM needs an active Stripe
//    subscription ($19/month by default). The crew app keeps working.
//  - "exempt" companies (the owner's own) never pay. A company can also be
//    exempted with the BILLING_EXEMPT_COMPANY_IDS env var (comma-separated ids).
//  - Nothing is locked until Stripe is configured (STRIPE_SECRET_KEY set) or
//    BILLING_ENFORCED=true, so a server without Stripe keeps working as before.
import Stripe from "stripe";
import { db, companiesTable } from "@workspace/db";
import { eq } from "drizzle-orm";

export const TRIAL_DAYS = 14;
export const DEFAULT_PRICE_CENTS = 1900;
// Past-due subscriptions keep access this long while Stripe retries the card.
export const PAST_DUE_GRACE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export function trialEndDate(from: Date = new Date()): Date {
  return new Date(from.getTime() + TRIAL_DAYS * DAY_MS);
}

export function monthlyPriceCents(): number {
  const v = Number(process.env.SUBSCRIPTION_PRICE_CENTS);
  return Number.isInteger(v) && v > 0 ? v : DEFAULT_PRICE_CENTS;
}

export function billingEnforced(): boolean {
  if (process.env.BILLING_ENFORCED === "false") return false;
  return Boolean(process.env.STRIPE_SECRET_KEY) || process.env.BILLING_ENFORCED === "true";
}

export function exemptCompanyIds(): Set<number> {
  return new Set(
    (process.env.BILLING_EXEMPT_COMPANY_IDS ?? "")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0),
  );
}

let stripeClient: Stripe | null = null;
export function getStripe(): Stripe | null {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  if (!stripeClient) stripeClient = new Stripe(key);
  return stripeClient;
}

export type BillingRow = {
  id: number;
  subscriptionStatus: string;
  trialEndsAt: Date | null;
  currentPeriodEnd: Date | null;
  createdAt: Date;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
};

export type BillingState = {
  status: string;
  hasAccess: boolean;
  trialEndsAt: string | null;
  trialDaysLeft: number | null;
  currentPeriodEnd: string | null;
};

export function effectiveTrialEnd(row: BillingRow): Date {
  return row.trialEndsAt ?? trialEndDate(row.createdAt);
}

// Decide whether a company may use the office side of the CRM right now.
export function billingState(row: BillingRow, now: Date = new Date()): BillingState {
  const exempt = row.subscriptionStatus === "exempt" || exemptCompanyIds().has(row.id);
  const status = exempt ? "exempt" : row.subscriptionStatus;
  const trialEnd = effectiveTrialEnd(row);
  const periodEnd = row.currentPeriodEnd;
  let hasAccess = false;
  switch (status) {
    case "exempt":
    case "active":
      hasAccess = true;
      break;
    case "trialing":
      hasAccess = trialEnd.getTime() > now.getTime();
      break;
    case "past_due":
      hasAccess =
        periodEnd != null && periodEnd.getTime() + PAST_DUE_GRACE_DAYS * DAY_MS > now.getTime();
      break;
    case "canceled":
      // Paid time already bought still counts.
      hasAccess = periodEnd != null && periodEnd.getTime() > now.getTime();
      break;
    default:
      hasAccess = false;
  }
  const trialDaysLeft =
    status === "trialing" ? Math.max(0, Math.ceil((trialEnd.getTime() - now.getTime()) / DAY_MS)) : null;
  return {
    status,
    hasAccess,
    trialEndsAt: status === "trialing" ? trialEnd.toISOString() : null,
    trialDaysLeft,
    currentPeriodEnd: periodEnd ? periodEnd.toISOString() : null,
  };
}

export async function loadBillingRow(companyId: number): Promise<BillingRow | null> {
  const [row] = await db
    .select({
      id: companiesTable.id,
      subscriptionStatus: companiesTable.subscriptionStatus,
      trialEndsAt: companiesTable.trialEndsAt,
      currentPeriodEnd: companiesTable.currentPeriodEnd,
      createdAt: companiesTable.createdAt,
      stripeCustomerId: companiesTable.stripeCustomerId,
      stripeSubscriptionId: companiesTable.stripeSubscriptionId,
    })
    .from(companiesTable)
    .where(eq(companiesTable.id, companyId));
  return row ?? null;
}

// Short cache so the access check doesn't add a DB read to every request.
const accessCache = new Map<number, { hasAccess: boolean; at: number }>();
const ACCESS_CACHE_MS = 60 * 1000;

export function invalidateBillingCache(companyId: number): void {
  accessCache.delete(companyId);
}

export async function companyHasAccess(companyId: number): Promise<boolean> {
  const hit = accessCache.get(companyId);
  if (hit && Date.now() - hit.at < ACCESS_CACHE_MS) return hit.hasAccess;
  const row = await loadBillingRow(companyId);
  // A missing row is handled by auth elsewhere; don't lock on it here.
  const hasAccess = row ? billingState(row).hasAccess : true;
  accessCache.set(companyId, { hasAccess, at: Date.now() });
  return hasAccess;
}

// Map a Stripe subscription status onto ours.
export function mapStripeStatus(s: Stripe.Subscription.Status): string {
  switch (s) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "past_due":
    case "unpaid":
    case "incomplete":
      return "past_due";
    case "canceled":
    case "incomplete_expired":
    case "paused":
      return "canceled";
    default:
      return "canceled";
  }
}
