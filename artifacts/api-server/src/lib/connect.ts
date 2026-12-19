import type Stripe from "stripe";
import {
  db,
  clientPaymentsTable,
  clientsTable,
  companiesTable,
  companyProfilesTable,
  estimatesTable,
  invoicesTable,
  jobDepositsTable,
  jobsTable,
  notificationsTable,
  type ClientPayment,
} from "@workspace/db";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { billingEnabled, stripe } from "./billing";
import { getCompanyProfile, updateCompanyProfile } from "./companyProfile";

// Client payments through each contractor's OWN Stripe account (Connect).
//
// Payments are "direct charges": the money goes straight to the contractor's
// Stripe balance, Stripe bills its fees to the contractor, and the CRM never
// holds funds or sees bank details. Nothing here touches the contractor's
// own CRM subscription (see billing.ts).

// Accounts are created with Stripe's v2 API, which the installed library
// version doesn't wrap, so those two calls go through rawRequest.
const V2_VERSION = process.env.STRIPE_V2_API_VERSION || "2026-12-16.preview";

async function v2<T>(path: string, body: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  return (await stripe().rawRequest("POST", path, body, {
    apiVersion: V2_VERSION,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  } as Stripe.RawRequestOptions)) as unknown as T;
}

export type ConnectStatus = {
  available: boolean;
  connected: boolean;
  ready: boolean;
  payoutsReady: boolean;
  detailsSubmitted: boolean;
};

function toStatus(p: {
  stripeAccountId: string | null;
  stripeChargesEnabled: boolean;
  stripePayoutsEnabled: boolean;
  stripeDetailsSubmitted: boolean;
}): ConnectStatus {
  return {
    available: billingEnabled(),
    connected: !!p.stripeAccountId,
    ready: billingEnabled() && !!p.stripeAccountId && p.stripeChargesEnabled,
    payoutsReady: p.stripePayoutsEnabled,
    detailsSubmitted: p.stripeDetailsSubmitted,
  };
}

/** Sends the contractor to Stripe's own pages to enter their details. */
export async function startConnectOnboarding(companyId: number, baseUrl: string): Promise<string> {
  let accountId = (await getCompanyProfile(companyId)).stripeAccountId;
  if (!accountId) {
    const [company] = await db
      .select({ name: companiesTable.name, email: companiesTable.email })
      .from(companiesTable)
      .where(eq(companiesTable.id, companyId));
    if (!company) throw new Error("Company not found");
    const account = await v2<{ id: string }>(
      "/v2/core/accounts",
      {
        display_name: company.name,
        ...(company.email ? { contact_email: company.email } : {}),
        dashboard: "full",
        identity: { country: "us" },
        configuration: { merchant: { capabilities: { card_payments: { requested: true } } } },
        defaults: { currency: "usd", responsibilities: { fees_collector: "stripe", losses_collector: "stripe" } },
        metadata: { companyId: String(companyId) },
      },
      // A double tap must not create two Stripe accounts.
      `crm-connect-company-${companyId}`,
    );
    accountId = account.id;
    await updateCompanyProfile(companyId, { stripeAccountId: accountId });
  }
  const link = await v2<{ url: string }>("/v2/core/account_links", {
    account: accountId,
    use_case: {
      type: "account_onboarding",
      account_onboarding: {
        configurations: ["merchant"],
        refresh_url: `${baseUrl}/setup?stripe=refresh`,
        return_url: `${baseUrl}/setup?stripe=return`,
      },
    },
  });
  return link.url;
}

async function saveAccountState(accountId: string, account: Stripe.Account): Promise<void> {
  await db
    .update(companyProfilesTable)
    .set({
      stripeChargesEnabled: !!account.charges_enabled,
      stripePayoutsEnabled: !!account.payouts_enabled,
      stripeDetailsSubmitted: !!account.details_submitted,
      updatedAt: new Date(),
    })
    .where(eq(companyProfilesTable.stripeAccountId, accountId));
}

