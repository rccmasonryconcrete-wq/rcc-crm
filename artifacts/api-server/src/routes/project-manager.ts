import { Router, type IRouter, type Request } from "express";
import { z } from "zod";
import {
  db, crewNotesTable, crewVisitsTable, jobPicturesTable, leadsTable, clientPaymentsTable, clientsTable, companiesTable, invoicesTable, pmKnowledgeTable, pmMessagesTable, pmProjectsTable, pmQuestionsTable,
} from "@workspace/db";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { companyHasAccess } from "../lib/billing";
import { DEFAULT_BRAND_COLOR, getCompanyProfile, readableOn } from "../lib/companyProfile";
import { getConnectStatus, invoiceOwedCents } from "../lib/connect";
import { getCompanyIdentity } from "../lib/companyIdentity";
import { runProjectManagerFor, tellClient } from "../lib/projectManager";
import { aiReady, answerClient, suggestLesson } from "../lib/projectManagerChat";
import { loadProjects } from "../lib/projectSteps";
import { getTrustedPublicBaseUrl } from "../lib/publicBaseUrl";
import { crewNameMap } from "../lib/crewUpdates";
import { pictureUrl, receivePictures, toStoredPicture } from "../lib/jobPictures";
import { validateBody } from "../lib/validateBody";

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

// ── Client side (opened with the private link in their email) ───────────────

export const projectManagerPublicRouter: IRouter = Router();

async function clientByToken(token: string) {
  if (!token) return null;
  const [row] = await db
    .select({ client: clientsTable, company: companiesTable })
    .from(clientsTable)
    .innerJoin(companiesTable, eq(companiesTable.id, clientsTable.companyId))
    .where(and(eq(clientsTable.portalToken, token), isNull(clientsTable.deletedAt)));
  return row ?? null;
}

projectManagerPublicRouter.get("/portal/:token/project", async (req, res) => {
  try {
    const found = await clientByToken(req.params.token);
    if (!found) return void res.status(404).json({ error: "Portal not found" });
    const { client, company } = found;
    const profile = await getCompanyProfile(company.id);
    const identity = await getCompanyIdentity(company.id);
    const [project] = await loadProjects(company.id, profile.depositPercent, today(), client.id);
    const payments = await getConnectStatus(company.id, false);
    const pending = await db
      .select({ kind: clientPaymentsTable.kind, jobId: clientPaymentsTable.jobId, invoiceId: clientPaymentsTable.invoiceId })
      .from(clientPaymentsTable)
      .where(and(
        eq(clientPaymentsTable.companyId, company.id), eq(clientPaymentsTable.clientId, client.id),
        eq(clientPaymentsTable.status, "processing"),
      ));
    const invoices = await db
      .select()
      .from(invoicesTable)
      .where(and(eq(invoicesTable.companyId, company.id), eq(invoicesTable.clientId, client.id), inArray(invoicesTable.status, ["sent", "partial", "overdue"])));
    const owed: Record<number, number> = {};
    for (const inv of invoices) owed[inv.id] = (await invoiceOwedCents(inv)) / 100;
    const chat = profile.pmEnabled && companyHasAccess(company);
    const messages = chat
      ? await db
          .select({ id: pmMessagesTable.id, role: pmMessagesTable.role, content: pmMessagesTable.content, createdAt: pmMessagesTable.createdAt })
          .from(pmMessagesTable)
          .where(and(eq(pmMessagesTable.companyId, company.id), eq(pmMessagesTable.clientId, client.id)))
          .orderBy(desc(pmMessagesTable.id))
          .limit(50)
      : [];
    const color = profile.brandColor ?? DEFAULT_BRAND_COLOR;
    res.json({
      company: {
        id: company.id, name: identity.name, phone: identity.phone, email: identity.email,
        businessHours: profile.businessHours, hasLogo: !!company.logoUrl, brandColor: color, onBrandColor: readableOn(color),
      },
      project: project
        ? {
            title: project.title, step: project.step, startDate: project.startDate, jobId: project.jobId,
            deposit: project.step === "deposit" && project.deposit ? { percent: project.deposit.percent, amount: project.deposit.remainingCents / 100 } : null,
          }
        : null,
      canPayOnline: payments.ready,
      pendingPayments: pending,
      invoiceOwed: owed,
      chat,
      aiReady: aiReady(),
      messages: messages.reverse(),
    });
  } catch (err) {
    console.error("[pm] Client page failed:", err);
    res.status(500).json({ error: "Failed to load your project" });
  }
});

