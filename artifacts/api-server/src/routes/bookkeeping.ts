import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { db, jobExpensesTable, jobsTable, clientsTable, workersTable, leadsTable, payrollRunsTable } from "@workspace/db";
import { eq, desc, sql, and, type SQL } from "drizzle-orm";
import { computeClockedLabor } from "../lib/jobLabor";

const router: IRouter = Router();

// Bookkeeping is admin-only. Worker tokens (including PM/foreman) are
// rejected even if they know the URL. Mirrors the isAdmin pattern used
// in audit-log.ts / workers.ts / accounting.ts.
function isAdmin(req: Request): boolean {
  const id = req.user?.id ?? "";
  return !!req.user && !String(id).startsWith("worker:");
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!isAdmin(req)) {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

// Scoped to this router's own paths: a bare router.use(requireAdmin) runs for
// EVERY request that reaches this router (all routers mount at /api), which
// locked foremen/PMs out of every route mounted after it.
router.use("/bookkeeping", requireAdmin);

router.get("/bookkeeping", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const { category, jobId } = req.query as { category?: string; jobId?: string };

    const whereConditions: SQL[] = [eq(jobExpensesTable.companyId, companyId)];
    if (category) whereConditions.push(eq(jobExpensesTable.category, category));
    if (jobId) whereConditions.push(eq(jobExpensesTable.jobId, parseInt(jobId, 10)));

    const expenseRows = await db
      .select({
        id: jobExpensesTable.id,
        jobId: jobExpensesTable.jobId,
        jobTitle: jobsTable.title,
        clientId: clientsTable.id,
        clientName: sql<string>`concat(${clientsTable.firstName}, ' ', ${clientsTable.lastName})`,
        // Scalar subquery: most-recent lead's RCC# for this expense's client.
        // Avoids row duplication (and double-counted totals) when a client has
        // multiple leads.
        leadRccNumber: sql<string | null>`(
          SELECT ${leadsTable.rccNumber}
          FROM ${leadsTable}
          WHERE ${leadsTable.convertedToClientId} = ${clientsTable.id}
            AND ${leadsTable.companyId} = ${companyId}
          ORDER BY ${leadsTable.createdAt} DESC
          LIMIT 1
        )`,
        workerId: jobExpensesTable.workerId,
        workerName: workersTable.name,
        category: jobExpensesTable.category,
        description: jobExpensesTable.description,
        amount: jobExpensesTable.amount,
        receiptObjectPath: jobExpensesTable.receiptObjectPath,
        receiptDriveFileId: jobExpensesTable.receiptDriveFileId,
        date: jobExpensesTable.date,
        notes: jobExpensesTable.notes,
        createdAt: jobExpensesTable.createdAt,
      })
      .from(jobExpensesTable)
      .leftJoin(jobsTable, and(eq(jobExpensesTable.jobId, jobsTable.id), eq(jobsTable.companyId, companyId)))
      .leftJoin(clientsTable, and(eq(jobsTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)))
      .leftJoin(workersTable, and(eq(jobExpensesTable.workerId, workersTable.id), eq(workersTable.companyId, companyId)))
      .where(and(...whereConditions))
      .orderBy(desc(jobExpensesTable.date));

    // Actual money paid to workers lives in `payroll_runs`, not in
    // job_expenses — so the Labor figure here was only ever showing
    // hand-entered labor expenses, never real payouts. Surface every
    // payroll run as a read-only "Labor" line (using its gross pay, the
    // company's true labor cost) so the Labor total and the table reflect
    // what was actually paid. This is computed live on every request, so
    // running payroll updates the books automatically. Only fetched when
    // the Labor category is in view (no filter, or category === "labor").
    type BookkeepingRow = {
      id: number;
      jobId: number | null;
      jobTitle: string | null;
      clientId: number | null;
      clientName: string;
      leadRccNumber: string | null;
      workerId: number | null;
      workerName: string | null;
      category: string;
      description: string;
      amount: string;
      receiptObjectPath: string | null;
      receiptDriveFileId: string | null;
      date: string;
      notes: string | null;
      createdAt: Date;
      source: "expense" | "payroll";
      payrollClassification?: string | null;
    };
    const includePayroll = !category || category === "labor";
    let payrollRows: BookkeepingRow[] = [];
    if (includePayroll) {
      const payrollConditions: SQL[] = [eq(payrollRunsTable.companyId, companyId)];
      if (jobId) payrollConditions.push(eq(payrollRunsTable.jobId, parseInt(jobId, 10)));

      const runs = await db
        .select({
          id: payrollRunsTable.id,
          jobId: payrollRunsTable.jobId,
          jobTitle: jobsTable.title,
          clientId: clientsTable.id,
          clientName: sql<string>`concat(${clientsTable.firstName}, ' ', ${clientsTable.lastName})`,
          leadRccNumber: sql<string | null>`(
            SELECT ${leadsTable.rccNumber}
            FROM ${leadsTable}
            WHERE ${leadsTable.convertedToClientId} = ${clientsTable.id}
              AND ${leadsTable.companyId} = ${companyId}
            ORDER BY ${leadsTable.createdAt} DESC
            LIMIT 1
          )`,
          workerId: payrollRunsTable.workerId,
          workerName: workersTable.name,
          classification: payrollRunsTable.classification,
          gross: payrollRunsTable.gross,
          driveFileId: payrollRunsTable.driveFileId,
          payDate: payrollRunsTable.payDate,
          notes: payrollRunsTable.notes,
          createdAt: payrollRunsTable.createdAt,
        })
        .from(payrollRunsTable)
        .leftJoin(jobsTable, and(eq(payrollRunsTable.jobId, jobsTable.id), eq(jobsTable.companyId, companyId)))
        .leftJoin(clientsTable, and(eq(jobsTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)))
        .leftJoin(workersTable, and(eq(payrollRunsTable.workerId, workersTable.id), eq(workersTable.companyId, companyId)))
        .where(and(...payrollConditions));

      payrollRows = runs.map((r) => ({
        // Negative id so the synthetic payroll rows never collide with real
        // job_expense ids (used as React keys on the client).
        id: -r.id,
        jobId: r.jobId,
        jobTitle: r.jobTitle,
        clientId: r.clientId,
        clientName: r.clientName,
        leadRccNumber: r.leadRccNumber,
        workerId: r.workerId,
        workerName: r.workerName,
        category: "labor",
        // Description is localized on the client from `source` +
        // `payrollClassification`; left blank here so it stays bilingual.
        description: "",
        amount: r.gross,
        receiptObjectPath: null,
        receiptDriveFileId: r.driveFileId,
        date: r.payDate,
        notes: r.notes,
        createdAt: r.createdAt,
        source: "payroll" as const,
        payrollClassification: r.classification,
      }));
    }

    const expenses: BookkeepingRow[] = [
      ...expenseRows.map((e) => ({ ...e, source: "expense" as const })),
      ...payrollRows,
    ].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

    const totals = expenses.reduce<Record<string, number>>((acc, e) => {
      const cat = e.category ?? "other";
      acc[cat] = (acc[cat] ?? 0) + Number(e.amount);
      return acc;
    }, {});

    // Timesheet-derived labor (clocked hours × worker rates) is reported as
    // a SEPARATE informational block. It is intentionally NOT merged into
    // `expenses`/`totals`: the payroll_runs rows above are the actual money
    // paid, and adding estimated timesheet labor on top would double-count.
    // The frontend renders this as "clocked labor" context next to the real
    // Labor total. Only computed when Labor is in view (same gate as payroll).
    let timesheetLabor: {
      totalMinutes: number;
      totalHours: number;
      totalCost: number | null;
      costIncomplete: boolean;
      workerCount: number;
    } | null = null;
    if (includePayroll) {
      const clocked = await computeClockedLabor(
        companyId,
        jobId ? parseInt(jobId, 10) : undefined,
      );
      timesheetLabor = {
        totalMinutes: clocked.totalMinutes,
        totalHours: clocked.totalHours,
        totalCost: clocked.totalCost,
        costIncomplete: clocked.costIncomplete,
        workerCount: clocked.workers.length,
      };
    }

    res.json({ expenses, totals, timesheetLabor });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch bookkeeping data" });
  }
});

export default router;
