import { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { db, crewNotesTable, crewVisitsTable, jobPicturesTable, leadAssignmentsTable, leadsTable } from "@workspace/db";
import { and, asc, desc, eq, isNull, or, sql } from "drizzle-orm";
import { relayCrewUpdate, type CrewUpdate } from "../lib/crewUpdates";
import { pictureLinkValid, pictureUrl, receivePictures, toStoredPicture } from "../lib/jobPictures";
import { validateBody } from "../lib/validateBody";
import { completeAssignedLead, getWorkerFromAuthHeader, resolveWorkerFromToken } from "./worker-portal";

// The crew's job folder: pictures, Start, Finish and comments.
export const PICTURES_NEEDED = 5;
const MAX_PICTURES_PER_VISIT = 60;

const router: IRouter = Router();

type CrewRequest = Request & { crew: { id: number; companyId: number; name: string }; leadId: number };

// Only someone assigned to this job, and only while it is on their board.
async function onThisJob(req: Request, res: Response, next: NextFunction) {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    const worker = token ? await resolveWorkerFromToken(token) : null;
    if (!worker) return void res.status(401).json({ error: "Please sign in again." });
    const leadId = Number(req.params.leadId);
    const [row] = Number.isSafeInteger(leadId) && leadId > 0
      ? await db
          .select({ id: leadsTable.id })
          .from(leadsTable)
          .innerJoin(leadAssignmentsTable, and(
            eq(leadAssignmentsTable.leadId, leadsTable.id),
            eq(leadAssignmentsTable.companyId, leadsTable.companyId),
            eq(leadAssignmentsTable.workerId, worker.id),
          ))
          .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, worker.companyId), eq(leadsTable.stage, "scheduled"), isNull(leadsTable.supersededByLeadId)))
      : [];
    if (!row) return void res.status(404).json({ error: "This job isn't on your board anymore." });
    Object.assign(req, { crew: { id: worker.id, companyId: worker.companyId, name: worker.name }, leadId });
    next();
  } catch (err) {
    next(err);
  }
}

const BASE = "/worker-portal/leads/:leadId";

async function openVisit(crew: CrewRequest["crew"], leadId: number) {
  const [visit] = await db
    .select()
    .from(crewVisitsTable)
    .where(and(eq(crewVisitsTable.companyId, crew.companyId), eq(crewVisitsTable.leadId, leadId), eq(crewVisitsTable.workerId, crew.id), isNull(crewVisitsTable.finishedAt)));
  return visit ?? null;
}

router.get(`${BASE}/visit`, onThisJob, async (req, res) => {
  const { crew, leadId } = req as CrewRequest;
  const visit = await openVisit(crew, leadId);
  const [lead] = await db.select({ clientId: leadsTable.convertedToClientId }).from(leadsTable).where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, crew.companyId)));
  const pictures = await db
    .select({ id: jobPicturesTable.id, source: jobPicturesTable.source, phase: jobPicturesTable.phase, visitId: jobPicturesTable.visitId })
    .from(jobPicturesTable)
    .where(and(
      eq(jobPicturesTable.companyId, crew.companyId),
      or(eq(jobPicturesTable.leadId, leadId), lead?.clientId ? and(eq(jobPicturesTable.clientId, lead.clientId), isNull(jobPicturesTable.leadId)) : undefined),
    ))
    .orderBy(asc(jobPicturesTable.id));
  const last = await db
    .select({ finishedAt: crewVisitsTable.finishedAt, doneToday: crewVisitsTable.doneToday, needed: crewVisitsTable.needed })
    .from(crewVisitsTable)
    .where(and(eq(crewVisitsTable.companyId, crew.companyId), eq(crewVisitsTable.leadId, leadId), eq(crewVisitsTable.outcome, "return")))
    .orderBy(desc(crewVisitsTable.id))
    .limit(1);
  const withUrl = (p: (typeof pictures)[number]) => ({ id: p.id, phase: p.phase, url: pictureUrl(p.id) });
  res.json({
    visit: visit ? { id: visit.id, startedAt: visit.startedAt } : null,
    picturesNeeded: PICTURES_NEEDED,
    before: visit ? pictures.filter((p) => p.visitId === visit.id && p.phase === "before").map(withUrl) : [],
    after: visit ? pictures.filter((p) => p.visitId === visit.id && p.phase === "after").map(withUrl) : [],
    // Added by the office or the client: part of the job description.
    jobPictures: pictures.filter((p) => p.source !== "crew").map(withUrl),
    lastVisit: last[0] ?? null,
  });
});

router.post(`${BASE}/visit/start`, onThisJob, async (req, res) => {
  const { crew, leadId } = req as CrewRequest;
  // Pressing Start twice, or on two phones, keeps the same visit.
  await db.insert(crewVisitsTable).values({ companyId: crew.companyId, leadId, workerId: crew.id }).onConflictDoNothing();
  res.json({ visit: await openVisit(crew, leadId) });
});

