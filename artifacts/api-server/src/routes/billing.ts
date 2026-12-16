// CRM subscription routes (Stripe). See lib/billing.ts for the rules.
//
//   GET  /billing/status    — any signed-in company user: trial / plan / access
//   POST /billing/checkout  — admin: start Stripe Checkout for the monthly plan
//   POST /billing/portal    — admin: open Stripe's billing page (card, cancel)
//   POST /billing/webhook   — Stripe → us (raw body, signature checked); mounted
//                             in app.ts BEFORE express.json so the body stays raw.
import { Router, type IRouter, type Request, type Response } from "express";
import type Stripe from "stripe";
import { db, companiesTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { getSession, getSessionId } from "../lib/auth";
import { getTrustedPublicBaseUrl } from "../lib/publicBaseUrl";
import {
  billingEnforced,
  billingState,
  effectiveTrialEnd,
  getStripe,
  invalidateBillingCache,
  loadBillingRow,
  mapStripeStatus,
  monthlyPriceCents,
} from "../lib/billing";
import { aiUsageThisMonth } from "../lib/aiQuota";

const router: IRouter = Router();
const MIN_TRIAL_HANDOFF_MS = 48 * 60 * 60 * 1000; // Stripe needs trial_end ≥ 48h out

async function requireBillingAdmin(
  req: Request,
  res: Response,
): Promise<{ companyId: number; adminEmail: string | null } | null> {
  const sid = getSessionId(req);
  if (!sid) { res.status(401).json({ error: "Unauthorized" }); return null; }
  const session = await getSession(sid);
  if (!session?.pinVerified || session.verifiedPortal !== "admin" || !session.companyId) {
    res.status(403).json({ error: "Only a company admin can manage billing" });
    return null;
  }
  return { companyId: session.companyId, adminEmail: session.adminEmail ?? null };
}

router.get("/billing/status", async (req: Request, res: Response) => {
  const companyId = req.user?.companyId;
  if (!companyId) { res.status(401).json({ error: "Unauthorized" }); return; }
  const row = await loadBillingRow(companyId);
  if (!row) { res.status(404).json({ error: "Company not found" }); return; }
  const state = billingState(row);
  const ai = await aiUsageThisMonth(companyId);
  res.json({
    aiUsed: ai.used,
    aiLimit: ai.limit,
    aiUnlimited: ai.unlimited,
    ...state,
    // When billing isn't switched on, nobody is ever locked out.
    hasAccess: billingEnforced() ? state.hasAccess : true,
    enforced: billingEnforced(),
    stripeConfigured: getStripe() != null,
    priceCents: monthlyPriceCents(),
    hasSubscription: Boolean(row.stripeSubscriptionId),
  });
});

router.post("/billing/checkout", async (req: Request, res: Response) => {
  const ctx = await requireBillingAdmin(req, res);
  if (!ctx) return;
  const stripe = getStripe();
  if (!stripe) { res.status(503).json({ error: "Online payments aren't set up yet. Contact support." }); return; }

  const row = await loadBillingRow(ctx.companyId);
  if (!row) { res.status(404).json({ error: "Company not found" }); return; }
  if (row.stripeSubscriptionId && ["active", "trialing", "past_due"].includes(row.subscriptionStatus)) {
    res.status(409).json({ error: "This company already has a subscription. Use Manage billing." });
    return;
  }

  const [company] = await db
    .select({ name: companiesTable.name, email: companiesTable.email })
    .from(companiesTable)
    .where(eq(companiesTable.id, ctx.companyId));

  let customerId = row.stripeCustomerId ?? null;
  if (!customerId) {
    const customer = await stripe.customers.create({
      name: company?.name ?? undefined,
      email: ctx.adminEmail ?? company?.email ?? undefined,
      metadata: { companyId: String(ctx.companyId) },
    });
    customerId = customer.id;
    await db
      .update(companiesTable)
      .set({ stripeCustomerId: customerId, updatedAt: new Date() })
      .where(eq(companiesTable.id, ctx.companyId));
  }

  // Carry any unused free-trial days into the subscription so subscribing
  // early never cuts the trial short.
  const trialEnd = effectiveTrialEnd(row);
  const keepTrial =
    row.subscriptionStatus === "trialing" && trialEnd.getTime() - Date.now() > MIN_TRIAL_HANDOFF_MS;

  const base = getTrustedPublicBaseUrl(req);
  const priceId = (process.env.STRIPE_PRICE_ID ?? "").trim();
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: customerId,
    client_reference_id: String(ctx.companyId),
    line_items: [
      priceId
        ? { price: priceId, quantity: 1 }
        : {
            quantity: 1,
            price_data: {
              currency: "usd",
              unit_amount: monthlyPriceCents(),
              recurring: { interval: "month" },
              product_data: { name: "Contractor CRM — monthly plan" },
            },
          },
    ],
    subscription_data: {
      metadata: { companyId: String(ctx.companyId) },
      ...(keepTrial ? { trial_end: Math.floor(trialEnd.getTime() / 1000) } : {}),
    },
    metadata: { companyId: String(ctx.companyId) },
    allow_promotion_codes: true,
    success_url: `${base}/settings?billing=success`,
    cancel_url: `${base}/settings?billing=canceled`,
  });
  res.json({ url: session.url });
});

