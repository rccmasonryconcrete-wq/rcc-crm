import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { db, invoicesTable, jobExpensesTable, plReportsTable, balanceSheetsTable, materialsTable } from "@workspace/db";
import { eq, sql, desc, and } from "drizzle-orm";
import { sendOutlookEmail } from "../lib/outlookClient";

const router: IRouter = Router();

// Accounting (Bookkeeping, P&L Reports, Payroll, Tax Information) is
// admin-only. Worker tokens — including PM/foreman roles that otherwise
// share the admin portal — must never reach these endpoints, regardless
// of whether they know the URL. Same isAdmin pattern as audit-log.ts /
// workers.ts: any req.user whose id starts with "worker:" is a worker
// token and is rejected.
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
router.use("/accounting", requireAdmin);

function formatCurrency(val: string | number | null | undefined) {
  const n = Number(val ?? 0);
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatPeriod(period: string) {
  const [y, m] = period.split("-");
  const d = new Date(Number(y), Number(m) - 1, 1);
  return d.toLocaleDateString("en-US", { month: "long", year: "numeric" });
}

export function previousMonthPeriod() {
  const now = new Date();
  const y = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
  const m = now.getMonth() === 0 ? 12 : now.getMonth();
  return `${y}-${String(m).padStart(2, "0")}`;
}

function periodEndDate(period: string) {
  const [y, m] = period.split("-").map(Number);
  const last = new Date(y, m, 0);
  return `${y}-${String(m).padStart(2, "0")}-${String(last.getDate()).padStart(2, "0")}`;
}

export async function generatePlReport(period: string, companyId: number): Promise<typeof plReportsTable.$inferSelect> {
  const prefix = period + "%";

  const [revenueRow] = await db
    .select({ total: sql<string>`COALESCE(SUM(CAST(${invoicesTable.total} AS NUMERIC)), 0)` })
    .from(invoicesTable)
    .where(sql`${invoicesTable.companyId} = ${companyId} AND ${invoicesTable.status} = 'paid' AND (${invoicesTable.paidDate} LIKE ${prefix} OR (${invoicesTable.paidDate} IS NULL AND to_char(${invoicesTable.updatedAt}, 'YYYY-MM') = ${period}))`);

  const expenseRows = await db
    .select({
      category: jobExpensesTable.category,
      total: sql<string>`COALESCE(SUM(CAST(${jobExpensesTable.amount} AS NUMERIC)), 0)`,
    })
    .from(jobExpensesTable)
    .where(sql`${jobExpensesTable.companyId} = ${companyId} AND ${jobExpensesTable.date} LIKE ${prefix}`)
    .groupBy(jobExpensesTable.category);

  const expMap: Record<string, number> = {};
  for (const row of expenseRows) {
    expMap[row.category ?? "other"] = Number(row.total);
  }

  const revenue = Number(revenueRow?.total ?? 0);
  const materials = expMap["materials"] ?? 0;
  const labor = expMap["labor"] ?? 0;
  const overhead = expMap["overhead"] ?? 0;
  const tax = expMap["tax"] ?? 0;
  const profitAlloc = expMap["profit"] ?? 0;

  const cogs = materials + labor;
  const grossProfit = revenue - cogs;
  const operatingProfit = grossProfit - overhead;
  const netProfit = operatingProfit - tax;

  const breakdown = { revenue, materials, labor, cogs, grossProfit, overhead, operatingProfit, tax, profitAlloc, netProfit };

  const [existing] = await db.select().from(plReportsTable).where(and(eq(plReportsTable.period, period), eq(plReportsTable.companyId, companyId)));

  if (existing) {
    const [updated] = await db
      .update(plReportsTable)
      .set({ revenue: String(revenue), cogs: String(cogs), grossProfit: String(grossProfit), overhead: String(overhead), operatingProfit: String(operatingProfit), tax: String(tax), netProfit: String(netProfit), breakdown, updatedAt: new Date() })
      .where(and(eq(plReportsTable.period, period), eq(plReportsTable.companyId, companyId)))
      .returning();
    return updated;
  }

  const [created] = await db
    .insert(plReportsTable)
    .values({ period, companyId, revenue: String(revenue), cogs: String(cogs), grossProfit: String(grossProfit), overhead: String(overhead), operatingProfit: String(operatingProfit), tax: String(tax), netProfit: String(netProfit), breakdown })
    .returning();
  return created;
}

export async function generateBalanceSheet(period: string, companyId: number): Promise<typeof balanceSheetsTable.$inferSelect> {
  const endDate = periodEndDate(period);

  const [cashInRow] = await db
    .select({ total: sql<string>`COALESCE(SUM(CAST(${invoicesTable.amountPaid} AS NUMERIC)), 0)` })
    .from(invoicesTable)
    .where(sql`${invoicesTable.companyId} = ${companyId} AND to_char(${invoicesTable.updatedAt}, 'YYYY-MM-DD') <= ${endDate}`);

  const [cashOutRow] = await db
    .select({ total: sql<string>`COALESCE(SUM(CAST(${jobExpensesTable.amount} AS NUMERIC)), 0)` })
    .from(jobExpensesTable)
    .where(sql`${jobExpensesTable.companyId} = ${companyId} AND ${jobExpensesTable.date} <= ${endDate}`);

  const totalCollected = Number(cashInRow?.total ?? 0);
  const totalSpent = Number(cashOutRow?.total ?? 0);
  const cashRaw = totalCollected - totalSpent;
  const cashAndEquivalents = Math.max(cashRaw, 0);
  const overdraft = cashRaw < 0 ? Math.abs(cashRaw) : 0;

  const [arRow] = await db
    .select({ total: sql<string>`COALESCE(SUM(CAST(${invoicesTable.balance} AS NUMERIC)), 0)` })
    .from(invoicesTable)
    .where(sql`${invoicesTable.companyId} = ${companyId} AND ${invoicesTable.status} IN ('sent', 'partial', 'overdue') AND to_char(${invoicesTable.createdAt}, 'YYYY-MM-DD') <= ${endDate}`);

  const accountsReceivable = Number(arRow?.total ?? 0);

  const materialsRows = await db
    .select({
      quantity: materialsTable.quantity,
      unitCost: materialsTable.unitCost,
    })
    .from(materialsTable)
    .where(eq(materialsTable.companyId, companyId));

  const materialsInventory = materialsRows.reduce((sum, r) => sum + Number(r.quantity) * Number(r.unitCost), 0);

  const [fixedRow] = await db
    .select({ total: sql<string>`COALESCE(SUM(CAST(${jobExpensesTable.amount} AS NUMERIC)), 0)` })
    .from(jobExpensesTable)
    .where(sql`${jobExpensesTable.companyId} = ${companyId} AND ${jobExpensesTable.category} IN ('equipment', 'tools') AND ${jobExpensesTable.date} <= ${endDate}`);

  const fixedAssets = Number(fixedRow?.total ?? 0);

  const totalCurrentAssets = cashAndEquivalents + accountsReceivable + materialsInventory;
  const totalAssets = totalCurrentAssets + fixedAssets;

  const [unearnedRow] = await db
    .select({ total: sql<string>`COALESCE(SUM(CAST(${invoicesTable.amountPaid} AS NUMERIC)), 0)` })
    .from(invoicesTable)
    .where(sql`${invoicesTable.companyId} = ${companyId} AND ${invoicesTable.status} IN ('draft', 'sent', 'partial') AND to_char(${invoicesTable.createdAt}, 'YYYY-MM-DD') <= ${endDate}`);

  const unearnedRevenue = Number(unearnedRow?.total ?? 0);
  const totalCurrentLiabilities = unearnedRevenue + overdraft;
  const totalLiabilities = totalCurrentLiabilities;

  const ownersEquity = totalAssets - totalLiabilities;
  const totalEquity = ownersEquity;
  const retainedEarnings = ownersEquity;

  const breakdown = {
    cashAndEquivalents, overdraft, totalCollected, totalSpent,
    accountsReceivable, materialsInventory, fixedAssets,
    totalCurrentAssets, totalAssets,
    unearnedRevenue, overdraftLiability: overdraft,
    totalCurrentLiabilities, totalLiabilities,
    retainedEarnings, ownersEquity, totalEquity,
  };

  const values = {
    cashAndEquivalents: String(cashAndEquivalents),
    accountsReceivable: String(accountsReceivable),
    materialsInventory: String(materialsInventory),
    totalCurrentAssets: String(totalCurrentAssets),
    fixedAssets: String(fixedAssets),
    totalAssets: String(totalAssets),
    unearnedRevenue: String(unearnedRevenue),
    totalCurrentLiabilities: String(totalCurrentLiabilities),
    totalLiabilities: String(totalLiabilities),
    retainedEarnings: String(retainedEarnings),
    ownersEquity: String(ownersEquity),
    totalEquity: String(totalEquity),
    breakdown,
  };

  const [existing] = await db.select().from(balanceSheetsTable).where(and(eq(balanceSheetsTable.period, period), eq(balanceSheetsTable.companyId, companyId)));

  if (existing) {
    const [updated] = await db
      .update(balanceSheetsTable)
      .set({ ...values, updatedAt: new Date() })
      .where(and(eq(balanceSheetsTable.period, period), eq(balanceSheetsTable.companyId, companyId)))
      .returning();
    return updated;
  }

  const [created] = await db
    .insert(balanceSheetsTable)
    .values({ period, companyId, ...values })
    .returning();
  return created;
}

export async function sendPlNotification(report: typeof plReportsTable.$inferSelect, bs?: typeof balanceSheetsTable.$inferSelect) {
  const { getCompanyEmailIdentity } = await import("../lib/companyEmail");
  const identity = await getCompanyEmailIdentity(report.companyId);
  const adminEmail = identity.email || process.env.ADMIN_EMAIL;
  if (!adminEmail) return;

  try {
    const b = report.breakdown as Record<string, number>;
    const isProfit = Number(report.netProfit) >= 0;
    const bbs = bs?.breakdown as Record<string, number> | undefined;

    const balanceSection = bbs ? `
          <tr><td colspan="2" style="padding:16px 14px 4px;font-size:12px;font-weight:700;color:#999;text-transform:uppercase;letter-spacing:.5px">Balance Sheet Snapshot</td></tr>
          <tr>
            <td style="padding:6px 14px 6px 24px;font-size:13px;color:#555;border-bottom:1px solid #f0f0f0">Total Assets</td>
            <td style="padding:6px 14px;font-size:13px;font-weight:600;text-align:right;border-bottom:1px solid #f0f0f0">${formatCurrency(bbs.totalAssets)}</td>
          </tr>
          <tr>
            <td style="padding:6px 14px 6px 24px;font-size:13px;color:#555;border-bottom:1px solid #f0f0f0">Total Liabilities</td>
            <td style="padding:6px 14px;font-size:13px;font-weight:600;text-align:right;border-bottom:1px solid #f0f0f0">${formatCurrency(bbs.totalLiabilities)}</td>
          </tr>
          <tr style="background:#f8f8f8">
            <td style="padding:8px 14px;font-size:13px;font-weight:700;color:#1a1a1a;border-bottom:1px solid #eee">Owner's Equity</td>
            <td style="padding:8px 14px;font-size:14px;font-weight:700;color:${Number(bbs.ownersEquity) >= 0 ? "#16a34a" : "#dc2626"};text-align:right;border-bottom:1px solid #eee">${formatCurrency(bbs.ownersEquity)}</td>
          </tr>` : "";

    const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 0">
    <tr><td align="center">
      <table width="620" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
        <tr><td style="background:#1a1a2e;padding:24px 32px">
          <h1 style="margin:0;color:#fff;font-size:22px;font-weight:700">RCC CRM — Monthly Financial Reports</h1>
          <p style="margin:6px 0 0;color:rgba(255,255,255,.7);font-size:15px">${formatPeriod(report.period)}</p>
        </td></tr>
        <tr><td style="padding:32px">
          <p style="margin:0 0 6px;color:#999;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.5px">Profit & Loss</p>
          <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
            <tr style="background:#f8f8f8">
              <td style="padding:10px 14px;font-size:14px;font-weight:600;color:#333;border-bottom:1px solid #eee">Revenue</td>
              <td style="padding:10px 14px;font-size:14px;font-weight:700;color:#16a34a;text-align:right;border-bottom:1px solid #eee">${formatCurrency(b.revenue)}</td>
            </tr>
            <tr>
              <td style="padding:8px 14px 4px 24px;font-size:13px;color:#666;border-bottom:1px solid #f0f0f0">Materials</td>
              <td style="padding:8px 14px 4px;font-size:13px;color:#dc2626;text-align:right;border-bottom:1px solid #f0f0f0">(${formatCurrency(b.materials)})</td>
            </tr>
            <tr>
              <td style="padding:4px 14px 8px 24px;font-size:13px;color:#666;border-bottom:1px solid #eee">Labor</td>
              <td style="padding:4px 14px 8px;font-size:13px;color:#dc2626;text-align:right;border-bottom:1px solid #eee">(${formatCurrency(b.labor)})</td>
            </tr>
            <tr style="background:#f8f8f8">
              <td style="padding:10px 14px;font-size:14px;font-weight:600;color:#333;border-bottom:1px solid #eee">Gross Profit</td>
              <td style="padding:10px 14px;font-size:14px;font-weight:700;color:${Number(b.grossProfit) >= 0 ? "#16a34a" : "#dc2626"};text-align:right;border-bottom:1px solid #eee">${formatCurrency(b.grossProfit)}</td>
            </tr>
            <tr>
              <td style="padding:8px 14px 8px 24px;font-size:13px;color:#666;border-bottom:1px solid #eee">Overhead</td>
              <td style="padding:8px 14px;font-size:13px;color:#dc2626;text-align:right;border-bottom:1px solid #eee">(${formatCurrency(b.overhead)})</td>
            </tr>
            <tr style="background:#f8f8f8">
              <td style="padding:10px 14px;font-size:14px;font-weight:600;color:#333;border-bottom:1px solid #eee">Operating Profit</td>
              <td style="padding:10px 14px;font-size:14px;font-weight:700;color:${Number(b.operatingProfit) >= 0 ? "#16a34a" : "#dc2626"};text-align:right;border-bottom:1px solid #eee">${formatCurrency(b.operatingProfit)}</td>
            </tr>
            <tr>
              <td style="padding:8px 14px 8px 24px;font-size:13px;color:#666;border-bottom:2px solid #ddd">Tax</td>
              <td style="padding:8px 14px;font-size:13px;color:#dc2626;text-align:right;border-bottom:2px solid #ddd">(${formatCurrency(b.tax)})</td>
            </tr>
            <tr style="background:${isProfit ? "#f0fdf4" : "#fff5f5"}">
              <td style="padding:14px 14px;font-size:16px;font-weight:700;color:#1a1a1a">Net Profit</td>
              <td style="padding:14px 14px;font-size:18px;font-weight:800;color:${isProfit ? "#16a34a" : "#dc2626"};text-align:right">${formatCurrency(report.netProfit)}</td>
            </tr>
            ${balanceSection}
          </table>
          <p style="margin:24px 0 0;color:#888;font-size:13px">Log in to RCC CRM to view full reports under the Accounting section.</p>
        </td></tr>
        <tr><td style="padding:16px 32px;background:#f9f9f9;border-top:1px solid #eee">
          <p style="margin:0;color:#aaa;font-size:12px;text-align:center">RCC CRM · Automated Monthly Financial Reports</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

    await sendOutlookEmail({
      to: adminEmail,
      subject: `Monthly Reports Ready: ${formatPeriod(report.period)} — Net ${isProfit ? "Profit" : "Loss"} ${formatCurrency(report.netProfit)}`,
      html,
      companyId: report.companyId,
    });

    await db.update(plReportsTable).set({ notified: true }).where(eq(plReportsTable.id, report.id));
    if (bs) await db.update(balanceSheetsTable).set({ notified: true }).where(eq(balanceSheetsTable.id, bs.id));
  } catch (err) {
    console.error("Failed to send P&L notification:", err);
  }
}

router.get("/accounting/pl-reports", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const reports = await db.select().from(plReportsTable).where(eq(plReportsTable.companyId, companyId)).orderBy(desc(plReportsTable.period));
    res.json(reports);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch P&L reports" });
  }
});

