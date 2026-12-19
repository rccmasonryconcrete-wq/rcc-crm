import crypto from "node:crypto";
import { db, clientsTable, companiesTable, invoicesTable, qboConnectionsTable, qboLinksTable } from "@workspace/db";
import { and, asc, eq, gte, inArray, isNotNull } from "drizzle-orm";
import { companyHasAccess } from "./billing";
import { invoiceOwedCents } from "./connect";
import { decryptToken, encryptToken } from "./marketingCrypto";

// One-way copy to QuickBooks Online: customers, invoices and the money
// received on them. Nothing in QuickBooks is ever read back over CRM records.
//
// Settings (host environment variables), from the app's page on
// developer.intuit.com:
//   QBO_CLIENT_ID, QBO_CLIENT_SECRET
//   QBO_ENVIRONMENT   "production" for real companies; anything else = sandbox

const AUTH_URL = "https://appcenter.intuit.com/connect/oauth2";
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
const MINOR_VERSION = "75";
const STATE_LIFE_MS = 15 * 60_000;

const apiBase = () => (process.env.QBO_ENVIRONMENT === "production" ? "https://quickbooks.api.intuit.com" : "https://sandbox-quickbooks.api.intuit.com");
export const quickbooksAvailable = () => !!(process.env.QBO_CLIENT_ID && process.env.QBO_CLIENT_SECRET);
const basicAuth = () => `Basic ${Buffer.from(`${process.env.QBO_CLIENT_ID}:${process.env.QBO_CLIENT_SECRET}`).toString("base64")}`;
const hash = (v: unknown) => crypto.createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex");

class ReconnectNeeded extends Error {}
class QboError extends Error {
  constructor(message: string, readonly code: string | null) { super(message); }
}

type Connection = typeof qboConnectionsTable.$inferSelect;

async function getConnection(companyId: number): Promise<Connection | null> {
  const [row] = await db.select().from(qboConnectionsTable).where(eq(qboConnectionsTable.companyId, companyId));
  return row ?? null;
}

// ── Connecting ──────────────────────────────────────────────────────────────

export async function quickbooksAuthUrl(companyId: number, redirectUri: string): Promise<string> {
  const state = crypto.randomBytes(24).toString("base64url");
  const values = { oauthState: hash(state), oauthStateAt: new Date() };
  await db.insert(qboConnectionsTable).values({ companyId, ...values }).onConflictDoUpdate({ target: qboConnectionsTable.companyId, set: values });
  return `${AUTH_URL}?${new URLSearchParams({
    client_id: process.env.QBO_CLIENT_ID!, response_type: "code", scope: "com.intuit.quickbooks.accounting", redirect_uri: redirectUri, state,
  })}`;
}

type Tokens = { access_token: string; refresh_token: string; expires_in: number };

async function requestTokens(params: Record<string, string>): Promise<Tokens> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Authorization: basicAuth(), "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<Tokens> & { error?: string };
  if (body.error === "invalid_grant") throw new ReconnectNeeded("QuickBooks needs you to connect again.");
  if (!res.ok || !body.access_token || !body.refresh_token) throw new Error(`QuickBooks sign-in failed (${res.status})`);
  return body as Tokens;
}

const tokenValues = (t: Tokens) => ({
  accessToken: encryptToken(t.access_token),
  refreshToken: encryptToken(t.refresh_token),
  accessExpiresAt: new Date(Date.now() + t.expires_in * 1000),
  needsReconnect: false,
});

