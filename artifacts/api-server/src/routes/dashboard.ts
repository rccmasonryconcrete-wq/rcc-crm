import { Router, type IRouter } from "express";
import { db, clientsTable, jobsTable, estimatesTable, invoicesTable, scheduleTable, leadsTable, workersTable, companiesTable } from "@workspace/db";
import { eq, sql, gte, lte, and, ne, or, isNull, getTableColumns } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { formatJob } from "./jobs";
import { unpaidInvoiceAlertDays } from "../lib/unpaidInvoiceAlerts";

// A lead counts as "waiting on a quote" until it can be linked to a
// non-draft estimate. Linkage mirrors the advanceSignedLead matcher's
// strong tiers: shared RCC number, or the lead's converted client owning
// the estimate. (The fuzzy email/phone tier is intentionally skipped here —
// a dashboard count should not guess.)
const NO_PUBLISHED_QUOTE = (companyId: number) => sql`NOT EXISTS (
  SELECT 1 FROM estimates e
  WHERE e.company_id = ${companyId}
    AND e.status <> 'draft'
    AND (
      (${leadsTable.rccNumber} IS NOT NULL AND e.estimate_number = ${leadsTable.rccNumber})
      OR (${leadsTable.convertedToClientId} IS NOT NULL AND e.client_id = ${leadsTable.convertedToClientId})
    )
)`;

const round1 = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
};

// Parse a loosely-typed date value (Date, ISO timestamp, or YYYY-MM-DD
// text). Returns NaN for anything unparseable — including calendar-invalid
// strings like "2024-02-31", which JS Date would silently roll over to
// March 2 and skew the average.
const parseLooseDate = (v: unknown): number => {
  if (v instanceof Date) return v.getTime();
  if (typeof v !== "string") return NaN;
  const s = v.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) {
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? d.getTime() : NaN;
  }
  return new Date(s).getTime();
};

// Average whole-day gap between two loosely-typed date values per row.
// Legacy rows can hold free-text dates — unparseable values are skipped
// rather than throwing (a bad row must never 500 the dashboard).
const avgDays = (rows: { from: unknown; to: unknown }[]): number | null => {
  const gaps: number[] = [];
  for (const r of rows) {
    const from = parseLooseDate(r.from);
    const to = parseLooseDate(r.to);
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    gaps.push(Math.max(0, (to - from) / 86400000));
  }
  if (gaps.length === 0) return null;
  return Math.round((gaps.reduce((a, b) => a + b, 0) / gaps.length) * 10) / 10;
};

const router: IRouter = Router();

