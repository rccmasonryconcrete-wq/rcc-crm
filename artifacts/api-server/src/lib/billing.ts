import Stripe from "stripe";
import { db, companiesTable, type Company } from "@workspace/db";
import { eq } from "drizzle-orm";

// Subscription billing (Stripe).
//
// Billing is OFF until STRIPE_SECRET_KEY is set on the host, so local runs,
// tests and the owner's own deploy keep working exactly as before. Once it
// is on, every company that is not billing_exempt needs a subscription in
// one of the ACCESS_STATUSES to use the office app.
//
// Settings (host environment variables):
//   STRIPE_SECRET_KEY      sk_test_... (Sandbox) or sk_live_...
//   STRIPE_PRICE_ID        price_... of the monthly plan
//   STRIPE_WEBHOOK_SECRET  whsec_... of the webhook endpoint
//   STRIPE_TRIAL_DAYS      optional, default 14

// past_due = a renewal failed and Stripe is still retrying (the grace
// period set in the Stripe dashboard). After the last retry fails Stripe
// cancels the subscription and access stops.
export const ACCESS_STATUSES = new Set(["trialing", "active", "past_due"]);

let client: Stripe | null = null;

export function billingEnabled(): boolean {
  return !!process.env.STRIPE_SECRET_KEY;
}

export function stripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("Billing is not configured (STRIPE_SECRET_KEY missing)");
  if (!client) client = new Stripe(key);
  return client;
}

export function trialDays(): number {
  const n = Number(process.env.STRIPE_TRIAL_DAYS);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 14;
}

export function companyHasAccess(
  company: Pick<Company, "billingExempt" | "subscriptionStatus">,
): boolean {
  if (!billingEnabled()) return true;
  if (company.billingExempt) return true;
  return !!company.subscriptionStatus && ACCESS_STATUSES.has(company.subscriptionStatus);
}

function toDate(unixSeconds: number | null | undefined): Date | null {
  return unixSeconds ? new Date(unixSeconds * 1000) : null;
}

// Copy a Stripe subscription's state onto the company that owns it. The
// company is found by the companyId stamped into the subscription's
// metadata at checkout, falling back to the Stripe customer id.
export async function syncSubscription(sub: Stripe.Subscription): Promise<void> {
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  const metaId = Number(sub.metadata?.companyId);
  let companyId: number | null = Number.isInteger(metaId) && metaId > 0 ? metaId : null;
  if (!companyId) {
    const [byCustomer] = await db
      .select({ id: companiesTable.id })
      .from(companiesTable)
      .where(eq(companiesTable.stripeCustomerId, customerId))
      .limit(1);
    companyId = byCustomer?.id ?? null;
  }
  if (!companyId) {
    console.warn(`[billing] No company found for subscription ${sub.id}`);
    return;
  }
  // Stripe API versions differ on where the period end lives.
  const periodEnd =
    (sub as unknown as { current_period_end?: number }).current_period_end ??
    (sub.items?.data?.[0] as unknown as { current_period_end?: number } | undefined)?.current_period_end;
  await db
    .update(companiesTable)
    .set({
      stripeCustomerId: customerId,
      stripeSubscriptionId: sub.id,
      subscriptionStatus: sub.status,
      subscriptionTrialEndsAt: toDate(sub.trial_end),
      subscriptionCurrentPeriodEnd: toDate(periodEnd),
      subscriptionCancelAtPeriodEnd: !!sub.cancel_at_period_end,
      updatedAt: new Date(),
    })
    .where(eq(companiesTable.id, companyId));
}
