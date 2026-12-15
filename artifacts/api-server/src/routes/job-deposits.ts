import { Router, type IRouter } from "express";
import { db, jobDepositsTable, jobsTable } from "@workspace/db";
import { eq, and, desc } from "drizzle-orm";
import { CreateJobDepositBody } from "@workspace/api-zod";
import { validateBody } from "../lib/validateBody";

const router: IRouter = Router();

// Confirms the job exists and belongs to the caller's company. Returns the
// job id when valid, otherwise null so callers can 404.
async function jobInCompany(jobId: number, companyId: number): Promise<boolean> {
  if (!Number.isFinite(jobId) || jobId <= 0) return false;
  const [job] = await db
    .select({ id: jobsTable.id })
    .from(jobsTable)
    .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
  return !!job;
}

router.get("/jobs/:jobId/deposits", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(req.params.jobId, 10);
    if (!(await jobInCompany(jobId, companyId))) {
      return void res.status(404).json({ error: "Job not found" });
    }

    const deposits = await db
      .select()
      .from(jobDepositsTable)
      .where(and(eq(jobDepositsTable.jobId, jobId), eq(jobDepositsTable.companyId, companyId)))
      .orderBy(desc(jobDepositsTable.receivedDate), desc(jobDepositsTable.id));
    res.json({ deposits });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch deposits" });
  }
});

router.post("/jobs/:jobId/deposits", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(req.params.jobId, 10);
    if (!(await jobInCompany(jobId, companyId))) {
      return void res.status(404).json({ error: "Job not found" });
    }

    const body = validateBody(req, res, CreateJobDepositBody);
    if (!body) return;

    const [deposit] = await db
      .insert(jobDepositsTable)
      .values({
        companyId,
        jobId,
        amount: body.amount.toFixed(2),
        receivedDate: body.receivedDate,
        note: body.note,
      })
      .returning();
    res.status(201).json(deposit);
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to add deposit" });
  }
});

router.delete("/jobs/:jobId/deposits/:depositId", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(req.params.jobId, 10);
    const depositId = parseInt(req.params.depositId, 10);
    if (!Number.isFinite(jobId) || jobId <= 0) {
      return void res.status(400).json({ error: "Invalid job id" });
    }
    if (!Number.isFinite(depositId) || depositId <= 0) {
      return void res.status(400).json({ error: "Invalid deposit id" });
    }

    const [deleted] = await db
      .delete(jobDepositsTable)
      .where(
        and(
          eq(jobDepositsTable.id, depositId),
          eq(jobDepositsTable.jobId, jobId),
          eq(jobDepositsTable.companyId, companyId),
        ),
      )
      .returning({ id: jobDepositsTable.id });
    if (!deleted) {
      return void res.status(404).json({ error: "Deposit not found" });
    }
    res.json({ ok: true });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete deposit" });
  }
});

export default router;