projectManagerPublicRouter.post("/portal/:token/chat", async (req, res) => {
  const body = validateBody(req, res, z.object({ message: z.string().trim().min(1, "Type a message first").max(1000, "Please keep it under 1,000 characters") }));
  if (!body) return;
  try {
    const found = await clientByToken(req.params.token);
    if (!found) return void res.status(404).json({ error: "Portal not found" });
    const { client, company } = found;
    const profile = await getCompanyProfile(company.id);
    if (!profile.pmEnabled || !companyHasAccess(company)) return void res.status(404).json({ error: "Chat isn't available. Please reply to our email instead." });
    const [project] = await loadProjects(company.id, profile.depositPercent, today(), client.id);
    if (!project) return void res.status(404).json({ error: "There's no open project to chat about. Please reply to our email instead." });
    const result = await answerClient(company.id, profile, project, body.message);
    if (!result.ok) return void res.status(429).json({ error: result.error });
    res.json({ reply: result.reply, askedContractor: result.askedContractor });
  } catch (err) {
    console.error("[pm] Chat failed:", err);
    res.status(500).json({ error: "Your message didn't go through. Please try again." });
  }
});

// ── Contractor side ─────────────────────────────────────────────────────────

export const projectManagerRouter: IRouter = Router();

const company = (req: Request) => req.user!.companyId!;
projectManagerRouter.use("/project-manager", (req, res, next) => {
  if (!req.user?.companyId) return void res.status(401).json({ error: "No company context" });
  next();
});

projectManagerRouter.get("/project-manager", async (req, res) => {
  try {
    const companyId = company(req);
    const profile = await getCompanyProfile(companyId);
    const projects = await loadProjects(companyId, profile.depositPercent, today());
    const states = new Map((await db.select().from(pmProjectsTable).where(eq(pmProjectsTable.companyId, companyId))).map((s) => [s.clientId, s]));
    const questions = await db
      .select({
        id: pmQuestionsTable.id, clientId: pmQuestionsTable.clientId, kind: pmQuestionsTable.kind,
        question: pmQuestionsTable.question, overdueAt: pmQuestionsTable.overdueAt, createdAt: pmQuestionsTable.createdAt,
        clientName: sql<string>`trim(${clientsTable.firstName} || ' ' || ${clientsTable.lastName})`,
      })
      .from(pmQuestionsTable)
      .innerJoin(clientsTable, eq(clientsTable.id, pmQuestionsTable.clientId))
      .where(and(eq(pmQuestionsTable.companyId, companyId), eq(pmQuestionsTable.status, "open")))
      .orderBy(asc(pmQuestionsTable.createdAt));
    const knowledge = await db
      .select()
      .from(pmKnowledgeTable)
      .where(eq(pmKnowledgeTable.companyId, companyId))
      .orderBy(desc(pmKnowledgeTable.updatedAt));
    res.json({
      enabled: profile.pmEnabled,
      aiReady: aiReady(),
      canEditSettings: !req.user?.isWorkerToken,
      // What the contractor usually says after a contract is signed.
      usualNextSteps: knowledge.find((k) => k.approved && k.topic === NEXT_STEPS_TOPIC)?.content ?? null,
      questions,
      knowledge: knowledge.map(({ id, topic, content, approved }) => ({ id, topic, content, approved })),
      projects: projects.filter((p) => p.step !== "done").map((p) => ({
        clientId: p.clientId, clientName: p.clientName, hasEmail: !!p.clientEmail, title: p.title, step: p.step,
        waitingOn: p.waitingOn, startDate: p.startDate,
        since: states.get(p.clientId)?.step === p.step ? states.get(p.clientId)!.stepSince : p.activityAt,
        paused: states.get(p.clientId)?.paused ?? false,
      })),
    });
  } catch (err) {
    console.error("[pm] Overview failed:", err);
    res.status(500).json({ error: "Could not load the project manager." });
  }
});

const NEXT_STEPS_TOPIC = "After a contract is signed";

projectManagerRouter.get("/project-manager/count", async (req, res) => {
  const [row] = await db
    .select({ n: sql<string>`COUNT(*)` })
    .from(pmQuestionsTable)
    .where(and(eq(pmQuestionsTable.companyId, company(req)), eq(pmQuestionsTable.status, "open")));
  res.json({ open: Number(row?.n ?? 0) });
});

