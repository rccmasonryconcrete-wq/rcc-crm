// Runs against a real Postgres (DATABASE_URL). Email, the AI and QuickBooks
// are stand-ins.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";
import sharp from "sharp";
import { and, eq, inArray } from "drizzle-orm";

const real = !!process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("test:test@");
const mail = vi.hoisted(() => ({ send: vi.fn(async (_m: { to: string; subject: string; html: string }) => undefined) }));
vi.mock("../lib/outlookClient", () => ({ sendOutlookEmail: mail.send }));
const ai = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: ai.create }; } }));

import {
  db, clientsTable, companiesTable, companyProfilesTable, crewVisitsTable, estimateCountersTable, invoiceCountersTable, invoicesTable, jobDepositsTable, jobPicturesTable, jobsTable,
  leadAssignmentsTable, leadsTable, notificationsTable, pmMessagesTable, pmQuestionsTable, qboConnectionsTable, qboLinksTable, workersTable,
} from "@workspace/db";
import { syncQuickbooks } from "../lib/quickbooks";
import crewVisitsRouter from "./crew-visits";
import { intakePublicRouter } from "./intake";
import { projectManagerRouter } from "./project-manager";
import quickbooksRouter from "./quickbooks";

let a = 0;
let b = 0;
let n = 0;
let jpg: Buffer;

function app(companyId: number | null): Express {
  const x = express();
  x.use(express.json());
  x.use((req, _res, next) => { if (companyId) (req as any).user = { id: "u1", companyId }; next(); });
  x.use("/api", crewVisitsRouter);
  x.use(intakePublicRouter, projectManagerRouter, quickbooksRouter);
  return x;
}
async function worker(companyId: number, name: string) {
  const [w] = await db.insert(workersTable).values({ companyId, name, email: `w${++n}-${Date.now()}@x.test`, token: `tok-${n}-${Date.now()}`, status: "active" }).returning();
  return w!;
}
async function job(companyId: number, crew: { id: number }[]) {
  const [c] = await db.insert(clientsTable).values({ companyId, firstName: "Ann", lastName: `Lee${++n}`, email: `ann${n}@x.test`, portalToken: `p${n}-${Date.now()}` }).returning();
  const [l] = await db.insert(leadsTable).values({ companyId, firstName: "Ann", lastName: `Lee${n}`, stage: "scheduled", convertedToClientId: c!.id }).returning();
  const [j] = await db.insert(jobsTable).values({ companyId, clientId: c!.id, title: "Patio", status: "in_progress", totalValue: "4000" }).returning();
  for (const w of crew) await db.insert(leadAssignmentsTable).values({ companyId, leadId: l!.id, workerId: w.id, isPrimary: false });
  return { client: c!, lead: l!, job: j! };
}
const as = (w: { token: string }) => ({ Authorization: `Bearer ${w.token}` });
const path = (leadId: number, rest: string) => `/api/worker-portal/leads/${leadId}/${rest}`;
async function pictures(w: { token: string }, leadId: number, phase: string, count: number) {
  let r = request(app(null)).post(path(leadId, "visit/pictures")).set(as(w)).field("phase", phase);
  for (let i = 0; i < count; i += 1) r = r.attach("pictures", jpg, `${i}.jpg`);
  return r;
}
const reply = (input: object) => ({ content: [{ type: "tool_use", input }] });