router.post("/billing/portal", async (req: Request, res: Response) => {
  const ctx = await requireBillingAdmin(req, res);
  if (!ctx) return;
  const stripe = getStripe();
  if (!stripe) { res.status(503).json({ error: "Online payments aren't set up yet. Contact support." }); return; }
  const row = await loadBillingRow(ctx.companyId);
  if (!row?.stripeCustomerId) { res.status(400).json({ error: "No billing account yet. Subscribe first." }); return; }
  const portal = await stripe.billingPortal.sessions.create({
    customer: row.stripeCustomerId,
    return_url: `${getTrustedPublicBaseUrl(req)}/settings`,
  });
  res.json({ url: portal.url });
});

// ---- Webhook ----

function companyIdFromMetadata(meta: Stripe.Metadata | null | undefined): number | null {
  const n = Number(meta?.companyId);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function companyIdForCustomer(customerId: string | null): Promise<number | null> {
  if (!customerId) return null;
  const [row] = await db
    .select({ id: companiesTable.id })
    .from(companiesTable)
    .where(eq(companiesTable.stripeCustomerId, customerId));
  return row?.id ?? null;
}

async function applySubscription(sub: Stripe.Subscription): Promise<void> {
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  const companyId = companyIdFromMetadata(sub.metadata) ?? (await companyIdForCustomer(customerId));
  if (!companyId) {
    console.warn(`[Billing] Subscription ${sub.id} has no matching company`);
    return;
  }
  const [current] = await db
    .select({ status: companiesTable.subscriptionStatus })
    .from(companiesTable)
    .where(eq(companiesTable.id, companyId));
  if (current?.status === "exempt") return; // never downgrade the owner's companies

  // Newer Stripe API versions report the period end per item; older ones on
  // the subscription itself. Read either.
  const item = sub.items?.data?.[0] as unknown as { current_period_end?: number } | undefined;
  const periodEndSec = item?.current_period_end
    ?? (sub as unknown as { current_period_end?: number }).current_period_end;
  await db
    .update(companiesTable)
    .set({
      subscriptionStatus: mapStripeStatus(sub.status),
      stripeCustomerId: customerId,
      stripeSubscriptionId: sub.id,
      currentPeriodEnd: periodEndSec ? new Date(periodEndSec * 1000) : null,
      ...(sub.trial_end ? { trialEndsAt: new Date(sub.trial_end * 1000) } : {}),
      updatedAt: new Date(),
    })
    .where(eq(companiesTable.id, companyId));
  invalidateBillingCache(companyId);
}

export async function billingWebhookHandler(req: Request, res: Response): Promise<void> {
  const stripe = getStripe();
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!stripe || !secret) { res.status(503).send("Billing not configured"); return; }
  const signature = req.headers["stripe-signature"];
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(req.body as Buffer, String(signature ?? ""), secret);
  } catch (err) {
    console.warn("[Billing] Webhook signature check failed:", (err as Error).message);
    res.status(400).send("Bad signature");
    return;
  }
  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const s = event.data.object as Stripe.Checkout.Session;
        if (s.subscription) {
          const subId = typeof s.subscription === "string" ? s.subscription : s.subscription.id;
          await applySubscription(await stripe.subscriptions.retrieve(subId));
        }
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        await applySubscription(event.data.object as Stripe.Subscription);
        break;
      default:
        break;
    }
    res.json({ received: true });
  } catch (err) {
    console.error("[Billing] Webhook handling failed:", err);
    res.status(500).send("Webhook handler error");
  }
}

export default router;