projectManagerRouter.post("/project-manager/questions/:id/answer", async (req, res) => {
  const body = validateBody(req, res, z.object({
    answer: z.string().trim().min(1, "Type an answer first").max(2000),
    tellClient: z.boolean(),
    // Written out by the contractor, so a client's name or job details in
    // the question are never reused with someone else.
    remember: z.object({ topic: z.string().trim().min(1).max(120), content: z.string().trim().min(1).max(1000) }).nullable(),
  }));
  if (!body) return;
  try {
    const companyId = company(req);
    const [q] = await db
      .update(pmQuestionsTable)
      .set({ status: "answered", answer: body.answer, answeredAt: new Date() })
      .where(and(eq(pmQuestionsTable.id, Number(req.params.id) || 0), eq(pmQuestionsTable.companyId, companyId), eq(pmQuestionsTable.status, "open")))
      .returning();
    if (!q) return void res.status(404).json({ error: "That question was already handled." });
    const delivery = body.tellClient ? await tellClient(companyId, q.clientId, body.answer, getTrustedPublicBaseUrl(req)) : "not_sent";
    if (body.remember) {
      const topic = q.kind === "schedule" ? NEXT_STEPS_TOPIC : body.remember.topic;
      if (q.kind === "schedule") {
        await db.delete(pmKnowledgeTable).where(and(eq(pmKnowledgeTable.companyId, companyId), eq(pmKnowledgeTable.topic, NEXT_STEPS_TOPIC)));
      }
      await db.insert(pmKnowledgeTable).values({ companyId, topic, content: body.remember.content, approved: true });
    } else {
      // Runs after the reply so the contractor never waits on it.
      void suggestLesson(companyId, q.question, body.answer);
    }
    res.json({ delivery });
  } catch (err) {
    console.error("[pm] Answer failed:", err);
    res.status(500).json({ error: "Could not save your answer. Please try again." });
  }
});

projectManagerRouter.post("/project-manager/questions/:id/dismiss", async (req, res) => {
  const [q] = await db
    .update(pmQuestionsTable)
    .set({ status: "dismissed", answeredAt: new Date() })
    .where(and(eq(pmQuestionsTable.id, Number(req.params.id) || 0), eq(pmQuestionsTable.companyId, company(req)), eq(pmQuestionsTable.status, "open")))
    .returning({ id: pmQuestionsTable.id });
  if (!q) return void res.status(404).json({ error: "That question was already handled." });
  res.json({ ok: true });
});

async function ownClient(companyId: number, id: string) {
  const [c] = await db.select({ id: clientsTable.id }).from(clientsTable)
    .where(and(eq(clientsTable.id, Number(id) || 0), eq(clientsTable.companyId, companyId)));
  return c ?? null;
}

projectManagerRouter.get("/project-manager/clients/:id/messages", async (req, res) => {
  const rows = await db
    .select({ id: pmMessagesTable.id, role: pmMessagesTable.role, content: pmMessagesTable.content, createdAt: pmMessagesTable.createdAt })
    .from(pmMessagesTable)
    .where(and(eq(pmMessagesTable.companyId, company(req)), eq(pmMessagesTable.clientId, Number(req.params.id) || 0)))
    .orderBy(desc(pmMessagesTable.id))
    .limit(100);
  res.json(rows.reverse());
});

// What the crew sent from the site, plus every picture on the job.
projectManagerRouter.get("/project-manager/clients/:id/site", async (req, res) => {
  const companyId = company(req);
  const client = await ownClient(companyId, req.params.id);
  if (!client) return void res.status(404).json({ error: "Client not found" });
  const leads = await db.select({ id: leadsTable.id }).from(leadsTable)
    .where(and(eq(leadsTable.companyId, companyId), eq(leadsTable.convertedToClientId, client.id)));
  const leadIds = leads.map((l) => l.id);
  const names = await crewNameMap(companyId);
  const visits = leadIds.length
    ? await db.select().from(crewVisitsTable).where(and(eq(crewVisitsTable.companyId, companyId), inArray(crewVisitsTable.leadId, leadIds))).orderBy(desc(crewVisitsTable.id)).limit(30)
    : [];
  const notes = leadIds.length
    ? await db.select().from(crewNotesTable).where(and(eq(crewNotesTable.companyId, companyId), inArray(crewNotesTable.leadId, leadIds))).orderBy(desc(crewNotesTable.id)).limit(50)
    : [];
  const pictures = await db
    .select({ id: jobPicturesTable.id, source: jobPicturesTable.source, phase: jobPicturesTable.phase, visitId: jobPicturesTable.visitId })
    .from(jobPicturesTable)
    .where(and(eq(jobPicturesTable.companyId, companyId), or(eq(jobPicturesTable.clientId, client.id), leadIds.length ? inArray(jobPicturesTable.leadId, leadIds) : undefined)))
    .orderBy(asc(jobPicturesTable.id));
  const show = (p: (typeof pictures)[number]) => ({ id: p.id, phase: p.phase, url: pictureUrl(p.id) });
  res.json({
    visits: visits.map((v) => ({
      id: v.id, crew: names.get(v.workerId) ?? "", startedAt: v.startedAt, finishedAt: v.finishedAt, outcome: v.outcome,
      doneToday: v.doneToday, needed: v.needed, pictures: pictures.filter((p) => p.visitId === v.id).map(show),
    })),
    notes: notes.map((c) => ({ id: c.id, crew: names.get(c.workerId) ?? "", content: c.content, createdAt: c.createdAt })),
    jobPictures: pictures.filter((p) => p.source !== "crew").map(show),
  });
});

