import { Router, type IRouter } from "express";
import { db, scheduleTable, jobsTable, clientsTable } from "@workspace/db";
import { eq, sql, and, gte, lte, isNull, isNotNull, notInArray, type SQL } from "drizzle-orm";
import { CreateScheduleEntryBody, UpdateScheduleEntryBody } from "@workspace/api-zod";
import { validateClientOwnership, validateJobOwnership } from "../lib/tenantGuard";
import { validateBody } from "../lib/validateBody";
import { buildStaleRowConflict } from "../lib/rowConcurrency";
import { alias } from "drizzle-orm/pg-core";

const router: IRouter = Router();

router.get("/schedule", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const { startDate, endDate } = req.query as { startDate?: string; endDate?: string };
    const directClient = alias(clientsTable, "direct_client");
    let query = db
      .select({
        id: scheduleTable.id,
        jobId: scheduleTable.jobId,
        clientId: scheduleTable.clientId,
        estimateId: scheduleTable.estimateId,
        title: scheduleTable.title,
        date: scheduleTable.date,
        startTime: scheduleTable.startTime,
        endTime: scheduleTable.endTime,
        crew: scheduleTable.crew,
        notes: scheduleTable.notes,
        type: scheduleTable.type,
        createdAt: scheduleTable.createdAt,
        updatedAt: scheduleTable.updatedAt,
        jobTitle: jobsTable.title,
        clientName: sql<string>`COALESCE(${directClient.firstName} || ' ' || ${directClient.lastName}, ${clientsTable.firstName} || ' ' || ${clientsTable.lastName})`.as("client_name"),
      })
      .from(scheduleTable)
      .leftJoin(jobsTable, and(eq(scheduleTable.jobId, jobsTable.id), eq(jobsTable.companyId, companyId)))
      .leftJoin(clientsTable, and(eq(jobsTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)))
      .leftJoin(directClient, and(eq(scheduleTable.clientId, directClient.id), eq(directClient.companyId, companyId)))
      .where(eq(scheduleTable.companyId, companyId))
      .$dynamic();

    // Hide persisted schedule rows whose job was paid/archived. The left join
    // means rows with no jobId (archivedAt is null) are kept; only rows linked
    // to an archived job are dropped.
    const notArchived = isNull(jobsTable.archivedAt);
    if (startDate && endDate) {
      query = query.where(and(eq(scheduleTable.companyId, companyId), gte(scheduleTable.date, startDate), lte(scheduleTable.date, endDate), notArchived));
    } else if (startDate) {
      query = query.where(and(eq(scheduleTable.companyId, companyId), gte(scheduleTable.date, startDate), notArchived));
    } else if (endDate) {
      query = query.where(and(eq(scheduleTable.companyId, companyId), lte(scheduleTable.date, endDate), notArchived));
    } else {
      query = query.where(and(eq(scheduleTable.companyId, companyId), notArchived));
    }

    const scheduleEntries = await query.orderBy(scheduleTable.date, scheduleTable.startTime);

    const linkedJobIds = scheduleEntries
      .map((e) => e.jobId)
      .filter((id): id is number => id != null);

    const jobConditions: SQL[] = [
      isNotNull(jobsTable.startDate),
      eq(jobsTable.companyId, companyId),
      // Keep paid/archived jobs off the calendar — they live only in the
      // Invoices "Archived" folder once their invoice is marked Paid.
      isNull(jobsTable.archivedAt),
    ];

    if (linkedJobIds.length > 0) {
      jobConditions.push(notInArray(jobsTable.id, linkedJobIds));
    }

    if (startDate && endDate) {
      jobConditions.push(gte(jobsTable.startDate, startDate));
      jobConditions.push(lte(jobsTable.startDate, endDate));
    } else if (startDate) {
      jobConditions.push(gte(jobsTable.startDate, startDate));
    } else if (endDate) {
      jobConditions.push(lte(jobsTable.startDate, endDate));
    }

    const jobEntries = await db
      .select({
        id: jobsTable.id,
        title: jobsTable.title,
        startDate: jobsTable.startDate,
        endDate: jobsTable.endDate,
        status: jobsTable.status,
        jobType: jobsTable.jobType,
        crew: jobsTable.crew,
        address: jobsTable.address,
        clientId: jobsTable.clientId,
        clientName: sql<string>`${clientsTable.firstName} || ' ' || ${clientsTable.lastName}`.as("client_name"),
        createdAt: jobsTable.createdAt,
        updatedAt: jobsTable.updatedAt,
      })
      .from(jobsTable)
      .leftJoin(clientsTable, and(eq(jobsTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)))
      .where(and(...jobConditions))
      .orderBy(jobsTable.startDate);

    const virtualEntries = jobEntries
      .filter((j) => j.startDate && j.startDate.trim() !== "")
      .map((j) => ({
        id: `job-${j.id}`,
        jobId: j.id,
        clientId: j.clientId,
        title: j.title,
        date: j.startDate!,
        startTime: null,
        endTime: null,
        crew: j.crew,
        notes: j.address ? `Location: ${j.address}` : null,
        type: "job",
        createdAt: j.createdAt instanceof Date ? j.createdAt.toISOString() : j.createdAt,
        updatedAt: j.updatedAt instanceof Date ? j.updatedAt.toISOString() : j.updatedAt,
        jobTitle: j.title,
        clientName: j.clientName,
        fromJob: true,
        jobStatus: j.status,
        jobType: j.jobType,
      }));

    const formattedSchedule = scheduleEntries.map(formatEntry);
    const allEntries = [...formattedSchedule, ...virtualEntries].sort((a, b) => {
      if (a.date < b.date) return -1;
      if (a.date > b.date) return 1;
      return 0;
    });

    res.json(allEntries);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch schedule" });
  }
});

