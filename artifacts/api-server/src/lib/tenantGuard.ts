import { db, clientsTable, jobsTable, estimatesTable, invoicesTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";

export async function validateClientOwnership(clientId: number, companyId: number): Promise<boolean> {
  const [client] = await db.select({ id: clientsTable.id }).from(clientsTable).where(and(eq(clientsTable.id, clientId), eq(clientsTable.companyId, companyId)));
  return !!client;
}

export async function validateJobOwnership(jobId: number, companyId: number): Promise<boolean> {
  const [job] = await db.select({ id: jobsTable.id }).from(jobsTable).where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
  return !!job;
}

export async function validateEstimateOwnership(estimateId: number, companyId: number): Promise<boolean> {
  const [estimate] = await db.select({ id: estimatesTable.id }).from(estimatesTable).where(and(eq(estimatesTable.id, estimateId), eq(estimatesTable.companyId, companyId)));
  return !!estimate;
}

export async function validateInvoiceOwnership(invoiceId: number, companyId: number): Promise<boolean> {
  const [invoice] = await db.select({ id: invoicesTable.id }).from(invoicesTable).where(and(eq(invoicesTable.id, invoiceId), eq(invoicesTable.companyId, companyId)));
  return !!invoice;
}