export async function getConnectStatus(companyId: number, refresh: boolean): Promise<ConnectStatus> {
  let profile = await getCompanyProfile(companyId);
  if (refresh && billingEnabled() && profile.stripeAccountId) {
    try {
      const account = await stripe().accounts.retrieve(profile.stripeAccountId);
      await saveAccountState(profile.stripeAccountId, account);
      profile = await getCompanyProfile(companyId);
    } catch (err) {
      console.error(`[connect] Could not refresh account for company ${companyId}:`, err);
    }
  }
  return toStatus(profile);
}

// ── What is owed ────────────────────────────────────────────────────────────

/** The deposit share written in the signed contract, or the company default. */
export function depositPercentFrom(notes: string | null | undefined, fallback: number): number {
  try {
    const n = Number(JSON.parse(notes ?? "")?.deposits?.scheduling);
    if (Number.isFinite(n) && n >= 0 && n <= 100) return n;
  } catch {
    // not quote data
  }
  return fallback;
}

export type DepositDue = { percent: number; dueCents: number; paidCents: number; remainingCents: number };

export function depositDue(totalValue: string | number | null, percent: number, paid: number): DepositDue {
  const dueCents = Math.round(Number(totalValue ?? 0) * percent);
  const paidCents = Math.round(paid * 100);
  return { percent, dueCents, paidCents, remainingCents: Math.max(0, dueCents - paidCents) };
}

export async function getJobDeposit(companyId: number, clientId: number, jobId: number) {
  const [job] = await db
    .select()
    .from(jobsTable)
    .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId), eq(jobsTable.clientId, clientId)));
  if (!job) return null;
  const [signed] = await db
    .select({ notes: estimatesTable.notes, total: estimatesTable.total })
    .from(estimatesTable)
    .where(and(
      eq(estimatesTable.companyId, companyId),
      eq(estimatesTable.clientId, clientId),
      sql`${estimatesTable.notes} LIKE '%"clientSignature":"%'`,
    ))
    .orderBy(desc(estimatesTable.updatedAt), desc(estimatesTable.id))
    .limit(1);
  const [paid] = await db
    .select({ total: sql<string>`COALESCE(SUM(${jobDepositsTable.amount}), 0)` })
    .from(jobDepositsTable)
    .where(and(eq(jobDepositsTable.jobId, jobId), eq(jobDepositsTable.companyId, companyId)));
  const profile = await getCompanyProfile(companyId);
  const percent = depositPercentFrom(signed?.notes, profile.depositPercent);
  const due = depositDue(job.totalValue ?? signed?.total ?? null, percent, Number(paid?.total ?? 0));
  const settled = job.depositPaidOverride ?? due.remainingCents === 0;
  return { job, due, settled };
}

/**
 * What a client still owes on an invoice. The final invoice is written for
 * the full price and doesn't subtract deposits recorded on the job, so they
 * are taken off here: nobody is asked online for money they already paid.
 */
export async function invoiceOwedCents(
  invoice: { id: number; companyId: number; jobId: number | null; total: string; amountPaid: string; balance: string },
  executor: Pick<typeof db, "select"> = db,
): Promise<number> {
  const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
  let deposits = 0;
  if (invoice.jobId) {
    const [row] = await executor
      .select({ total: sql<string>`COALESCE(SUM(${jobDepositsTable.amount}), 0)` })
      .from(jobDepositsTable)
      .where(and(eq(jobDepositsTable.jobId, invoice.jobId), eq(jobDepositsTable.companyId, invoice.companyId)));
    deposits = cents(row?.total);
  }
  const [online] = await executor
    .select({ total: sql<string>`COALESCE(SUM(${clientPaymentsTable.amountCents}), 0)` })
    .from(clientPaymentsTable)
    .where(and(
      eq(clientPaymentsTable.companyId, invoice.companyId),
      eq(clientPaymentsTable.invoiceId, invoice.id),
      eq(clientPaymentsTable.status, "paid"),
    ));
  const received = Math.max(cents(invoice.amountPaid), deposits + Number(online?.total ?? 0));
  return Math.max(0, Math.min(cents(invoice.balance), cents(invoice.total) - received));
}