describe.skipIf(!real)("crew job folder and QuickBooks (real database)", () => {
  beforeAll(async () => {
    process.env.PUBLIC_APP_ORIGIN = "https://crm.test";
    process.env.ANTHROPIC_API_KEY = "test";
    jpg = await sharp({ create: { width: 40, height: 30, channels: 3, background: "red" } }).jpeg().toBuffer();
    const rows = await db.insert(companiesTable).values([{ name: "Smith", email: "o@smith.test", billingExempt: true }, { name: "Other", email: "o@other.test", billingExempt: true }]).returning();
    a = rows[0]!.id;
    b = rows[1]!.id;
    await db.insert(companyProfilesTable).values({ companyId: a, pmEnabled: true, pmEnabledAt: new Date() });
  });
  beforeEach(() => { mail.send.mockClear(); ai.create.mockReset(); });
  afterAll(async () => {
    const ids = [a, b];
    for (const t of [invoiceCountersTable, estimateCountersTable, invoicesTable, jobDepositsTable, leadAssignmentsTable, leadsTable, jobsTable, notificationsTable, workersTable, clientsTable]) await db.delete(t).where(inArray(t.companyId, ids));
    await db.delete(companiesTable).where(inArray(companiesTable.id, ids));
  });

  it("walks a visit: 5 before, 5 after, coming back keeps the job, done removes it", async () => {
    const joe = await worker(a, "Joe");
    const { client, lead, job: j } = await job(a, [joe]);
    const x = app(null);
    expect((await pictures(joe, lead.id, "before", 1)).status).toBe(409);
    await Promise.all([1, 2].map(() => request(x).post(path(lead.id, "visit/start")).set(as(joe))));
    expect(await db.select().from(crewVisitsTable).where(eq(crewVisitsTable.leadId, lead.id))).toHaveLength(1);

    const finish = (body: object) => request(x).post(path(lead.id, "visit/finish")).set(as(joe)).send(body);
    await pictures(joe, lead.id, "before", 4);
    expect((await finish({ outcome: "done" })).body.error).toBe("Add at least 5 before pictures. You have 4.");
    await pictures(joe, lead.id, "before", 1);
    expect((await finish({ outcome: "done" })).body.error).toMatch(/5 after pictures/);
    await pictures(joe, lead.id, "after", 5);
    expect((await finish({ outcome: "return", doneToday: "Poured half" })).status).toBe(400);

    ai.create.mockResolvedValueOnce(reply({ ok_to_send: true, message: "Half the patio is poured. Please keep the gate open." }));
    expect((await finish({ outcome: "return", doneToday: "Poured half, boss is cheap", needed: "Gate open" })).status).toBe(200);
    await vi.waitFor(() => expect(mail.send.mock.calls.some((m) => m[0].to === client.email)).toBe(true));
    const toClient = mail.send.mock.calls.map((m) => m[0]).find((m) => m.to === client.email)!;
    expect(toClient.html).toContain("Half the patio is poured");
    expect(toClient.html).not.toContain("cheap");
    expect(mail.send.mock.calls.map((m) => m[0]).find((m) => m.to === "o@smith.test")!.html).toContain("boss is cheap");
    const again = (await request(x).get(path(lead.id, "visit")).set(as(joe))).body;
    expect(again).toMatchObject({ visit: null, lastVisit: { needed: "Gate open" } });

    await request(x).post(path(lead.id, "visit/start")).set(as(joe));
    await pictures(joe, lead.id, "before", 5);
    await pictures(joe, lead.id, "after", 5);
    ai.create.mockResolvedValueOnce(reply({ ok_to_send: false }));
    const both = await Promise.all([finish({ outcome: "done", doneToday: "Cracked a window" }), finish({ outcome: "done" })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await request(x).get(path(lead.id, "visit")).set(as(joe))).status).toBe(404);
    expect((await db.select().from(invoicesTable).where(eq(invoicesTable.clientId, client.id)))).toHaveLength(1);
    expect((await db.select().from(jobsTable).where(eq(jobsTable.id, j.id)))[0]!.status).toBe("completed");
    // Not fit for the client: the contractor is asked instead.
    await vi.waitFor(async () => {
      const q = await db.select().from(pmQuestionsTable).where(eq(pmQuestionsTable.clientId, client.id));
      expect(q[0]?.question).toContain("Cracked a window");
    });
    expect(await db.select().from(pmMessagesTable).where(eq(pmMessagesTable.clientId, client.id))).toHaveLength(1);
  });

  it("keeps other crew, other companies and unsigned links out", async () => {
    const joe = await worker(a, "Joe");
    const sam = await worker(a, "Sam");
    const eve = await worker(b, "Eve");
    const { client, lead } = await job(a, [joe]);
    const x = app(null);
    for (const w of [sam, eve]) {
      expect((await request(x).get(path(lead.id, "visit")).set(as(w))).status).toBe(404);
      expect((await request(x).post(path(lead.id, "comments")).set(as(w)).send({ comment: "hi" })).status).toBe(404);
    }
    expect((await request(x).get(path(lead.id, "visit"))).status).toBe(401);
    expect((await request(app(a)).post(`/project-manager/clients/${client.id}/pictures`).attach("pictures", jpg, "a.jpg")).body.saved).toBe(1);
    expect((await request(app(b)).get(`/project-manager/clients/${client.id}/site`)).status).toBe(404);
    const [pic] = (await request(x).get(path(lead.id, "visit")).set(as(joe))).body.jobPictures;
    const ok = await request(x).get(pic.url);
    expect(ok.status).toBe(200);
    expect(ok.headers["content-type"]).toBe("image/jpeg");
    expect((await request(x).get(pic.url.replace(/job-pictures\/\d+/, "job-pictures/1"))).status).toBe(403);
    expect((await request(x).get(`/api/job-pictures/${pic.id}`)).status).toBe(403);
  });

  it("sends a comment to the contractor without bothering the client over nothing", async () => {
    const joe = await worker(a, "Joe");
    const { client, lead } = await job(a, [joe]);
    ai.create.mockResolvedValueOnce(reply({ ok_to_send: false }));
    expect((await request(app(null)).post(path(lead.id, "comments")).set(as(joe)).send({ comment: "Where is the key?" })).status).toBe(201);
    await vi.waitFor(() => expect(mail.send.mock.calls.some((m) => m[0].html.includes("Where is the key?"))).toBe(true));
    await new Promise((r) => setTimeout(r, 100));
    expect(mail.send.mock.calls.some((m) => m[0].to === client.email)).toBe(false);
    expect(await db.select().from(pmQuestionsTable).where(eq(pmQuestionsTable.clientId, client.id))).toHaveLength(0);
    const site = (await request(app(a)).get(`/project-manager/clients/${client.id}/site`)).body;
    expect(site.notes[0]).toMatchObject({ crew: "Joe", content: "Where is the key?" });
  });

  it("copies customers, invoices and payments to QuickBooks exactly once", async () => {
    process.env.QBO_CLIENT_ID = "id";
    process.env.QBO_CLIENT_SECRET = "secret";
    const posts: { entity: string; body: any; requestid: string | null; auth: string }[] = [];
    let refreshes = 0;
    let failNext: string | null = null;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      if (url.pathname.endsWith("/tokens/bearer")) {
        const p = new URLSearchParams(String(init!.body));
        if (p.get("grant_type") === "refresh_token") refreshes += 1;
        if (p.get("refresh_token") === "dead") return json({ error: "invalid_grant" }, 400);
        return json({ access_token: `at${refreshes}`, refresh_token: `rt${refreshes}`, expires_in: 3600 });
      }
      const entity = url.pathname.split("/")[4]!;
      if (entity === "query") {
        const q = url.searchParams.get("query")!;
        return json({ QueryResponse: q.includes("Account") ? { Account: [{ Id: "79" }] } : {} });
      }
      if (entity === "companyinfo") return json({ CompanyInfo: { CompanyName: "Smith Books" } });
      if (init?.method !== "POST") return json({ Invoice: { Id: "500", SyncToken: "3" } });
      const body = JSON.parse(String(init.body));
      posts.push({ entity, body, requestid: url.searchParams.get("requestid"), auth: new Headers(init.headers).get("authorization")! });
      if (failNext === entity) { failNext = null; return json({ Fault: { Error: [{ Message: "Busy", code: "10000" }] } }, 500); }
      const total = (body.Line ?? []).reduce((s: number, l: any) => s + l.Amount, 0);
      return json({ customer: { Customer: { Id: "58" } }, item: { Item: { Id: "9" } }, invoice: { Invoice: { Id: "500", SyncToken: "0", TotalAmt: total } }, payment: { Payment: { Id: "1" } } }[entity]);
    }));
    try {
      const connect = async () => new URL((await request(app(a)).post("/quickbooks/connect")).body.url).searchParams.get("state")!;
      const state = await connect();
      const back = (co: number, s: string) => request(app(co)).get("/quickbooks/callback").query({ code: "c", state: s, realmId: "123" });
      expect((await back(b, state)).headers.location).toContain("failed"); // someone else's session
      expect((await back(a, state)).headers.location).toContain("connected");
      expect((await back(a, state)).headers.location).toContain("failed"); // used once
      const [conn] = await db.select().from(qboConnectionsTable).where(eq(qboConnectionsTable.companyId, a));
      expect(conn!.accessToken).not.toContain("at0"); // encrypted
      expect((await request(app(a)).get("/quickbooks/status")).body).toMatchObject({ connected: true, companyName: "Smith Books" });

      const { client, job: j } = await job(a, []);
      const invoice = async (over: object) => (await db.insert(invoicesTable).values({
        companyId: a, clientId: client.id, jobId: j.id, invoiceNumber: `N${++n}`, title: "Patio", subtotal: "4000", total: "4000", balance: "4000", status: "sent",
        lineItems: [{ description: "Pour", total: 3000 }, { description: "Seal", total: 1000 }], ...over,
      }).returning())[0]!;
      const old = await invoice({ createdAt: new Date(Date.now() - 86_400_000) });
      const draft = await invoice({ status: "draft" });
      const inv = await invoice({});
      await db.insert(jobDepositsTable).values({ companyId: a, jobId: j.id, amount: "1000", receivedDate: "2026-12-18" });

      failNext = "payment";
      await syncQuickbooks(a);
      expect((await request(app(a)).get("/quickbooks/status")).body.problems).toEqual([{ invoiceNumber: inv.invoiceNumber, message: "Busy" }]);
      await syncQuickbooks(a);
      await syncQuickbooks(a);
      expect((await request(app(a)).get("/quickbooks/status")).body).toMatchObject({ problems: [], invoicesCopied: 1 });
      const of = (e: string) => posts.filter((p) => p.entity === e);
      expect(of("customer")).toHaveLength(1);
      expect(of("invoice").filter((p) => !p.body.Id)).toHaveLength(1);
      expect(of("invoice")[0]!.body.Line.map((l: any) => l.Amount)).toEqual([3000, 1000]);
      expect(new Set(of("payment").map((p) => p.requestid)).size).toBe(1); // the retry reuses its request id
      expect(of("payment").at(-1)!.body).toMatchObject({ TotalAmt: 1000, Line: [{ LinkedTxn: [{ TxnId: "500", TxnType: "Invoice" }] }] });

      await db.update(invoicesTable).set({ status: "paid", amountPaid: "4000", balance: "0" }).where(eq(invoicesTable.id, inv.id));
      await db.update(qboConnectionsTable).set({ accessExpiresAt: new Date(0) }).where(eq(qboConnectionsTable.companyId, a));
      await syncQuickbooks(a);
      expect(of("payment").at(-1)!.body.TotalAmt).toBe(3000);
      expect(refreshes).toBe(1);
      expect(posts.at(-1)!.auth).toBe("Bearer at1");
      const copied = await db.select().from(qboLinksTable).where(and(eq(qboLinksTable.companyId, a), eq(qboLinksTable.kind, "invoice")));
      expect(copied.map((l) => l.localId)).toEqual([inv.id]);
      expect([old.id, draft.id]).not.toContain(copied[0]!.localId);

      const { encryptToken } = await import("../lib/marketingCrypto");
      await db.update(qboConnectionsTable).set({ refreshToken: encryptToken("dead"), accessExpiresAt: new Date(0) }).where(eq(qboConnectionsTable.companyId, a));
      await db.update(invoicesTable).set({ title: "Patio and step", dueDate: "2027-01-15" }).where(eq(invoicesTable.id, inv.id));
      await syncQuickbooks(a).catch(() => undefined);
      expect((await request(app(a)).get("/quickbooks/status")).body).toMatchObject({ connected: false, needsReconnect: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps pictures a client sends with the request form", async () => {
    await request(app(null)).post(`/intake/${b}/submit`).field("firstName", "Cal").attach("photos", jpg, { filename: "a.jpg", contentType: "image/jpeg" });
    const saved = await db.select({ source: jobPicturesTable.source }).from(jobPicturesTable).where(eq(jobPicturesTable.companyId, b));
    expect(saved).toEqual([{ source: "client" }]);
    const { estimatesTable } = await import("@workspace/db");
    await db.delete(estimatesTable).where(eq(estimatesTable.companyId, b));
  });
});
