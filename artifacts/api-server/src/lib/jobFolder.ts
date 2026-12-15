import {
  db,
  jobsTable,
  clientsTable,
  leadsTable,
  estimatesTable,
  jobDocumentsTable,
  jobPhotosTable,
  workersTable,
} from "@workspace/db";
import { eq, and, desc, isNotNull } from "drizzle-orm";

// Shared "Job Folder" data assembly used by BOTH the admin folder route
// (GET /jobs/:jobId/folder in routes/documents.ts) and the worker-portal
// folder route (GET /worker-portal/jobs/:jobId/folder). The query order
// here is load-bearing for the route tests (the db mock shifts one queued
// result per top-level select): job → lead → estimate → permit source →
// documents → photos. Keep that order stable.
//
// This function performs NO redaction — it returns everything, including
// pricing fields. Each route is responsible for stripping what its caller
// must not see (the worker route removes totalValue / estimatedValue /
// estimateId and financial document categories).
export async function fetchJobFolderCore(companyId: number, jobId: number) {
  const [job] = await db
    .select({
      id: jobsTable.id,
      companyId: jobsTable.companyId,
      title: jobsTable.title,
      clientId: jobsTable.clientId,
      jobType: jobsTable.jobType,
      status: jobsTable.status,
      description: jobsTable.description,
      address: jobsTable.address,
      city: jobsTable.city,
      state: jobsTable.state,
      squareFootage: jobsTable.squareFootage,
      concreteDepth: jobsTable.concreteDepth,
      concreteMix: jobsTable.concreteMix,
      estimatedYards: jobsTable.estimatedYards,
      totalValue: jobsTable.totalValue,
      phase: jobsTable.phase,
      startDate: jobsTable.startDate,
      endDate: jobsTable.endDate,
      permitCompletedAt: jobsTable.permitCompletedAt,
      createdAt: jobsTable.createdAt,
      updatedAt: jobsTable.updatedAt,
      clientFirstName: clientsTable.firstName,
      clientLastName: clientsTable.lastName,
      clientEmail: clientsTable.email,
      clientPhone: clientsTable.phone,
    })
    .from(jobsTable)
    .leftJoin(
      clientsTable,
      and(eq(jobsTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)),
    )
    .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
  if (!job) return null;

  const [lead] = await db
    .select({
      id: leadsTable.id,
      rccNumber: leadsTable.rccNumber,
      company: leadsTable.company,
      address: leadsTable.address,
      phone: leadsTable.phone,
      email: leadsTable.email,
      estimatedValue: leadsTable.estimatedValue,
      payout: leadsTable.payout,
      projectedStartDate: leadsTable.projectedStartDate,
      assignedWorkerId: leadsTable.assignedWorkerId,
    })
    .from(leadsTable)
    .where(and(
      eq(leadsTable.companyId, companyId),
      eq(leadsTable.convertedToClientId, job.clientId),
      isNotNull(leadsTable.convertedToClientId),
    ))
    .orderBy(desc(leadsTable.updatedAt), desc(leadsTable.id))
    .limit(1);

  const [estimate] = await db
    .select({ id: estimatesTable.id })
    .from(estimatesTable)
    .where(and(eq(estimatesTable.clientId, job.clientId), eq(estimatesTable.companyId, companyId)))
    .orderBy(desc(estimatesTable.updatedAt), desc(estimatesTable.id))
    .limit(1);

  // Resolve permitNeeded from the *source lead's quote*, the same way the
  // dashboard's GET /permits/pending route does it: join the scheduled
  // lead -> its estimate via (companyId, estimateNumber=rccNumber,
  // clientId=convertedToClientId). This avoids picking up an unrelated
  // newer estimate if the same client has more than one quote.
  const [permitSource] = await db
    .select({ notes: estimatesTable.notes })
    .from(leadsTable)
    .innerJoin(
      estimatesTable,
      and(
        eq(estimatesTable.companyId, leadsTable.companyId),
        eq(estimatesTable.estimateNumber, leadsTable.rccNumber),
        eq(estimatesTable.clientId, leadsTable.convertedToClientId),
      ),
    )
    .where(and(
      eq(leadsTable.companyId, companyId),
      eq(leadsTable.stage, "scheduled"),
      eq(leadsTable.convertedToClientId, job.clientId),
      isNotNull(leadsTable.rccNumber),
    ))
    .orderBy(desc(leadsTable.updatedAt), desc(leadsTable.id))
    .limit(1);

  let permitNeeded = false;
  if (permitSource?.notes && typeof permitSource.notes === "string") {
    try {
      const parsed = JSON.parse(permitSource.notes);
      if (parsed && typeof parsed === "object" && parsed.permitNeeded === true) {
        permitNeeded = true;
      }
    } catch {}
  }

  const docs = await db
    .select()
    .from(jobDocumentsTable)
    .where(and(eq(jobDocumentsTable.jobId, jobId), eq(jobDocumentsTable.companyId, companyId)))
    .orderBy(desc(jobDocumentsTable.createdAt));

  const photos = await db
    .select({
      id: jobPhotosTable.id,
      jobId: jobPhotosTable.jobId,
      workerId: jobPhotosTable.workerId,
      workerName: workersTable.name,
      objectPath: jobPhotosTable.objectPath,
      driveFileId: jobPhotosTable.driveFileId,
      caption: jobPhotosTable.caption,
      visibleToClient: jobPhotosTable.visibleToClient,
      createdAt: jobPhotosTable.createdAt,
    })
    .from(jobPhotosTable)
    .leftJoin(workersTable, eq(jobPhotosTable.workerId, workersTable.id))
    .where(and(eq(jobPhotosTable.jobId, jobId), eq(jobPhotosTable.companyId, companyId)))
    .orderBy(desc(jobPhotosTable.createdAt));

  return { job, lead: lead ?? null, estimateId: estimate?.id ?? null, permitNeeded, docs, photos };
}

export type JobFolderCore = NonNullable<Awaited<ReturnType<typeof fetchJobFolderCore>>>;