router.post(`${BASE}/visit/pictures`, onThisJob, receivePictures, async (req, res) => {
  const { crew, leadId } = req as CrewRequest;
  const phase = req.body?.phase;
  if (phase !== "before" && phase !== "after") return void res.status(400).json({ error: "Choose before or after." });
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (files.length === 0) return void res.status(400).json({ error: "Choose a picture first." });
  const visit = await openVisit(crew, leadId);
  if (!visit) return void res.status(409).json({ error: "Press Start first." });
  const [count] = await db.select({ n: sql<string>`COUNT(*)` }).from(jobPicturesTable).where(eq(jobPicturesTable.visitId, visit.id));
  if (Number(count?.n ?? 0) + files.length > MAX_PICTURES_PER_VISIT) return void res.status(400).json({ error: `That's more than ${MAX_PICTURES_PER_VISIT} pictures for one visit.` });
  let saved = 0;
  for (const f of files) {
    const data = await toStoredPicture(f.buffer).catch(() => null);
    if (!data) continue;
    await db.insert(jobPicturesTable).values({ companyId: crew.companyId, leadId, visitId: visit.id, source: "crew", phase, data });
    saved += 1;
  }
  if (saved === 0) return void res.status(415).json({ error: "We couldn't read that picture. Try taking it again." });
  res.json({ saved, skipped: files.length - saved });
});

router.delete(`${BASE}/visit/pictures/:pictureId`, onThisJob, async (req, res) => {
  const { crew, leadId } = req as CrewRequest;
  const visit = await openVisit(crew, leadId);
  if (visit) await db.delete(jobPicturesTable).where(and(eq(jobPicturesTable.id, Number(req.params.pictureId) || 0), eq(jobPicturesTable.visitId, visit.id)));
  res.json({ ok: true });
});

const FinishBody = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("done"), doneToday: z.string().trim().max(2000).optional() }),
  z.object({
    outcome: z.literal("return"),
    doneToday: z.string().trim().min(1, "Say what was done today").max(2000),
    needed: z.string().trim().min(1, "Say what is still needed").max(2000),
  }),
]);

function relayLater(update: CrewUpdate) {
  // After the reply, so nobody waits at the job site for emails to send.
  relayCrewUpdate(update).catch((err) => console.error("[crew] Update could not be passed on:", err));
}

router.post(`${BASE}/visit/finish`, onThisJob, async (req, res) => {
  const { crew, leadId } = req as CrewRequest;
  const body = validateBody(req, res, FinishBody);
  if (!body) return;
  const visit = await openVisit(crew, leadId);
  if (!visit) return void res.status(409).json({ error: "Press Start first." });
  const counts = await db
    .select({ phase: jobPicturesTable.phase, n: sql<string>`COUNT(*)` })
    .from(jobPicturesTable)
    .where(eq(jobPicturesTable.visitId, visit.id))
    .groupBy(jobPicturesTable.phase);
  const have = (phase: string) => Number(counts.find((c) => c.phase === phase)?.n ?? 0);
  for (const phase of ["before", "after"] as const) {
    if (have(phase) < PICTURES_NEEDED) return void res.status(400).json({ error: `Add at least ${PICTURES_NEEDED} ${phase} pictures. You have ${have(phase)}.` });
  }
  const doneToday = body.doneToday || null;
  const needed = body.outcome === "return" ? body.needed : null;
  const finished = await db.transaction(async (tx) => {
    const [closed] = await tx
      .update(crewVisitsTable)
      .set({ finishedAt: new Date(), outcome: body.outcome, doneToday, needed })
      .where(and(eq(crewVisitsTable.id, visit.id), isNull(crewVisitsTable.finishedAt)))
      .returning({ id: crewVisitsTable.id });
    if (!closed) return false;
    // "100% done" takes the job off everyone's board and drafts the invoice.
    if (body.outcome === "done") await completeAssignedLead(tx, crew, leadId);
    return true;
  });
  if (!finished) return void res.status(409).json({ error: "This visit was already finished." });
  relayLater({ companyId: crew.companyId, leadId, workerName: crew.name, kind: body.outcome, doneToday, needed });
  res.json({ ok: true, outcome: body.outcome });
});

router.post(`${BASE}/comments`, onThisJob, async (req, res) => {
  const { crew, leadId } = req as CrewRequest;
  const body = validateBody(req, res, z.object({ comment: z.string().trim().min(1, "Type a comment first").max(2000) }));
  if (!body) return;
  await db.insert(crewNotesTable).values({ companyId: crew.companyId, leadId, workerId: crew.id, content: body.comment });
  relayLater({ companyId: crew.companyId, leadId, workerName: crew.name, kind: "comment", comment: body.comment });
  res.status(201).json({ ok: true });
});

// Pictures load in <img> tags, which can't send a sign-in, so each address
// carries its own short-lived signature.
router.get("/job-pictures/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!pictureLinkValid(id, Number(req.query.exp), String(req.query.sig ?? ""))) return void res.status(403).json({ error: "This picture link has expired." });
  const [picture] = await db.select({ data: jobPicturesTable.data }).from(jobPicturesTable).where(eq(jobPicturesTable.id, id));
  if (!picture) return void res.status(404).json({ error: "Not found" });
  res.setHeader("Content-Type", "image/jpeg");
  res.setHeader("Cache-Control", "private, max-age=86400, immutable");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(picture.data);
});

export default router;