router.get("/dashboard", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const now = new Date();
    const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const firstOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0);

    const monthStart = firstOfMonth.toISOString().split("T")[0];
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().split("T")[0];

    const userId = req.user?.id ?? "";
    const isAdmin = !!req.user && !String(userId).startsWith("worker:");

    const cid = eq(clientsTable.companyId, companyId);
    const jcid = eq(jobsTable.companyId, companyId);
    const lcid = eq(leadsTable.companyId, companyId);
    const icid = eq(invoicesTable.companyId, companyId);
    const ecid = eq(estimatesTable.companyId, companyId);
    const scid = eq(scheduleTable.companyId, companyId);

    const [
      clientsResult,
      activeJobsResult,
      pendingEstimatesResult,
      outstandingInvoicesResult,
      revenueThisMonthResult,
      revenueLastMonthResult,
      jobsByStatusResult,
      recentJobsResult,
      upcomingScheduleResult,
      draftCountResult,
      missingTaxFormsResult,
    ] = await Promise.all([
      db.select({ count: sql<number>`count(*)` }).from(clientsTable).where(and(cid, sql`${clientsTable.deletedAt} IS NULL`)),
      db.select({ count: sql<number>`count(*)` }).from(leadsTable).where(and(lcid, eq(leadsTable.stage, "scheduled"), isNull(leadsTable.archivedAt))),
      db.select({ count: sql<number>`count(*)` }).from(leadsTable).where(and(lcid, eq(leadsTable.stage, "new"), isNull(leadsTable.archivedAt))),
      db.select({ total: sql<number>`coalesce(sum(balance::numeric), 0)` }).from(invoicesTable).where(
        and(icid, ne(invoicesTable.status, "paid"))
      ),
      (async () => {
        const scheduleRows = await db.select({
          jobId: scheduleTable.jobId,
        }).from(scheduleTable).where(
          and(
            scid,
            gte(scheduleTable.date, monthStart),
            lte(scheduleTable.date, monthEnd)
          )
        );
        const jobIds = scheduleRows.map(s => s.jobId).filter(Boolean) as number[];
        if (jobIds.length === 0) return [{ total: 0 }];
        const jobValues = await db.select({ total: sql<number>`coalesce(sum(total_value::numeric), 0)` })
          .from(jobsTable)
          .where(and(jcid, sql`${jobsTable.id} IN (${sql.join(jobIds.map(id => sql`${id}`), sql`, `)})`));
        return jobValues;
      })(),
      (async () => {
        const lastMonthStart = firstOfLastMonth.toISOString().split("T")[0];
        const lastMonthEnd = lastOfLastMonth.toISOString().split("T")[0];
        const scheduleRows = await db.select({
          jobId: scheduleTable.jobId,
        }).from(scheduleTable).where(
          and(
            scid,
            gte(scheduleTable.date, lastMonthStart),
            lte(scheduleTable.date, lastMonthEnd)
          )
        );
        const jobIds = scheduleRows.map(s => s.jobId).filter(Boolean) as number[];
        if (jobIds.length === 0) return [{ total: 0 }];
        const jobValues = await db.select({ total: sql<number>`coalesce(sum(total_value::numeric), 0)` })
          .from(jobsTable)
          .where(and(jcid, sql`${jobsTable.id} IN (${sql.join(jobIds.map(id => sql`${id}`), sql`, `)})`));
        return jobValues;
      })(),
      db.select({
        status: jobsTable.status,
        count: sql<number>`count(*)`,
      }).from(jobsTable).where(and(jcid, isNull(jobsTable.archivedAt))).groupBy(jobsTable.status),
      db.select({
        ...getTableColumns(jobsTable),
        clientName: sql<string>`${clientsTable.firstName} || ' ' || ${clientsTable.lastName}`.as("client_name"),
        leadId: leadsTable.id,
        rccNumber: leadsTable.rccNumber,
      }).from(jobsTable)
        .leftJoin(clientsTable, eq(jobsTable.clientId, clientsTable.id))
        .leftJoin(leadsTable, eq(leadsTable.convertedToClientId, jobsTable.clientId))
        .where(and(jcid, isNull(jobsTable.archivedAt)))
        .orderBy(sql`${jobsTable.createdAt} DESC`)
        .limit(5),
      (() => {
        const directClient = alias(clientsTable, "direct_client");
        return db.select({
          ...getTableColumns(scheduleTable),
          jobTitle: jobsTable.title,
          clientName: sql<string>`COALESCE(${directClient.firstName} || ' ' || ${directClient.lastName}, ${clientsTable.firstName} || ' ' || ${clientsTable.lastName})`.as("client_name"),
        }).from(scheduleTable)
          .leftJoin(jobsTable, eq(scheduleTable.jobId, jobsTable.id))
          .leftJoin(clientsTable, eq(jobsTable.clientId, clientsTable.id))
          .leftJoin(directClient, eq(scheduleTable.clientId, directClient.id));
      })()
        .where(and(scid, gte(scheduleTable.date, now.toISOString().split("T")[0]), isNull(jobsTable.archivedAt)))
        .orderBy(scheduleTable.date, scheduleTable.startTime)
        .limit(5),
      // Drafts card total: customer-request drafts AND admin quote-builder
      // drafts (whose notes carry the `_quoteData` marker). A row flagged
      // with both markers still counts exactly once.
      db.select({ count: sql<number>`count(*)` }).from(estimatesTable).where(
        and(ecid, sql`${estimatesTable.status} = 'draft' AND (${estimatesTable.notes}::text LIKE '%"_customerRequest":true%' OR ${estimatesTable.notes}::text LIKE '%"_quoteData":true%')`)
      ),
      // Active workers whose classification is set but who are missing a
      // matching tax form. Non-admin callers (worker-token PMs/foremen)
      // never see this count — they don't have permission to act on it
      // and shouldn't be nudged from their portal dashboard.
      isAdmin
        ? db.select({ count: sql<number>`count(*)` }).from(workersTable).where(
            and(
              eq(workersTable.companyId, companyId),
              eq(workersTable.status, "active"),
              or(
                and(
                  eq(workersTable.classification, "w2"),
                  // NULL != 'w4' is NULL (not true) in SQL, so explicitly
                  // treat a missing taxFormKind as a mismatch — otherwise
                  // workers with a file but no kind would be undercounted.
                  or(isNull(workersTable.taxFormDriveFileId), isNull(workersTable.taxFormKind), ne(workersTable.taxFormKind, "w4")),
                ),
                and(
                  eq(workersTable.classification, "1099"),
                  or(isNull(workersTable.taxFormDriveFileId), isNull(workersTable.taxFormKind), ne(workersTable.taxFormKind, "w9")),
                ),
              ),
            ),
          )
        : Promise.resolve([{ count: 0 }]),
    ]);

    // "Where we stand" panel: attention counts + pipeline-speed averages.
    // Fetch per-company thresholds first so the standing queries can use them.
    // This is queue entry #12; the standing queries follow as #13–20.
    const [companyThresholds] = await db
      .select({
        awaitingQuoteDays: companiesTable.awaitingQuoteDays,
        overdueInvoiceDays: companiesTable.overdueInvoiceDays,
      })
      .from(companiesTable)
      .where(eq(companiesTable.id, companyId));

    // Fall back to the env/global default if the company row is missing.
    const awaitingQuoteDays = companyThresholds?.awaitingQuoteDays ?? 2;
    const overdueDays = companyThresholds?.overdueInvoiceDays ?? unpaidInvoiceAlertDays();

    const [
      awaitingQuoteResult,
      rtpUnscheduledResult,
      completedUninvoicedResult,
      overdueInvoicesResult,
      leadToQuoteResult,
      leadToSignedResult,
      signedToStartResult,
      invoiceToPaidResult,
      prevLeadToQuoteResult,
      prevLeadToSignedResult,
      prevSignedToStartResult,
      prevInvoiceToPaidResult,
    ] = await Promise.all([
      // New leads 2+ days old with no published quote yet. Superseded
      // duplicates are excluded — the surviving lead carries the wait.
      db.select({
        count: sql<number>`count(*)`,
        oldest: sql<string | null>`min(${leadsTable.createdAt})`,
      }).from(leadsTable).where(and(
        lcid,
        eq(leadsTable.stage, "new"),
        isNull(leadsTable.archivedAt),
        isNull(leadsTable.supersededByLeadId),
        sql`${leadsTable.createdAt} <= now() - (${awaitingQuoteDays}::int * interval '1 day')`,
        NO_PUBLISHED_QUOTE(companyId),
      )),
      // Signed (RTP) projects whose job has no start date. Distinct on the
      // converted client so duplicate leads sharing one job count once;
      // unconverted leads (no client yet) count individually via -id.
      db.select({
        count: sql<number>`count(distinct coalesce(${leadsTable.convertedToClientId}, -${leadsTable.id}))`,
      }).from(leadsTable).where(and(
        lcid,
        eq(leadsTable.stage, "rtp"),
        isNull(leadsTable.archivedAt),
        sql`NOT EXISTS (
          SELECT 1 FROM jobs j
          WHERE j.company_id = ${companyId}
            AND j.client_id = ${leadsTable.convertedToClientId}
            AND j.status NOT IN ('completed', 'cancelled')
            AND j.start_date IS NOT NULL AND j.start_date <> ''
        )`,
      )),
      // Completed jobs whose invoice was never sent (no invoice at all, or
      // only a draft — the completion hand-off creates drafts automatically).
      db.select({ count: sql<number>`count(*)` }).from(jobsTable).where(and(
        jcid,
        eq(jobsTable.status, "completed"),
        isNull(jobsTable.archivedAt),
        sql`NOT EXISTS (
          SELECT 1 FROM invoices i
          WHERE i.company_id = ${companyId}
            AND i.job_id = ${jobsTable.id}
            AND i.status IN ('sent', 'partial', 'paid')
        )`,
      )),
      // Sent/partial invoices with no activity for the alert threshold —
      // same Eastern-day cutoff the unpaid-invoice sweep uses.
      db.select({ count: sql<number>`count(*)` }).from(invoicesTable).where(and(
        icid,
        sql`${invoicesTable.status} IN ('sent', 'partial')`,
        sql`(${invoicesTable.updatedAt} AT TIME ZONE 'America/New_York')::date <= ((now() AT TIME ZONE 'America/New_York')::date - ${overdueDays}::int)`,
      )),
      // Response speed: avg days from lead creation to its first published
      // quote, over leads created in the trailing 90 days. The scalar
      // subquery returns NULL for quote-less leads, which avg() skips.
      db.select({
        avg: sql<number | null>`avg(greatest(0, extract(epoch from ((
          SELECT min(e.created_at) FROM estimates e
          WHERE e.company_id = ${companyId}
            AND e.status <> 'draft'
            AND (
              (${leadsTable.rccNumber} IS NOT NULL AND e.estimate_number = ${leadsTable.rccNumber})
              OR (${leadsTable.convertedToClientId} IS NOT NULL AND e.client_id = ${leadsTable.convertedToClientId})
            )
        ) - ${leadsTable.createdAt})) / 86400.0))`,
      }).from(leadsTable).where(and(
        lcid,
        isNull(leadsTable.supersededByLeadId),
        sql`${leadsTable.createdAt} >= now() - interval '90 days'`,
      )),
      // Lead → signed: rtp_entered_at stamps the signing hand-off.
      db.select({
        avg: sql<number | null>`avg(extract(epoch from (${leadsTable.rtpEnteredAt} - ${leadsTable.createdAt})) / 86400.0)`,
      }).from(leadsTable).where(and(
        lcid,
        sql`${leadsTable.rtpEnteredAt} IS NOT NULL`,
        sql`${leadsTable.createdAt} >= now() - interval '90 days'`,
      )),
      // Signed → scheduled start: join the client's open job's start date.
      // start_date is legacy free-text, so the day math happens in JS where
      // an unparseable string is skipped instead of 500ing the endpoint.
      db.select({
        from: leadsTable.rtpEnteredAt,
        to: jobsTable.startDate,
      }).from(leadsTable)
        .innerJoin(jobsTable, and(
          jcid,
          eq(jobsTable.clientId, leadsTable.convertedToClientId),
          sql`${jobsTable.status} <> 'cancelled'`,
          sql`${jobsTable.startDate} IS NOT NULL AND ${jobsTable.startDate} <> ''`,
        ))
        .where(and(
          lcid,
          sql`${leadsTable.rtpEnteredAt} IS NOT NULL`,
          sql`${leadsTable.rtpEnteredAt} >= now() - interval '90 days'`,
        )),
      // Invoice → paid: drafts are created at completion, so created_at →
      // paid_date measures how long money takes to come in. paid_date is
      // free-text too — same JS-side parsing.
      db.select({
        from: invoicesTable.createdAt,
        to: invoicesTable.paidDate,
      }).from(invoicesTable).where(and(
        icid,
        eq(invoicesTable.status, "paid"),
        sql`${invoicesTable.paidDate} IS NOT NULL AND ${invoicesTable.paidDate} <> ''`,
        sql`${invoicesTable.createdAt} >= now() - interval '90 days'`,
      )),
      // Previous-period (90–180 days back) averages for trend arrows.
      db.select({
        avg: sql<number | null>`avg(greatest(0, extract(epoch from ((
          SELECT min(e.created_at) FROM estimates e
          WHERE e.company_id = ${companyId}
            AND e.status <> 'draft'
            AND (
              (${leadsTable.rccNumber} IS NOT NULL AND e.estimate_number = ${leadsTable.rccNumber})
              OR (${leadsTable.convertedToClientId} IS NOT NULL AND e.client_id = ${leadsTable.convertedToClientId})
            )
        ) - ${leadsTable.createdAt})) / 86400.0))`,
      }).from(leadsTable).where(and(
        lcid,
        isNull(leadsTable.supersededByLeadId),
        sql`${leadsTable.createdAt} >= now() - interval '180 days'`,
        sql`${leadsTable.createdAt} < now() - interval '90 days'`,
      )),
      db.select({
        avg: sql<number | null>`avg(extract(epoch from (${leadsTable.rtpEnteredAt} - ${leadsTable.createdAt})) / 86400.0)`,
      }).from(leadsTable).where(and(
        lcid,
        sql`${leadsTable.rtpEnteredAt} IS NOT NULL`,
        sql`${leadsTable.createdAt} >= now() - interval '180 days'`,
        sql`${leadsTable.createdAt} < now() - interval '90 days'`,
      )),
      db.select({
        from: leadsTable.rtpEnteredAt,
        to: jobsTable.startDate,
      }).from(leadsTable)
        .innerJoin(jobsTable, and(
          jcid,
          eq(jobsTable.clientId, leadsTable.convertedToClientId),
          sql`${jobsTable.status} <> 'cancelled'`,
          sql`${jobsTable.startDate} IS NOT NULL AND ${jobsTable.startDate} <> ''`,
        ))
        .where(and(
          lcid,
          sql`${leadsTable.rtpEnteredAt} IS NOT NULL`,
          sql`${leadsTable.rtpEnteredAt} >= now() - interval '180 days'`,
          sql`${leadsTable.rtpEnteredAt} < now() - interval '90 days'`,
        )),
      db.select({
        from: invoicesTable.createdAt,
        to: invoicesTable.paidDate,
      }).from(invoicesTable).where(and(
        icid,
        eq(invoicesTable.status, "paid"),
        sql`${invoicesTable.paidDate} IS NOT NULL AND ${invoicesTable.paidDate} <> ''`,
        sql`${invoicesTable.createdAt} >= now() - interval '180 days'`,
        sql`${invoicesTable.createdAt} < now() - interval '90 days'`,
      )),
    ]);

    const oldestWaiting = awaitingQuoteResult[0]?.oldest ?? null;
    const oldestDays = oldestWaiting
      ? Math.max(0, Math.floor((Date.now() - new Date(oldestWaiting).getTime()) / 86400000))
      : null;

    res.json({
      totalClients: Number(clientsResult[0].count),
      activeJobs: Number(activeJobsResult[0].count),
      pendingEstimates: Number(pendingEstimatesResult[0].count),
      outstandingInvoices: Number(outstandingInvoicesResult[0].total),
      revenueThisMonth: Number(revenueThisMonthResult[0].total),
      revenueLastMonth: Number(revenueLastMonthResult[0].total),
      jobsByStatus: jobsByStatusResult.map((j) => ({ status: j.status, count: Number(j.count) })),
      recentJobs: recentJobsResult.map(formatJob),
      upcomingSchedule: upcomingScheduleResult.map(formatEntry),
      draftCount: Number(draftCountResult[0].count),
      missingTaxFormsCount: Number(missingTaxFormsResult[0].count),
      standing: {
        leadsAwaitingQuote: Number(awaitingQuoteResult[0]?.count ?? 0),
        leadsAwaitingQuoteOldestDays: oldestDays,
        rtpUnscheduled: Number(rtpUnscheduledResult[0]?.count ?? 0),
        completedUninvoiced: Number(completedUninvoicedResult[0]?.count ?? 0),
        overdueInvoices: Number(overdueInvoicesResult[0]?.count ?? 0),
        awaitingQuoteDays,
        overdueInvoiceDays: overdueDays,
        avgLeadToQuoteDays: round1(leadToQuoteResult[0]?.avg),
        avgLeadToSignedDays: round1(leadToSignedResult[0]?.avg),
        avgSignedToStartDays: avgDays(signedToStartResult),
        avgInvoiceToPaidDays: avgDays(invoiceToPaidResult),
        prevAvgLeadToQuoteDays: round1(prevLeadToQuoteResult[0]?.avg),
        prevAvgLeadToSignedDays: round1(prevLeadToSignedResult[0]?.avg),
        prevAvgSignedToStartDays: avgDays(prevSignedToStartResult),
        prevAvgInvoiceToPaidDays: avgDays(prevInvoiceToPaidResult),
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch dashboard metrics" });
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