// Pictures the office adds for the crew to see in the job folder.
projectManagerRouter.post("/project-manager/clients/:id/pictures", receivePictures, async (req, res) => {
  const companyId = company(req);
  const client = await ownClient(companyId, String(req.params.id));
  if (!client) return void res.status(404).json({ error: "Client not found" });
  let saved = 0;
  for (const f of (req.files as Express.Multer.File[] | undefined) ?? []) {
    const data = await toStoredPicture(f.buffer).catch(() => null);
    if (!data) continue;
    await db.insert(jobPicturesTable).values({ companyId, clientId: client.id, source: "office", data });
    saved += 1;
  }
  if (saved === 0) return void res.status(415).json({ error: "We couldn't read that picture. Use PNG, JPG or WEBP." });
  res.json({ saved });
});

projectManagerRouter.post("/project-manager/clients/:id/message", async (req, res) => {
  const body = validateBody(req, res, z.object({ message: z.string().trim().min(1, "Type a message first").max(2000) }));
  if (!body) return;
  try {
    const client = await ownClient(company(req), req.params.id);
    if (!client) return void res.status(404).json({ error: "Client not found" });
    res.json({ delivery: await tellClient(company(req), client.id, body.message, getTrustedPublicBaseUrl(req)) });
  } catch (err) {
    console.error("[pm] Message failed:", err);
    res.status(500).json({ error: "Your message didn't go through. Please try again." });
  }
});

projectManagerRouter.patch("/project-manager/clients/:id", async (req, res) => {
  const body = validateBody(req, res, z.object({ paused: z.boolean() }));
  if (!body) return;
  const companyId = company(req);
  const client = await ownClient(companyId, req.params.id);
  if (!client) return void res.status(404).json({ error: "Client not found" });
  const profile = await getCompanyProfile(companyId);
  const [project] = await loadProjects(companyId, profile.depositPercent, today(), client.id);
  if (!project) return void res.status(404).json({ error: "No open project for this client" });
  await db.insert(pmProjectsTable)
    .values({ companyId, clientId: client.id, step: project.step, stepSince: new Date(), quiet: true, paused: body.paused })
    .onConflictDoUpdate({ target: [pmProjectsTable.companyId, pmProjectsTable.clientId], set: { paused: body.paused } });
  res.json({ ok: true });
});

const KnowledgeBody = z.object({ topic: z.string().trim().min(1, "Add a topic").max(120), content: z.string().trim().min(1, "Add the answer").max(1000) });

projectManagerRouter.post("/project-manager/knowledge", async (req, res) => {
  const body = validateBody(req, res, KnowledgeBody);
  if (!body) return;
  const [row] = await db.insert(pmKnowledgeTable).values({ companyId: company(req), ...body, approved: true }).returning({ id: pmKnowledgeTable.id });
  res.status(201).json(row);
});

// Saving a suggestion, edited or not, is what approves it.
projectManagerRouter.put("/project-manager/knowledge/:id", async (req, res) => {
  const body = validateBody(req, res, KnowledgeBody);
  if (!body) return;
  const [row] = await db.update(pmKnowledgeTable).set({ ...body, approved: true, updatedAt: new Date() })
    .where(and(eq(pmKnowledgeTable.id, Number(req.params.id) || 0), eq(pmKnowledgeTable.companyId, company(req)))).returning({ id: pmKnowledgeTable.id });
  if (!row) return void res.status(404).json({ error: "Not found" });
  res.json({ ok: true });
});

projectManagerRouter.delete("/project-manager/knowledge/:id", async (req, res) => {
  await db.delete(pmKnowledgeTable).where(and(eq(pmKnowledgeTable.id, Number(req.params.id) || 0), eq(pmKnowledgeTable.companyId, company(req))));
  res.json({ ok: true });
});

// "Check now": the same pass the schedule makes.
projectManagerRouter.post("/project-manager/run", async (req, res) => {
  try {
    await runProjectManagerFor(company(req), today());
    res.json({ ok: true });
  } catch (err) {
    console.error("[pm] Manual run failed:", err);
    res.status(500).json({ error: "The check didn't finish. Please try again." });
  }
});