router.post("/schedule", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    // The frontend sends `jobTitle` / `clientName` as denormalized display
    // hints; zod's default `.strip()` mode silently drops them so the
    // insert only sees real columns.
    const body = validateBody(req, res, CreateScheduleEntryBody);
    if (!body) return;
    if (body.jobId) {
      if (!(await validateJobOwnership(body.jobId, companyId))) return void res.status(400).json({ error: "Job not found" });
    }
    if (body.clientId) {
      if (!(await validateClientOwnership(body.clientId, companyId))) return void res.status(400).json({ error: "Client not found" });
    }
    const [entry] = await db.insert(scheduleTable).values({ ...body, companyId }).returning();
    res.status(201).json(formatEntry({ ...entry, jobTitle: null, clientName: null }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create schedule entry" });
  }
});

router.put("/schedule/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id);
    // Validate the full PUT body — including the optimistic-concurrency
    // token — in one pass via the generated `UpdateScheduleEntryBody`. The
    // schema accepts `expectedUpdatedAt` as an ISO-8601 string (the wire
    // shape) and produces a real `Date` for the conditional UPDATE below.
    const parsed = validateBody(req, res, UpdateScheduleEntryBody);
    if (!parsed) return;
    const { expectedUpdatedAt: expectedDate, ...body } = parsed;
    if (body.jobId) {
      if (!(await validateJobOwnership(body.jobId, companyId))) return void res.status(400).json({ error: "Job not found" });
    }
    if (body.clientId) {
      if (!(await validateClientOwnership(body.clientId, companyId))) return void res.status(400).json({ error: "Client not found" });
    }
    // Optimistic-concurrency: the conditional UPDATE only matches when the
    // row's updatedAt still equals what the client last saw, so a second
    // concurrent edit (e.g. two admins moving the same delivery) can't
    // silently overwrite the first.
    const [entry] = await db
      .update(scheduleTable)
      .set({ ...body, updatedAt: new Date() })
      .where(and(
        eq(scheduleTable.id, id),
        eq(scheduleTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${scheduleTable.updatedAt}) = ${expectedDate}`,
      ))
      .returning();
    if (!entry) {
      const conflict = await buildStaleRowConflict(
        scheduleTable,
        id,
        companyId,
        "This event was modified by someone else. Reload to see the latest changes.",
      );
      if (conflict) return void res.status(409).json(conflict);
      return void res.status(404).json({ error: "Schedule entry not found" });
    }
    res.json(formatEntry({ ...entry, jobTitle: null, clientName: null }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update schedule entry" });
  }
});

router.delete("/schedule/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id);
    await db.delete(scheduleTable).where(and(eq(scheduleTable.id, id), eq(scheduleTable.companyId, companyId)));
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete schedule entry" });
  }
});

function formatEntry(e: any) {
  return {
    ...e,
    createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : e.createdAt,
    updatedAt: e.updatedAt instanceof Date ? e.updatedAt.toISOString() : e.updatedAt,
  };
}

export default router;