router.get("/accounting/pl-reports/:period", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const [report] = await db.select().from(plReportsTable).where(and(eq(plReportsTable.period, req.params.period), eq(plReportsTable.companyId, companyId)));
    if (!report) { res.status(404).json({ error: "Report not found" }); return; }
    res.json(report);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch P&L report" });
  }
});

router.get("/accounting/balance-sheets", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const sheets = await db.select().from(balanceSheetsTable).where(eq(balanceSheetsTable.companyId, companyId)).orderBy(desc(balanceSheetsTable.period));
    res.json(sheets);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch balance sheets" });
  }
});

router.get("/accounting/balance-sheets/:period", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const [sheet] = await db.select().from(balanceSheetsTable).where(and(eq(balanceSheetsTable.period, req.params.period), eq(balanceSheetsTable.companyId, companyId)));
    if (!sheet) { res.status(404).json({ error: "Balance sheet not found" }); return; }
    res.json(sheet);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch balance sheet" });
  }
});

router.post("/accounting/reports/generate", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const { period, notify } = req.body as { period?: string; notify?: boolean };
    const target = period ?? previousMonthPeriod();

    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(target)) {
      res.status(400).json({ error: "period must be in YYYY-MM format" });
      return;
    }

    const [pl, bs] = await Promise.all([
      generatePlReport(target, companyId),
      generateBalanceSheet(target, companyId),
    ]);

    if (notify !== false) {
      await sendPlNotification(pl, bs);
    }

    res.json({ pl, bs });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to generate reports" });
  }
});

router.post("/accounting/pl-reports/generate", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const { period, notify } = req.body as { period?: string; notify?: boolean };
    const target = period ?? previousMonthPeriod();

    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(target)) {
      res.status(400).json({ error: "period must be in YYYY-MM format" });
      return;
    }

    const [pl, bs] = await Promise.all([
      generatePlReport(target, companyId),
      generateBalanceSheet(target, companyId),
    ]);

    if (notify !== false) {
      await sendPlNotification(pl, bs);
    }

    res.json(pl);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to generate report" });
  }
});

export default router;
