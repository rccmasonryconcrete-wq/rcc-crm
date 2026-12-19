import { db, clientsTable, estimatesTable, invoicesTable, jobDepositsTable, jobsTable } from "@workspace/db";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { depositDue, type DepositDue } from "./connect";

// The steps a project moves through, worked out from the CRM's own records
// (quotes, jobs, deposits, invoices) so the project manager and the client
// page can never disagree with the rest of the app.
export const PROJECT_STEPS = [
  "quote_needed", // contractor: price the request
  "waiting_signature", // client: read and sign
  "deposit", // client: pay the deposit
  "schedule", // contractor: pick a start date
  "scheduled", // nobody: waiting for the day
  "in_progress", // contractor: doing the work
  "final_invoice", // contractor: send the last invoice
  "final_payment", // client: pay it
  "done",
] as const;
export type ProjectStep = (typeof PROJECT_STEPS)[number];
export type WaitingOn = "contractor" | "client" | "nobody";

export const WAITING_ON: Record<ProjectStep, WaitingOn> = {
  quote_needed: "contractor",
  waiting_signature: "client",
  deposit: "client",
  schedule: "contractor",
  scheduled: "nobody",
  in_progress: "contractor",
  final_invoice: "contractor",
  final_payment: "client",
  done: "nobody",
};

export type EstimateFacts = {
  id: number; title: string; status: string; total: number;
  signed: boolean; customerRequest: boolean; depositPercent: number | null;
  createdAt: Date; updatedAt: Date;
};
export type JobFacts = {
  id: number; title: string; status: string; startDate: string | null; totalValue: number | null;
  depositsPaid: number; depositPaidOverride: boolean | null; depositLink: string | null;
  depositEmailSentAt: Date | null; archived: boolean; createdAt: Date; updatedAt: Date;
};
export type InvoiceFacts = { id: number; jobId: number | null; status: string; balance: number; createdAt: Date; updatedAt: Date };

export type Project = {
  clientId: number;
  clientName: string;
  clientFirstName: string;
  clientEmail: string | null;
  portalToken: string | null;
  title: string;
  step: ProjectStep;
  waitingOn: WaitingOn;
  startDate: string | null;
  jobId: number | null;
  estimateId: number | null;
  deposit: DepositDue | null;
  depositLink: string | null;
  depositEmailSentAt: Date | null;
  activityAt: Date;
};

/** Pure decision, newest records first in each list. Null = nothing to track. */
export function decideStep(
  facts: { estimates: EstimateFacts[]; jobs: JobFacts[]; invoices: InvoiceFacts[] },
  defaultDepositPercent: number,
  today: string,
): Pick<Project, "step" | "title" | "startDate" | "jobId" | "estimateId" | "deposit" | "depositLink" | "depositEmailSentAt" | "activityAt"> | null {
  const est = facts.estimates[0];
  const job = facts.jobs.find((j) => j.status !== "cancelled");
  const base = { startDate: null, jobId: null, estimateId: est?.id ?? null, deposit: null, depositLink: null, depositEmailSentAt: null };

  // A newer unsigned quote is a new project, even for a repeat client.
  if (est && !est.signed && (!job || est.createdAt > job.createdAt)) {
    const shared = { ...base, title: est.title, activityAt: est.updatedAt };
    if (est.status === "published") return { ...shared, step: "waiting_signature" };
    if (est.status === "draft" && est.customerRequest) return { ...shared, step: "quote_needed" };
    if (!job) return null;
  }
  if (!job) return est?.signed ? { ...base, title: est.title, activityAt: est.updatedAt, step: "schedule" } : null;

  const signed = facts.estimates.find((e) => e.signed);
  const due = depositDue(job.totalValue ?? signed?.total ?? null, signed?.depositPercent ?? defaultDepositPercent, job.depositsPaid);
  const shared = {
    title: job.title,
    startDate: job.startDate,
    jobId: job.id,
    estimateId: signed?.id ?? null,
    deposit: due,
    depositLink: job.depositLink,
    depositEmailSentAt: job.depositEmailSentAt,
    activityAt: job.updatedAt,
  };
  if (job.status === "completed" || job.archived) {
    // Invoices made for this job, or unattached ones written after it began.
    const invoices = facts.invoices.filter((i) => i.jobId === job.id || (i.jobId == null && i.createdAt >= job.createdAt));
    if (job.archived || (invoices.length > 0 && invoices.every((i) => i.status === "paid" || i.status === "void"))) return { ...shared, step: "done" };
    if (invoices.some((i) => i.status !== "draft" && i.status !== "paid" && i.status !== "void" && i.balance > 0)) return { ...shared, step: "final_payment" };
    return { ...shared, step: "final_invoice" };
  }
  if (job.status === "in_progress" || (job.startDate && job.startDate.slice(0, 10) <= today)) return { ...shared, step: "in_progress" };
  const depositSettled = job.depositPaidOverride ?? due.remainingCents === 0;
  if (!depositSettled) return { ...shared, step: "deposit" };
  return { ...shared, step: job.startDate ? "scheduled" : "schedule" };
}

