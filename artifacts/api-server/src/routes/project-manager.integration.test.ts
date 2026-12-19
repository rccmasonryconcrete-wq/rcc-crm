// Runs against a real Postgres (DATABASE_URL). Stripe, email and the AI are
// stand-ins; webhook signatures are checked by the real Stripe library.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import StripeReal from "stripe";

const real = !!process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("test:test@");

const mail = vi.hoisted(() => ({ send: vi.fn(async (_m: { to: string; subject: string; html: string; companyId?: number }) => undefined) }));
vi.mock("../lib/outlookClient", () => ({ sendOutlookEmail: mail.send }));

const ai = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: ai.create }; } }));

const fake = vi.hoisted(() => ({
  sessions: new Map<string, Record<string, unknown>>(),
  created: [] as { params: Record<string, any>; account: string }[],
  raw: [] as { path: string; body: any }[],
  account: { charges_enabled: true, payouts_enabled: true, details_submitted: true },
}));
vi.mock("../lib/billing", async () => {
  const actual = await vi.importActual<typeof import("../lib/billing")>("../lib/billing");
  return {
    ...actual,
    stripe: () => ({
      webhooks: new StripeReal("sk_test_x").webhooks,
      rawRequest: async (_m: string, path: string, body: unknown) => {
        fake.raw.push({ path, body });
        return path.endsWith("accounts") ? { id: "acct_A" } : { url: "https://connect.stripe.test/go" };
      },
      accounts: { retrieve: async () => fake.account },
      checkout: {
        sessions: {
          create: async (params: Record<string, any>, opts: { stripeAccount: string }) => {
            const id = `cs_${fake.sessions.size + 1}_${Date.now()}`;
            const session = { id, url: `https://pay.stripe.test/${id}`, status: "open", payment_status: "unpaid", amount_total: params.line_items[0].price_data.unit_amount };
            fake.sessions.set(id, session);
            fake.created.push({ params, account: opts.stripeAccount });
            return session;
          },
          retrieve: async (id: string) => fake.sessions.get(id),
          expire: async (id: string) => { fake.sessions.get(id)!.status = "expired"; },
        },
      },
    }),
  };
});

import {
  db, clientPaymentsTable, clientsTable, companiesTable, companyProfilesTable, estimatesTable, invoicesTable, jobDepositsTable,
  jobsTable, pmKnowledgeTable, pmMessagesTable, pmQuestionsTable,
} from "@workspace/db";
import { runProjectManagerFor } from "../lib/projectManager";
import { connectWebhookHandler } from "./billing";
import connectRouter from "./connect";
import { intakePublicRouter } from "./intake";
import onboardingRouter from "./onboarding";
import portalRouter from "./portal";
import { projectManagerPublicRouter, projectManagerRouter } from "./project-manager";

const DAY = 86_400_000;
const TODAY = "2026-12-18";
let a = 0;
let b = 0;

function app(companyId: number | null, worker = false): Express {
  const x = express();
  x.post("/hook", express.raw({ type: "application/json" }), connectWebhookHandler);
  x.use(express.json());
  x.use((req, _res, next) => {
    if (companyId) (req as any).user = { id: worker ? "worker:1" : "u1", companyId, isWorkerToken: worker };
    next();
  });
  x.use(portalRouter, projectManagerPublicRouter, intakePublicRouter, onboardingRouter, connectRouter, projectManagerRouter);
  return x;
}

let n = 0;
async function client(companyId: number, over: Partial<typeof clientsTable.$inferInsert> = {}) {
  n += 1;
  const [c] = await db.insert(clientsTable).values({ companyId, firstName: "Ann", lastName: `Lee${n}`, email: `ann${n}@x.test`, portalToken: `tok${n}-${Date.now()}`, ...over }).returning();
  return c!;
}
async function signedJob(companyId: number, clientId: number, percent = 50) {
  await db.insert(estimatesTable).values({
    companyId, clientId, estimateNumber: `E${++n}`, title: "Patio", status: "published", total: "4000",
    notes: JSON.stringify({ _quoteData: true, clientSignature: "data:x", deposits: { scheduling: percent, commencement: 25, completion: 25 } }),
  });
  const [j] = await db.insert(jobsTable).values({ companyId, clientId, title: "Patio", status: "scheduled", totalValue: "4000" }).returning();
  return j!;
}
const connect = (companyId: number, accountId: string) =>
  db.insert(companyProfilesTable).values({ companyId, stripeAccountId: accountId, stripeChargesEnabled: true, pmEnabled: true, pmEnabledAt: new Date(Date.now() - 30 * DAY) })
    .onConflictDoUpdate({ target: companyProfilesTable.companyId, set: { stripeAccountId: accountId, stripeChargesEnabled: true, pmEnabled: true, pmEnabledAt: new Date(Date.now() - 30 * DAY) } });
