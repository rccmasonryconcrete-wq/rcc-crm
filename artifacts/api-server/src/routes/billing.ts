import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import type Stripe from "stripe";
import { db, companiesTable, stripeProcessedEventsTable, usersTable } from "@workspace/db";
import { and, eq, isNotNull } from "drizzle-orm";
import {
  billingEnabled,
  companyHasAccess,
  stripe,
  syncSubscription,
  trialDays,
} from "../lib/billing";
import { handleConnectEvent } from "../lib/connect";
import { getPublicBaseUrl } from "../lib/publicBaseUrl";

// Billing routes. They sit after requireAuth but BEFORE the subscription
// gate, so a locked-out company can still see its status and pay.

const router: IRouter = Router();

function appBaseUrl(req: Request): string {
  return (process.env.PUBLIC_APP_URL || getPublicBaseUrl(req)).replace(/\/$/, "");
}

async function loadCompany(companyId: number) {
  const [company] = await db
    .select()
    .from(companiesTable)
    .where(eq(companiesTable.id, companyId))
    .limit(1);
  return company ?? null;
}

// Only office admins (not foreman/PM worker tokens) can start or change
// the subscription.
function requireOfficeAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user || req.user.isWorkerToken || !req.user.companyId) {
    res.status(403).json({ error: "Only an office admin can manage billing." });
    return;
  }
  next();
}

router.get("/billing/status", async (req: Request, res: Response) => {
  const companyId = req.user?.companyId;
  if (!companyId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const company = await loadCompany(companyId);
  if (!company) {
    res.status(404).json({ error: "Company not found" });
    return;
  }
  res.json({
    enabled: billingEnabled(),
    exempt: company.billingExempt,
    status: company.subscriptionStatus,
    trialEndsAt: company.subscriptionTrialEndsAt,
    currentPeriodEnd: company.subscriptionCurrentPeriodEnd,
    cancelAtPeriodEnd: company.subscriptionCancelAtPeriodEnd,
    hasAccess: companyHasAccess(company),
    canManage: !req.user?.isWorkerToken,
    trialDays: trialDays(),
    // A company gets the free trial only once.
    trialAvailable: !company.stripeSubscriptionId,
  });
});

// Starts Stripe Checkout for the monthly plan. The card is always collected
// up front, even during the free trial, and is charged automatically when
// the trial ends.
router.post("/billing/checkout", requireOfficeAdmin, async (req: Request, res: Response) => {
  if (!billingEnabled()) {
    res.status(400).json({ error: "Billing is not set up yet." });
    return;
  }
  const priceId = process.env.STRIPE_PRICE_ID;
  if (!priceId) {
    res.status(500).json({ error: "Billing is missing its plan (STRIPE_PRICE_ID)." });
    return;
  }
  const companyId = req.user!.companyId!;
  const company = await loadCompany(companyId);
  if (!company) {
    res.status(404).json({ error: "Company not found" });
    return;
  }

  let customerId = company.stripeCustomerId;
  if (!customerId) {
    let email = company.email || req.user!.email || undefined;
    if (!email) {
      const [admin] = await db
        .select({ email: usersTable.email })
        .from(usersTable)
        .where(and(eq(usersTable.companyId, companyId), isNotNull(usersTable.email)))
        .limit(1);
      email = admin?.email ?? undefined;
    }
    const customer = await stripe().customers.create({
      name: company.name,
      email,
      metadata: { companyId: String(companyId) },
    });
    customerId = customer.id;
    await db
      .update(companiesTable)
      .set({ stripeCustomerId: customerId, updatedAt: new Date() })
      .where(eq(companiesTable.id, companyId));
  }

  const base = appBaseUrl(req);
  const giveTrial = !company.stripeSubscriptionId && trialDays() > 0;
  const session = await stripe().checkout.sessions.create({
    mode: "subscription",
    customer: customerId,
    client_reference_id: String(companyId),
    line_items: [{ price: priceId, quantity: 1 }],
    payment_method_collection: "always",
    subscription_data: {
      metadata: { companyId: String(companyId) },
      ...(giveTrial ? { trial_period_days: trialDays() } : {}),
    },
    allow_promotion_codes: true,
    success_url: `${base}/billing?checkout=success`,
    cancel_url: `${base}/billing?checkout=canceled`,
  });
  res.json({ url: session.url });
});

// Opens Stripe's billing page where the customer updates their card,
// sees invoices, or cancels.
router.post("/billing/portal", requireOfficeAdmin, async (req: Request, res: Response) => {
  if (!billingEnabled()) {
    res.status(400).json({ error: "Billing is not set up yet." });
    return;
  }
  const company = await loadCompany(req.user!.companyId!);
  if (!company?.stripeCustomerId) {
    res.status(400).json({ error: "No subscription yet. Start one first." });
    return;
  }
  const session = await stripe().billingPortal.sessions.create({
    customer: company.stripeCustomerId,
    return_url: `${appBaseUrl(req)}/billing`,
  });
  res.json({ url: session.url });
});

export default router;

// Paths a locked-out company can still reach.
const ALWAYS_ALLOWED = [/^\/billing(\/|$)/, /^\/auth(\/|$)/, /^\/branding(\/|$)/, /^\/onboarding(\/|$)/, /^\/healthz$/];

// Blocks the office API for companies without an active subscription.
export async function requireActiveSubscription(req: Request, res: Response, next: NextFunction) {
  if (!billingEnabled()) return next();
  if (ALWAYS_ALLOWED.some((re) => re.test(req.path))) return next();
  const companyId = req.user?.companyId;
  if (!companyId) return next();
  const company = await loadCompany(companyId);
  if (!company || companyHasAccess(company)) return next();
  res.status(402).json({
    error: "Your subscription is not active. Go to Billing to start or renew it.",
    code: "subscription_required",
  });
}

// Stripe webhook. Mounted in app.ts with a raw body parser (Stripe signs
// the exact bytes), before the JSON parser and before any auth.
export async function stripeWebhookHandler(req: Request, res: Response) {
  await handleWebhook(req, res, process.env.STRIPE_WEBHOOK_SECRET, handleBillingEvent);
}

// Second webhook, for events on contractors' connected accounts. Stripe
// registers it separately ("Events from: Connected accounts") and signs it
// with its own secret.
export async function connectWebhookHandler(req: Request, res: Response) {
  await handleWebhook(req, res, process.env.STRIPE_CONNECT_WEBHOOK_SECRET, handleConnectEvent);
}

async function handleBillingEvent(event: Stripe.Event): Promise<void> {
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.mode === "subscription" && session.subscription) {
        const subId =
          typeof session.subscription === "string" ? session.subscription : session.subscription.id;
        const sub = await stripe().subscriptions.retrieve(subId);
        await syncSubscription(sub);
      }
      break;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
      await syncSubscription(event.data.object as Stripe.Subscription);
      break;
    default:
      break;
  }
}