export async function finishQuickbooksConnect(companyId: number, query: { code: string; state: string; realmId: string }, redirectUri: string): Promise<void> {
  // The state was made for this company minutes ago and works once.
  const [claimed] = await db
    .update(qboConnectionsTable)
    .set({ oauthState: null, oauthStateAt: null })
    .where(and(eq(qboConnectionsTable.companyId, companyId), eq(qboConnectionsTable.oauthState, hash(query.state)), gte(qboConnectionsTable.oauthStateAt, new Date(Date.now() - STATE_LIFE_MS))))
    .returning();
  if (!claimed || !/^\d{1,30}$/.test(query.realmId)) throw new Error("That QuickBooks link expired. Please try again.");
  const tokens = await requestTokens({ grant_type: "authorization_code", code: query.code, redirect_uri: redirectUri });
  const sameBooks = claimed.realmId === query.realmId;
  await db.transaction(async (tx) => {
    await tx.update(qboConnectionsTable).set({
      ...tokenValues(tokens),
      realmId: query.realmId,
      ...(sameBooks ? {} : { syncFrom: new Date(), itemId: null, lastSyncAt: null, qboCompanyName: null }),
    }).where(eq(qboConnectionsTable.companyId, companyId));
    // A different set of books: earlier record numbers mean nothing there.
    if (!sameBooks) await tx.delete(qboLinksTable).where(eq(qboLinksTable.companyId, companyId));
  });
  try {
    const info = await api<{ CompanyInfo?: { CompanyName?: string } }>(companyId, "GET", `companyinfo/${query.realmId}`);
    await db.update(qboConnectionsTable).set({ qboCompanyName: info.CompanyInfo?.CompanyName ?? null }).where(eq(qboConnectionsTable.companyId, companyId));
  } catch (err) {
    console.error("[quickbooks] Could not read the company name:", err);
  }
}

export async function disconnectQuickbooks(companyId: number): Promise<void> {
  const c = await getConnection(companyId);
  if (c?.refreshToken) {
    await fetch(REVOKE_URL, {
      method: "POST",
      headers: { Authorization: basicAuth(), "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ token: decryptToken(c.refreshToken) }),
      signal: AbortSignal.timeout(10_000),
    }).catch((err) => console.error("[quickbooks] Revoke failed:", err));
  }
  // The record of what was copied stays, so connecting the same books again
  // carries on instead of copying everything twice.
  await db.update(qboConnectionsTable).set({ accessToken: null, refreshToken: null, accessExpiresAt: null, needsReconnect: false }).where(eq(qboConnectionsTable.companyId, companyId));
}

// ── Talking to QuickBooks ───────────────────────────────────────────────────

/** A working access token. QuickBooks replaces the refresh token as it is used, so only one refresh may run at a time. */
async function accessToken(companyId: number): Promise<{ token: string; realmId: string }> {
  const result = await db.transaction(async (tx) => {
    const [c] = await tx.select().from(qboConnectionsTable).where(eq(qboConnectionsTable.companyId, companyId)).for("update");
    if (!c?.refreshToken || !c.accessToken || !c.realmId || c.needsReconnect) return null;
    if (c.accessExpiresAt && c.accessExpiresAt.getTime() > Date.now() + 120_000) return { token: decryptToken(c.accessToken), realmId: c.realmId };
    try {
      const tokens = await requestTokens({ grant_type: "refresh_token", refresh_token: decryptToken(c.refreshToken) });
      await tx.update(qboConnectionsTable).set(tokenValues(tokens)).where(eq(qboConnectionsTable.companyId, companyId));
      return { token: tokens.access_token, realmId: c.realmId };
    } catch (err) {
      if (!(err instanceof ReconnectNeeded)) throw err;
      await tx.update(qboConnectionsTable).set({ needsReconnect: true }).where(eq(qboConnectionsTable.companyId, companyId));
      return null;
    }
  });
  if (!result) throw new ReconnectNeeded("QuickBooks needs you to connect again.");
  return result;
}

async function api<T>(companyId: number, method: "GET" | "POST", path: string, body?: unknown, requestId?: string): Promise<T> {
  const { token, realmId } = await accessToken(companyId);
  const url = new URL(`${apiBase()}/v3/company/${realmId}/${path}`);
  url.searchParams.set("minorversion", MINOR_VERSION);
  // QuickBooks answers a repeated request id with the first result, so a
  // retry after a lost reply can't create a second invoice or payment.
  if (requestId) url.searchParams.set("requestid", requestId);
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await res.json().catch(() => ({}))) as T & { Fault?: { Error?: { Message?: string; Detail?: string; code?: string }[] } };
  if (res.status === 401) throw new Error("QuickBooks didn't accept the sign-in. We'll try again.");
  if (!res.ok || data.Fault) {
    const e = data.Fault?.Error?.[0];
    throw new QboError((e?.Detail || e?.Message || `QuickBooks error ${res.status}`).slice(0, 300), e?.code ?? null);
  }
  return data;
}