const hook = (event: object) => {
  const payload = JSON.stringify(event);
  const header = new StripeReal("sk_test_x").webhooks.generateTestHeaderString({ payload, secret: "whsec_connect" });
  return request(app(null)).post("/hook").set("stripe-signature", header).set("Content-Type", "application/json").send(payload);
};

describe.skipIf(!real)("setup, payments and project manager (real database)", () => {
  beforeAll(async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_x";
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET = "whsec_connect";
    process.env.ANTHROPIC_API_KEY = "test";
    process.env.PUBLIC_APP_ORIGIN = "https://crm.test";
    const rows = await db.insert(companiesTable).values([
      { name: "Smith Masonry", email: "office@smith.test", billingExempt: true },
      { name: "Other Co", email: "office@other.test", billingExempt: true },
    ]).returning();
    a = rows[0]!.id;
    b = rows[1]!.id;
  });
  beforeEach(() => { mail.send.mockClear(); ai.create.mockReset(); fake.created.length = 0; });
  afterAll(async () => {
    const ids = [a, b];
    for (const t of [invoicesTable, jobDepositsTable, jobsTable, estimatesTable, clientsTable]) await db.delete(t).where(inArray(t.companyId, ids));
    await db.delete(companiesTable).where(inArray(companiesTable.id, ids));
  });

  it("ticks setup steps only when they are really done", async () => {
    const steps = async () => Object.fromEntries((await request(app(a)).get("/onboarding/status")).body.steps.map((s: any) => [s.key, s.done]));
    expect(await steps()).toMatchObject({ company: false, services: false, payments: false, project_manager: false });
    const saved = await request(app(a)).patch("/onboarding/profile").send({ phone: "555-1000", brandColor: "#123456", services: ["Tuckpointing"], companyId: b, billingExempt: true });
    expect(saved.status).toBe(200);
    expect(await steps()).toMatchObject({ company: true, services: true });
    const other = (await request(app(b)).get("/onboarding/profile")).body;
    expect(other.services).toEqual([]);
    expect((await request(app(a, true)).patch("/onboarding/profile").send({ phone: "1" })).status).toBe(403);
    expect((await request(app(null)).get("/onboarding/status")).status).toBe(401);
  });

  it("stores a logo in the database", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="red"/></svg>');
    expect((await request(app(a)).post("/onboarding/logo").attach("logo", svg, "l.svg")).status).toBe(200);
    expect((await request(app(a)).post("/onboarding/logo").attach("logo", Buffer.from("nope"), "l.png")).status).toBe(415);
    const { getCompanyLogo } = await import("../lib/companyLogo");
    expect((await getCompanyLogo(a)).isDefault).toBe(false);
    expect((await getCompanyLogo(b)).isDefault).toBe(true);
  });

  it("creates one Stripe account and asks Stripe for its real state", async () => {
    fake.raw.length = 0;
    expect((await request(app(a)).post("/connect/start")).body.url).toContain("connect.stripe.test");
    await request(app(a)).post("/connect/start");
    expect(fake.raw.filter((r) => r.path.endsWith("/accounts"))).toHaveLength(1);
    expect(fake.raw[0]!.body.defaults.responsibilities).toEqual({ fees_collector: "stripe", losses_collector: "stripe" });
    expect((await request(app(a)).get("/connect/status")).body.ready).toBe(false);
    expect((await request(app(a)).get("/connect/status?refresh=1")).body.ready).toBe(true);
  });

  it("takes the contract's deposit once, into the contractor's account", async () => {
    await connect(a, "acct_A");
    const c = await client(a);
    const j = await signedJob(a, c.id);
    const pay = () => request(app(null)).post(`/portal/${c.portalToken}/jobs/${j.id}/pay-deposit`);
    expect((await pay()).status).toBe(200);
    expect(fake.created[0]!.account).toBe("acct_A");
    expect(fake.created[0]!.params.line_items[0].price_data.unit_amount).toBe(200000);
    const [p] = await db.select().from(clientPaymentsTable).where(eq(clientPaymentsTable.clientId, c.id));
    const session = fake.sessions.get(p!.stripeSessionId)!;

    // Bank transfer under way: no money recorded, and no second payment.
    Object.assign(session, { status: "complete" });
    await hook({ id: `evt_${n}_1`, object: "event", type: "checkout.session.completed", account: "acct_A", data: { object: session } });
    expect((await pay()).body.error).toMatch(/already on its way/);
    expect(await db.select().from(jobDepositsTable).where(eq(jobDepositsTable.jobId, j.id))).toHaveLength(0);

    // Another contractor's account can't settle it.
    Object.assign(session, { payment_status: "paid" });
    await hook({ id: `evt_${n}_2`, object: "event", type: "checkout.session.async_payment_succeeded", account: "acct_EVIL", data: { object: session } });
    expect(await db.select().from(jobDepositsTable).where(eq(jobDepositsTable.jobId, j.id))).toHaveLength(0);

    const ok = { object: "event", type: "checkout.session.async_payment_succeeded", account: "acct_A", data: { object: session } };
    await Promise.all([
      hook({ id: `evt_${n}_3`, ...ok }), hook({ id: `evt_${n}_4`, ...ok }),
      request(app(null)).post(`/portal/${c.portalToken}/payments/confirm`).send({ sessionId: p!.stripeSessionId }),
    ]);
    const deposits = await db.select().from(jobDepositsTable).where(eq(jobDepositsTable.jobId, j.id));
    expect(deposits.map((d) => d.amount)).toEqual(["2000.00"]);
    expect((await request(app(null)).get(`/portal/${c.portalToken}/project`)).body.project.step).toBe("schedule");
    expect((await pay()).status).toBe(400);
  });

  it("rejects a webhook with a bad signature", async () => {
    const res = await request(app(null)).post("/hook").set("stripe-signature", "t=1,v1=bad").set("Content-Type", "application/json").send("{}");
    expect(res.status).toBe(400);
  });

  it("takes deposits off the final invoice when paying online", async () => {
    await connect(a, "acct_A");
    const c = await client(a);
    const j = await signedJob(a, c.id);
    await db.insert(jobDepositsTable).values({ companyId: a, jobId: j.id, amount: "2000", receivedDate: TODAY });
    await db.update(jobsTable).set({ status: "completed" }).where(eq(jobsTable.id, j.id));
    const [inv] = await db.insert(invoicesTable).values({ companyId: a, clientId: c.id, jobId: j.id, invoiceNumber: `I${++n}`, title: "Final", status: "sent", total: "4000", balance: "4000" }).returning();
    const page = (await request(app(null)).get(`/portal/${c.portalToken}/project`)).body;
    expect(page.invoiceOwed[inv!.id]).toBe(2000);
    await request(app(null)).post(`/portal/${c.portalToken}/invoices/${inv!.id}/pay`).send({});
    expect(fake.created[0]!.params.line_items[0].price_data.unit_amount).toBe(200000);
    const [p] = await db.select().from(clientPaymentsTable).where(eq(clientPaymentsTable.invoiceId, inv!.id));
    Object.assign(fake.sessions.get(p!.stripeSessionId)!, { status: "complete", payment_status: "paid" });
    await request(app(null)).post(`/portal/${c.portalToken}/payments/confirm`).send({ sessionId: p!.stripeSessionId });
    const [after] = await db.select().from(invoicesTable).where(eq(invoicesTable.id, inv!.id));
    expect(after).toMatchObject({ status: "paid", balance: "0.00", amountPaid: "4000.00" });
  });

  it("emails on a new step once, then reminds, then asks for a phone call", async () => {
    await connect(b, "acct_B");
    const c = await client(b);
    await signedJob(b, c.id);
    const toClient = () => mail.send.mock.calls.map((m) => m[0]).filter((m) => m.to === c.email);
    const start = Date.now();
    await Promise.all([runProjectManagerFor(b, TODAY, new Date(start)), runProjectManagerFor(b, TODAY, new Date(start))]);
    await runProjectManagerFor(b, TODAY, new Date(start + 60_000));
    expect(toClient()).toHaveLength(1);
    expect(toClient()[0]!.html).toContain("$2,000.00");
    expect(toClient()[0]!.html).toContain(`https://crm.test/portal/${c.portalToken}`);
    for (let d = 1; d <= 14; d += 1) await runProjectManagerFor(b, `2027-01-${String(d).padStart(2, "0")}`, new Date(start + d * DAY + 60_000));
    expect(toClient()).toHaveLength(4); // the step email and three reminders
    const asked = await db.select().from(pmQuestionsTable).where(eq(pmQuestionsTable.clientId, c.id));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.question).toMatch(/phone call/);
  });

  it("stays quiet about work that was already under way, and when paused", async () => {
    const c = await client(b);
    await signedJob(b, c.id);
    await db.update(companyProfilesTable).set({ pmEnabledAt: new Date(Date.now() + DAY) }).where(eq(companyProfilesTable.companyId, b));
    await runProjectManagerFor(b, TODAY);
    expect(mail.send.mock.calls.filter((m) => m[0].to === c.email)).toHaveLength(0);
    await db.update(companyProfilesTable).set({ pmEnabledAt: new Date(Date.now() - DAY) }).where(eq(companyProfilesTable.companyId, b));
    const p = await client(b);
    await signedJob(b, p.id);
    expect((await request(app(b)).patch(`/project-manager/clients/${p.id}`).send({ paused: true })).status).toBe(200);
    await runProjectManagerFor(b, TODAY);
    expect(mail.send.mock.calls.filter((m) => m[0].to === p.email)).toHaveLength(0);
  });

  it("retries an email that failed to send", async () => {
    const c = await client(b);
    await signedJob(b, c.id);
    mail.send.mockImplementation(async (m) => { if (m.to === c.email) throw new Error("down"); return undefined; });
    await runProjectManagerFor(b, TODAY);
    mail.send.mockReset();
    await runProjectManagerFor(b, TODAY);
    expect(mail.send.mock.calls.filter((m) => m[0].to === c.email)).toHaveLength(1);
  });

  it("answers from what it knows, hands the rest over, and learns only with approval", async () => {
    const c = await client(a);
    await signedJob(a, c.id);
    await db.insert(pmKnowledgeTable).values([
      { companyId: a, topic: "Curing", content: "Wait 7 days to drive on it.", approved: true },
      { companyId: a, topic: "Secret", content: "UNAPPROVED", approved: false },
      { companyId: b, topic: "Other", content: "OTHER COMPANY", approved: true },
    ]);
    const reply = (input: object) => ({ content: [{ type: "tool_use", input }] });
    ai.create.mockResolvedValueOnce(reply({ reply: "Give it 7 days.", needs_contractor: false }));
    const chat = (message: string) => request(app(null)).post(`/portal/${c.portalToken}/chat`).send({ message });
    expect((await chat("When can I drive on it?")).body).toEqual({ reply: "Give it 7 days.", askedContractor: false });
    const system = ai.create.mock.calls[0]![0].system as string;
    expect(system).toContain("Wait 7 days");
    expect(system).not.toMatch(/UNAPPROVED|OTHER COMPANY/);

    ai.create.mockResolvedValueOnce(reply({ reply: "I've asked Smith Masonry.", needs_contractor: true, question_for_contractor: "Can they add a step?" }));
    expect((await chat("Can you add a step?")).body.askedContractor).toBe(true);
    const list = (await request(app(a)).get("/project-manager")).body;
    const q = list.questions.find((x: any) => x.clientId === c.id);
    expect(q.question).toContain("Can they add a step?");
    expect((await request(app(b)).get("/project-manager")).body.questions.some((x: any) => x.clientId === c.id)).toBe(false);
    expect((await request(app(b)).post(`/project-manager/questions/${q.id}/answer`).send({ answer: "x", tellClient: true, remember: null })).status).toBe(404);

    ai.create.mockResolvedValueOnce(reply({ reusable: true, topic: "Extra work", fact: "Extra work is quoted before it starts." }));
    const answered = await request(app(a)).post(`/project-manager/questions/${q.id}/answer`).send({ answer: "Yes, <b>$300</b> more.", tellClient: true, remember: null });
    expect(answered.body.delivery).toBe("emailed");
    const sent = mail.send.mock.calls.map((m) => m[0]).find((m) => m.to === c.email)!;
    expect(sent.html).toContain("&lt;b&gt;$300");
    await vi.waitFor(async () => {
      const [k] = await db.select().from(pmKnowledgeTable).where(eq(pmKnowledgeTable.topic, "Extra work"));
      expect(k).toMatchObject({ companyId: a, approved: false });
    });
    const messages = await db.select().from(pmMessagesTable).where(eq(pmMessagesTable.clientId, c.id)).orderBy(pmMessagesTable.id);
    expect(messages.map((m) => m.role)).toEqual(["client", "assistant", "client", "assistant", "contractor"]);
  });

  it("passes the question on when the AI is down, and limits messages", async () => {
    const c = await client(a);
    await signedJob(a, c.id);
    ai.create.mockRejectedValue(new Error("down"));
    const chat = () => request(app(null)).post(`/portal/${c.portalToken}/chat`).send({ message: "Hello?" });
    const first = await chat();
    expect(first.body).toMatchObject({ askedContractor: true });
    await db.insert(pmMessagesTable).values(Array.from({ length: 30 }, () => ({ companyId: a, clientId: c.id, role: "client", content: "x" })));
    expect((await chat()).status).toBe(429);
    expect((await request(app(null)).post("/portal/wrong-token/chat").send({ message: "hi" })).status).toBe(404);
  });

  it("brands the public request form", async () => {
    const res = (await request(app(null)).get(`/intake/${a}`)).body;
    expect(res).toMatchObject({ brandColor: "#123456", onBrandColor: "#FFFFFF", services: ["Tuckpointing"], hasLogo: true });
    expect(res.stripeAccountId).toBeUndefined();
  });
});