const ACTIVE_WITHIN_DAYS = 90;

/** Every tracked project for a company, or just one client's. */
export async function loadProjects(
  companyId: number,
  defaultDepositPercent: number,
  today: string,
  onlyClientId?: number,
): Promise<Project[]> {
  const clients = await db
    .select({
      id: clientsTable.id, firstName: clientsTable.firstName, lastName: clientsTable.lastName,
      email: clientsTable.email, portalToken: clientsTable.portalToken,
    })
    .from(clientsTable)
    .where(and(
      eq(clientsTable.companyId, companyId),
      isNull(clientsTable.deletedAt),
      onlyClientId ? eq(clientsTable.id, onlyClientId) : undefined,
    ));
  // Quote notes can hold large signature images, so only the few facts
  // needed are read out of them.
  const estimates = await db
    .select({
      id: estimatesTable.id, clientId: estimatesTable.clientId, title: estimatesTable.title,
      status: estimatesTable.status, total: estimatesTable.total,
      signed: sql<boolean>`COALESCE(${estimatesTable.notes} LIKE '%"clientSignature":"_%', false)`,
      customerRequest: sql<boolean>`COALESCE(${estimatesTable.notes} LIKE '%"_customerRequest":true%', false)`,
      depositPercent: sql<string | null>`substring(${estimatesTable.notes} from '"scheduling": ?([0-9]+(?:[.][0-9]+)?)')`,
      createdAt: estimatesTable.createdAt, updatedAt: estimatesTable.updatedAt,
    })
    .from(estimatesTable)
    .where(and(eq(estimatesTable.companyId, companyId), onlyClientId ? eq(estimatesTable.clientId, onlyClientId) : undefined))
    .orderBy(desc(estimatesTable.createdAt), desc(estimatesTable.id));
  const jobs = await db
    .select({
      id: jobsTable.id, clientId: jobsTable.clientId, title: jobsTable.title, status: jobsTable.status,
      startDate: jobsTable.startDate, totalValue: jobsTable.totalValue,
      depositPaidOverride: jobsTable.depositPaidOverride, depositLink: jobsTable.depositLink,
      depositEmailSentAt: jobsTable.depositEmailSentAt, archivedAt: jobsTable.archivedAt,
      createdAt: jobsTable.createdAt, updatedAt: jobsTable.updatedAt,
    })
    .from(jobsTable)
    .where(and(eq(jobsTable.companyId, companyId), onlyClientId ? eq(jobsTable.clientId, onlyClientId) : undefined))
    .orderBy(desc(jobsTable.createdAt), desc(jobsTable.id));
  const deposits = await db
    .select({ jobId: jobDepositsTable.jobId, total: sql<string>`SUM(${jobDepositsTable.amount})` })
    .from(jobDepositsTable)
    .where(eq(jobDepositsTable.companyId, companyId))
    .groupBy(jobDepositsTable.jobId);
  const invoices = await db
    .select({
      id: invoicesTable.id, clientId: invoicesTable.clientId, jobId: invoicesTable.jobId,
      status: invoicesTable.status, balance: invoicesTable.balance,
      createdAt: invoicesTable.createdAt, updatedAt: invoicesTable.updatedAt,
    })
    .from(invoicesTable)
    .where(and(eq(invoicesTable.companyId, companyId), onlyClientId ? eq(invoicesTable.clientId, onlyClientId) : undefined))
    .orderBy(desc(invoicesTable.createdAt));

  const group = <T extends { clientId: number }>(rows: T[]) => {
    const map = new Map<number, T[]>();
    for (const r of rows) map.set(r.clientId, [...(map.get(r.clientId) ?? []), r]);
    return map;
  };
  const byJob = new Map(deposits.map((d) => [d.jobId, Number(d.total)]));
  const est = group(estimates);
  const job = group(jobs);
  const inv = group(invoices);
  const oldest = Date.now() - ACTIVE_WITHIN_DAYS * 86_400_000;

  const out: Project[] = [];
  for (const c of clients) {
    const decided = decideStep(
      {
        estimates: (est.get(c.id) ?? []).map((e) => ({
          ...e, total: Number(e.total), depositPercent: e.depositPercent == null ? null : Math.min(100, Number(e.depositPercent)),
        })),
        jobs: (job.get(c.id) ?? []).map((j) => ({
          ...j, totalValue: j.totalValue == null ? null : Number(j.totalValue),
          depositsPaid: byJob.get(j.id) ?? 0, archived: j.archivedAt != null,
        })),
        invoices: (inv.get(c.id) ?? []).map((i) => ({ ...i, balance: Number(i.balance) })),
      },
      defaultDepositPercent,
      today,
    );
    if (!decided || (!onlyClientId && decided.activityAt.getTime() < oldest)) continue;
    out.push({
      ...decided,
      clientId: c.id,
      clientName: `${c.firstName} ${c.lastName}`.trim(),
      clientFirstName: c.firstName,
      clientEmail: c.email?.trim() || null,
      portalToken: c.portalToken,
      waitingOn: WAITING_ON[decided.step],
    });
  }
  return out;
}