const quoted = (v: string) => `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
async function query<T>(companyId: number, entity: string, where: string): Promise<T | null> {
  const q = `select * from ${entity} where ${where} maxresults 1`;
  const data = await api<{ QueryResponse?: Record<string, T[]> }>(companyId, "GET", `query?query=${encodeURIComponent(q)}`);
  return data.QueryResponse?.[entity]?.[0] ?? null;
}

// ── Copying ─────────────────────────────────────────────────────────────────

async function link(companyId: number, kind: "customer" | "invoice", localId: number) {
  const [row] = await db.select().from(qboLinksTable).where(and(eq(qboLinksTable.companyId, companyId), eq(qboLinksTable.kind, kind), eq(qboLinksTable.localId, localId)));
  return row ?? null;
}
async function saveLink(companyId: number, kind: "customer" | "invoice", localId: number, values: { qboId?: string; contentHash?: string; paidCents?: number; error?: string | null }) {
  const set = { ...values, updatedAt: new Date() };
  await db.insert(qboLinksTable).values({ companyId, kind, localId, ...set })
    .onConflictDoUpdate({ target: [qboLinksTable.companyId, qboLinksTable.kind, qboLinksTable.localId], set });
}

async function ensureCustomer(companyId: number, clientId: number): Promise<string> {
  const known = await link(companyId, "customer", clientId);
  if (known?.qboId) return known.qboId;
  const [c] = await db.select().from(clientsTable).where(and(eq(clientsTable.id, clientId), eq(clientsTable.companyId, companyId)));
  if (!c) throw new Error("The client on this invoice no longer exists.");
  const clean = (v: string) => v.replace(/[:\t\r\n]+/g, " ").trim();
  const email = c.email?.trim() || null;
  let name = clean(`${c.firstName} ${c.lastName}`).slice(0, 90) || `Client ${c.id}`;
  type Customer = { Id: string; PrimaryEmailAddr?: { Address?: string } };
  const existing = await query<Customer>(companyId, "Customer", `DisplayName = ${quoted(name)}`);
  if (existing) {
    const theirs = existing.PrimaryEmailAddr?.Address?.trim().toLowerCase();
    // Same name and nothing that says otherwise: the same customer.
    if (!theirs || !email || theirs === email.toLowerCase()) {
      await saveLink(companyId, "customer", clientId, { qboId: existing.Id });
      return existing.Id;
    }
    name = `${name} (${c.id})`;
  }
  const { Customer } = await api<{ Customer: Customer }>(companyId, "POST", "customer", {
    DisplayName: name,
    GivenName: clean(c.firstName).slice(0, 100),
    FamilyName: clean(c.lastName).slice(0, 100),
    ...(email ? { PrimaryEmailAddr: { Address: email } } : {}),
    ...(c.phone?.trim() ? { PrimaryPhone: { FreeFormNumber: c.phone.trim().slice(0, 30) } } : {}),
    ...(c.address?.trim() ? { BillAddr: { Line1: c.address.trim().slice(0, 500), City: c.city ?? undefined, CountrySubDivisionCode: c.state ?? undefined, PostalCode: c.zip ?? undefined } } : {}),
  }, `crm-customer-${companyId}-${clientId}`);
  await saveLink(companyId, "customer", clientId, { qboId: Customer.Id });
  return Customer.Id;
}

/** QuickBooks needs every invoice line to point at a product or service. */
async function ensureItem(companyId: number): Promise<string> {
  const c = await getConnection(companyId);
  if (c?.itemId) return c.itemId;
  const NAME = "Contracting services";
  let item = await query<{ Id: string }>(companyId, "Item", `Name = ${quoted(NAME)}`);
  if (!item) {
    const account = await query<{ Id: string }>(companyId, "Account", "AccountType = 'Income' and Active = true");
    if (!account) throw new Error("Add an income account in QuickBooks first.");
    item = (await api<{ Item: { Id: string } }>(companyId, "POST", "item", { Name: NAME, Type: "Service", IncomeAccountRef: { value: account.Id } }, `crm-item-${companyId}-${account.Id}`)).Item;
  }
  await db.update(qboConnectionsTable).set({ itemId: item.Id }).where(eq(qboConnectionsTable.companyId, companyId));
  return item.Id;
}

type Invoice = typeof invoicesTable.$inferSelect;
const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);

export function invoiceLines(inv: Pick<Invoice, "title" | "subtotal" | "lineItems">, itemId: string) {
  const items = (Array.isArray(inv.lineItems) ? inv.lineItems : []) as { description?: string; total?: number }[];
  let lines = items.map((l) => ({ text: String(l.description || inv.title), cents: cents(l.total) })).filter((l) => l.cents !== 0);
  // If the lines don't add up to the invoice, one honest line beats several wrong ones.
  if (lines.reduce((n, l) => n + l.cents, 0) !== cents(inv.subtotal)) lines = [{ text: inv.title, cents: cents(inv.subtotal) }];
  return lines.map((l) => ({
    DetailType: "SalesItemLineDetail", Amount: l.cents / 100, Description: l.text.slice(0, 4000), SalesItemLineDetail: { ItemRef: { value: itemId } },
  }));
}

async function copyInvoice(companyId: number, inv: Invoice): Promise<void> {
  const known = await link(companyId, "invoice", inv.id);
  const customerId = await ensureCustomer(companyId, inv.clientId);
  const itemId = await ensureItem(companyId);
  const body = {
    CustomerRef: { value: customerId },
    Line: invoiceLines(inv, itemId),
    TxnDate: inv.createdAt.toISOString().slice(0, 10),
    ...(inv.dueDate && /^\d{4}-\d{2}-\d{2}/.test(inv.dueDate) ? { DueDate: inv.dueDate.slice(0, 10) } : {}),
    ...(cents(inv.taxAmount) > 0 ? { TxnTaxDetail: { TotalTax: cents(inv.taxAmount) / 100 } } : {}),
    PrivateNote: `From the CRM, invoice ${inv.invoiceNumber}`,
  };
  const contentHash = hash(body);
  let qboId = known?.qboId ?? null;
  let note: string | null = known?.error ?? null;

  if (!qboId || known?.contentHash !== contentHash) {
    type Saved = { Invoice: { Id: string; SyncToken: string; TotalAmt?: number } };
    let saved: Saved;
    if (qboId) {
      const { Invoice: current } = await api<Saved>(companyId, "GET", `invoice/${qboId}`);
      saved = await api<Saved>(companyId, "POST", "invoice", { ...body, Id: qboId, SyncToken: current.SyncToken, sparse: true });
    } else {
      const requestId = `crm-invoice-${companyId}-${inv.id}`;
      try {
        saved = await api<Saved>(companyId, "POST", "invoice", { ...body, DocNumber: inv.invoiceNumber.slice(0, 21) }, requestId);
      } catch (err) {
        // Number already used in their books: let QuickBooks number it.
        if (!(err instanceof QboError) || err.code !== "6140") throw err;
        saved = await api<Saved>(companyId, "POST", "invoice", body, `${requestId}-b`);
      }
    }
    qboId = saved.Invoice.Id;
    // QuickBooks can work out sales tax its own way. Say so rather than hide it.
    note = saved.Invoice.TotalAmt != null && cents(saved.Invoice.TotalAmt) !== cents(inv.total)
      ? `QuickBooks shows $${saved.Invoice.TotalAmt.toFixed(2)} and the CRM shows $${Number(inv.total).toFixed(2)}. Check the sales tax in QuickBooks.`
      : null;
    await saveLink(companyId, "invoice", inv.id, { qboId, contentHash, error: note });
  }

  // Money received so far, deposits included, as payments on the invoice.
  const received = inv.status === "paid" ? cents(inv.total) : cents(inv.total) - (await invoiceOwedCents(inv));
  const already = known?.paidCents ?? 0;
  if (received > already) {
    await api(companyId, "POST", "payment", {
      CustomerRef: { value: customerId },
      TotalAmt: (received - already) / 100,
      TxnDate: inv.updatedAt.toISOString().slice(0, 10),
      Line: [{ Amount: (received - already) / 100, LinkedTxn: [{ TxnId: qboId, TxnType: "Invoice" }] }],
      PrivateNote: `From the CRM, invoice ${inv.invoiceNumber}`,
    }, `crm-pay-${companyId}-${inv.id}-${already}-${received}`);
    await saveLink(companyId, "invoice", inv.id, { paidCents: received, error: note });
  } else if (received < already) {
    await saveLink(companyId, "invoice", inv.id, { error: "Less is marked paid here than in QuickBooks. Remove the extra payment in QuickBooks." });
  }
}

const running = new Set<number>();

export async function syncQuickbooks(companyId: number): Promise<{ copied: number; failed: number }> {
  if (running.has(companyId)) return { copied: 0, failed: 0 };
  running.add(companyId);
  try {
    const c = await getConnection(companyId);
    if (!c?.refreshToken || !c.syncFrom) return { copied: 0, failed: 0 };
    const invoices = await db
      .select()
      .from(invoicesTable)
      .where(and(eq(invoicesTable.companyId, companyId), gte(invoicesTable.createdAt, c.syncFrom), inArray(invoicesTable.status, ["sent", "partial", "paid", "overdue"])))
      .orderBy(asc(invoicesTable.id));
    let copied = 0;
    let failed = 0;
    for (const inv of invoices) {
      try {
        await copyInvoice(companyId, inv);
        copied += 1;
      } catch (err) {
        if (err instanceof ReconnectNeeded) throw err;
        failed += 1;
        console.error(`[quickbooks] Company ${companyId}, invoice ${inv.id}:`, err);
        await saveLink(companyId, "invoice", inv.id, {
          error: (err as Error).message.slice(0, 300),
          // Send it again in full next time, which also clears this message.
          contentHash: "",
        });
      }
    }
    await db.update(qboConnectionsTable).set({ lastSyncAt: new Date() }).where(eq(qboConnectionsTable.companyId, companyId));
    return { copied, failed };
  } finally {
    running.delete(companyId);
  }
}

export async function syncAllQuickbooks(): Promise<void> {
  if (!quickbooksAvailable()) return;
  const rows = await db
    .select({ company: companiesTable })
    .from(qboConnectionsTable)
    .innerJoin(companiesTable, eq(companiesTable.id, qboConnectionsTable.companyId))
    .where(and(isNotNull(qboConnectionsTable.refreshToken), eq(qboConnectionsTable.needsReconnect, false)));
  for (const { company } of rows) {
    if (!companyHasAccess(company)) continue;
    await syncQuickbooks(company.id).catch((err) => console.error(`[quickbooks] Company ${company.id}:`, err));
  }
}

export async function quickbooksStatus(companyId: number) {
  const c = await getConnection(companyId);
  const links = await db
    .select({ id: qboLinksTable.localId, error: qboLinksTable.error, qboId: qboLinksTable.qboId, number: invoicesTable.invoiceNumber })
    .from(qboLinksTable)
    .innerJoin(invoicesTable, and(eq(invoicesTable.id, qboLinksTable.localId), eq(invoicesTable.companyId, qboLinksTable.companyId)))
    .where(and(eq(qboLinksTable.companyId, companyId), eq(qboLinksTable.kind, "invoice")));
  return {
    available: quickbooksAvailable(),
    connected: !!c?.refreshToken && !c.needsReconnect,
    needsReconnect: !!c?.needsReconnect,
    companyName: c?.qboCompanyName ?? null,
    lastSyncAt: c?.lastSyncAt ?? null,
    invoicesCopied: links.filter((l) => l.qboId).length,
    problems: links.filter((l) => l.error).slice(0, 20).map((l) => ({ invoiceNumber: l.number, message: l.error! })),
  };
}