async function handleWebhook(
  req: Request,
  res: Response,
  secret: string | undefined,
  handle: (event: Stripe.Event) => Promise<void>,
) {
  if (!billingEnabled() || !secret) {
    res.status(400).json({ error: "Billing webhook not configured" });
    return;
  }
  let event: Stripe.Event;
  try {
    event = stripe().webhooks.constructEvent(
      req.body as Buffer,
      req.headers["stripe-signature"] as string,
      secret,
    );
  } catch (err) {
    console.warn("[billing] Bad webhook signature:", (err as Error).message);
    res.status(400).json({ error: "Invalid signature" });
    return;
  }

  // Skip events already handled (Stripe can deliver the same event twice).
  const [seen] = await db
    .select({ id: stripeProcessedEventsTable.stripeEventId })
    .from(stripeProcessedEventsTable)
    .where(eq(stripeProcessedEventsTable.stripeEventId, event.id))
    .limit(1);
  if (seen) {
    res.json({ received: true, duplicate: true });
    return;
  }

  try {
    await handle(event);
  } catch (err) {
    console.error(`[billing] Webhook ${event.type} failed:`, err);
    // 500 makes Stripe retry later.
    res.status(500).json({ error: "Webhook handling failed" });
    return;
  }

  await db
    .insert(stripeProcessedEventsTable)
    .values({ stripeEventId: event.id })
    .onConflictDoNothing();
  res.json({ received: true });
}