// ── Taking a payment ────────────────────────────────────────────────────────

export class PaymentError extends Error {}

export async function startClientPayment(opts: {
  companyId: number;
  client: { id: number; email: string | null; portalToken: string | null };
  kind: "deposit" | "invoice";
  amountCents: number;
  description: string;
  jobId?: number | null;
  invoiceId?: number | null;
  milestoneIndex?: number | null;
  baseUrl: string;
}): Promise<string> {
  const profile = await getCompanyProfile(opts.companyId);
  if (!toStatus(profile).ready || !profile.stripeAccountId) {
    throw new PaymentError("Online payment isn't set up yet. Please contact us to pay.");
  }
  if (opts.amountCents < 50) throw new PaymentError("Nothing is due right now.");

  const account = { stripeAccount: profile.stripeAccountId };
  const target = and(
    eq(clientPaymentsTable.companyId, opts.companyId),
    eq(clientPaymentsTable.clientId, opts.client.id),
    eq(clientPaymentsTable.kind, opts.kind),
    opts.kind === "deposit"
      ? eq(clientPaymentsTable.jobId, opts.jobId!)
      : eq(clientPaymentsTable.invoiceId, opts.invoiceId!),
    inArray(clientPaymentsTable.status, ["open", "processing"]),
  );
  // A bank transfer takes days to clear. Don't let the client pay twice for
  // the same thing while one is on its way, and close any half-finished
  // checkout they left open in another tab.
  for (const earlier of await db.select().from(clientPaymentsTable).where(target)) {
    const session = await stripe().checkout.sessions.retrieve(earlier.stripeSessionId, {}, account);
    const status = await recordSession(session, profile.stripeAccountId);
    if (status === "processing") throw new PaymentError("Your bank payment is already on its way. It can take a few business days to clear.");
    if (status === "paid") throw new PaymentError("This has already been paid. Thank you!");
    if (session.status === "open") {
      await stripe().checkout.sessions.expire(earlier.stripeSessionId, {}, account);
      await db.update(clientPaymentsTable).set({ status: "failed" }).where(eq(clientPaymentsTable.id, earlier.id));
    }
  }

  const page = `${opts.baseUrl}/portal/${opts.client.portalToken}`;
  const metadata = { companyId: String(opts.companyId), clientId: String(opts.client.id), kind: opts.kind };
  // Which ways to pay appear (card, bank transfer...) is controlled by the
  // contractor in their own Stripe dashboard, so none are listed here.
  const session = await stripe().checkout.sessions.create(
    {
      mode: "payment",
      line_items: [{
        quantity: 1,
        price_data: { currency: "usd", unit_amount: opts.amountCents, product_data: { name: opts.description } },
      }],
      ...(opts.client.email ? { customer_email: opts.client.email } : {}),
      metadata,
      payment_intent_data: { description: opts.description, metadata },
      success_url: `${page}?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: page,
    },
    account,
  );
  if (!session.url) throw new Error("Stripe did not return a payment page");
  await db.insert(clientPaymentsTable).values({
    companyId: opts.companyId,
    clientId: opts.client.id,
    kind: opts.kind,
    jobId: opts.jobId ?? null,
    invoiceId: opts.invoiceId ?? null,
    milestoneIndex: opts.milestoneIndex ?? null,
    amountCents: opts.amountCents,
    stripeSessionId: session.id,
  });
  return session.url;
}

const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;

/**
 * Records what Stripe says about a checkout. Safe to call any number of times
 * (return page, webhook, retries): the money is applied exactly once.
 */
export async function recordSession(
  session: Stripe.Checkout.Session,
  stripeAccountId: string,
  failed = false,
): Promise<string | null> {
  const [payment] = await db
    .select({ payment: clientPaymentsTable, accountId: companyProfilesTable.stripeAccountId })
    .from(clientPaymentsTable)
    .innerJoin(companyProfilesTable, eq(companyProfilesTable.companyId, clientPaymentsTable.companyId))
    .where(eq(clientPaymentsTable.stripeSessionId, session.id));
  // Only the account the payment was started on may settle it.
  if (!payment || payment.accountId !== stripeAccountId) return null;
  const current = payment.payment;
  if (current.status === "paid") return "paid";

  if (session.payment_status === "paid") {
    const applied = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(clientPaymentsTable)
        .set({ status: "paid", paidAt: new Date(), amountCents: session.amount_total ?? current.amountCents })
        .where(and(eq(clientPaymentsTable.id, current.id), ne(clientPaymentsTable.status, "paid")))
        .returning();
      if (!claimed) return null;
      await applyPayment(tx, claimed);
      return claimed;
    });
    if (applied) await afterPaid(applied);
    return "paid";
  }
  const status = failed || session.status === "expired" ? "failed" : session.status === "complete" ? "processing" : "open";
  if (status !== current.status) {
    await db
      .update(clientPaymentsTable)
      .set({ status })
      .where(and(eq(clientPaymentsTable.id, current.id), ne(clientPaymentsTable.status, "paid")));
    if (failed) await notify(current, `Payment of ${money(current.amountCents)} did not go through`, "The client's bank returned it. They can try again from their project page.");
  }
  return status;
}

export async function confirmClientPayment(companyId: number, clientId: number, sessionId: string): Promise<string | null> {
  const [payment] = await db
    .select({ id: clientPaymentsTable.id })
    .from(clientPaymentsTable)
    .where(and(
      eq(clientPaymentsTable.stripeSessionId, sessionId),
      eq(clientPaymentsTable.companyId, companyId),
      eq(clientPaymentsTable.clientId, clientId),
    ));
  const { stripeAccountId } = await getCompanyProfile(companyId);
  if (!payment || !stripeAccountId) return null;
  const session = await stripe().checkout.sessions.retrieve(sessionId, {}, { stripeAccount: stripeAccountId });
  return recordSession(session, stripeAccountId);
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function applyPayment(tx: Tx, p: ClientPayment): Promise<void> {
  const amount = (p.amountCents / 100).toFixed(2);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  if (p.kind === "deposit" && p.jobId) {
    await tx.insert(jobDepositsTable).values({
      companyId: p.companyId,
      jobId: p.jobId,
      amount,
      receivedDate: today,
      note: "Paid online (Stripe)",
    });
    // The contract's deposit is met, whatever share of the total that is.
    await tx
      .update(jobsTable)
      .set({ depositPaidOverride: true, updatedAt: new Date() })
      .where(and(eq(jobsTable.id, p.jobId), eq(jobsTable.companyId, p.companyId)));
    return;
  }
  if (p.kind === "invoice" && p.invoiceId) {
    const [invoice] = await tx
      .select()
      .from(invoicesTable)
      .where(and(eq(invoicesTable.id, p.invoiceId), eq(invoicesTable.companyId, p.companyId)))
      .for("update");
    if (!invoice) return;
    const paid = Number(invoice.amountPaid) + p.amountCents / 100;
    // This payment is already marked paid in this transaction, so "owed"
    // counts it along with any deposit on the job.
    const settled = (await invoiceOwedCents({ ...invoice, amountPaid: paid.toFixed(2) }, tx)) === 0;
    const balance = settled ? 0 : Math.max(0, Number(invoice.total) - paid);
    const milestones = Array.isArray(invoice.paymentMilestones)
      ? (invoice.paymentMilestones as Record<string, unknown>[]).map((m, i) =>
          i === p.milestoneIndex ? { ...m, paid: true, paidAt: new Date().toISOString() } : m)
      : [];
    await tx
      .update(invoicesTable)
      .set({
        amountPaid: settled ? invoice.total : paid.toFixed(2),
        balance: balance.toFixed(2),
        status: settled ? "paid" : "partial",
        ...(settled ? { paidDate: today } : {}),
        paymentMilestones: milestones,
        updatedAt: new Date(),
      })
      .where(eq(invoicesTable.id, invoice.id));
  }
}

async function notify(p: ClientPayment, title: string, message: string): Promise<void> {
  try {
    await db.insert(notificationsTable).values({
      companyId: p.companyId,
      type: "client_payment",
      title,
      message,
      relatedType: "client",
      relatedId: p.clientId,
    });
  } catch (err) {
    console.error("[connect] Could not add payment notification:", err);
  }
}

async function afterPaid(p: ClientPayment): Promise<void> {
  const [client] = await db
    .select({ firstName: clientsTable.firstName, lastName: clientsTable.lastName })
    .from(clientsTable)
    .where(and(eq(clientsTable.id, p.clientId), eq(clientsTable.companyId, p.companyId)));
  const name = client ? `${client.firstName} ${client.lastName}`.trim() : "A client";
  await notify(p, `${name} paid ${money(p.amountCents)}`, p.kind === "deposit" ? "Deposit received through Stripe." : "Invoice payment received through Stripe.");
  if (p.kind !== "invoice" || !p.invoiceId) return;
  try {
    const [invoice] = await db
      .select()
      .from(invoicesTable)
      .where(and(eq(invoicesTable.id, p.invoiceId), eq(invoicesTable.companyId, p.companyId)));
    if (invoice?.status !== "paid") return;
    const { settleInvoiceFollowUps } = await import("../routes/invoices");
    await settleInvoiceFollowUps(invoice, p.companyId);
  } catch (err) {
    console.error("[connect] Invoice follow-up failed:", err);
  }
}

/** Events from contractors' accounts (the "Connected accounts" webhook). */
export async function handleConnectEvent(event: Stripe.Event): Promise<void> {
  const accountId = event.account;
  if (!accountId) return;
  switch (event.type) {
    case "account.updated":
      await saveAccountState(accountId, event.data.object as Stripe.Account);
      break;
    case "account.application.deauthorized":
      await db
        .update(companyProfilesTable)
        .set({ stripeAccountId: null, stripeChargesEnabled: false, stripePayoutsEnabled: false, stripeDetailsSubmitted: false, updatedAt: new Date() })
        .where(eq(companyProfilesTable.stripeAccountId, accountId));
      break;
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.expired":
      await recordSession(event.data.object as Stripe.Checkout.Session, accountId);
      break;
    case "checkout.session.async_payment_failed":
      await recordSession(event.data.object as Stripe.Checkout.Session, accountId, true);
      break;
    case "charge.refunded":
    case "charge.dispute.created": {
      const object = event.data.object as Stripe.Charge | Stripe.Dispute;
      const [owner] = await db
        .select({ companyId: companyProfilesTable.companyId })
        .from(companyProfilesTable)
        .where(eq(companyProfilesTable.stripeAccountId, accountId));
      if (!owner) break;
      const refunded = event.type === "charge.refunded";
      const cents = refunded ? (object as Stripe.Charge).amount_refunded : object.amount;
      await db.insert(notificationsTable).values({
        companyId: owner.companyId,
        type: "client_payment",
        title: refunded ? `Refund of ${money(cents)} sent` : `A client disputed a ${money(cents)} payment`,
        message: refunded
          ? "Update the deposit or invoice here to match. Refunds are not subtracted automatically."
          : "Open your Stripe dashboard to respond before the deadline.",
      });
      break;
    }
    default:
      break;
  }
}
