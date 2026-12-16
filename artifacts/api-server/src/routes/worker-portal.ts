import { Router, type IRouter, type Request, type Response } from "express";
import multer from "multer";
import { z } from "zod";
import { db, workersTable, jobsTable, jobPhotosTable, jobExpensesTable, clientsTable, leadsTable, leadAttachmentsTable, leadAssignmentsTable, jobRequestsTable, notificationsTable, estimatesTable, companiesTable, timeEntriesTable, timesheetApprovalsTable, payrollRunsTable } from "@workspace/db";
import { eq, desc, and, sql, isNull, gte, lt, asc, inArray } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { fetchJobFolderCore } from "../lib/jobFolder";
import {
  paidMinutes,
  splitOvertime,
  entryFlags,
  weekStartOf,
  weekEndOf,
  isValidWeekStart,
  easternWeekBoundsUtc,
  easternMidnightUtc,
  easternDateOf,
} from "../lib/timesheets";
import { uploadFileToJobFolder, deleteFileFromDrive } from "../lib/googleDrive";
import { findDuplicateExpense } from "../lib/dedup";
import { readQuotePhotos } from "../lib/quotePhotos";
import {
  buildStaleRowConflict,
  bumpRowUpdatedAtIfFresh,
} from "../lib/rowConcurrency";
import {
  expectedUpdatedAtZ,
  CreateWorkerJobRequestBody,
  ListWorkerOpenJobsResponse,
  GetWorkerOpenJobResponse,
  ListWorkerJobRequestsResponse,
} from "@workspace/api-zod";
import { validateBody } from "../lib/validateBody";
import { paramString } from "../lib/requireString";
import { createDraftInvoiceForCompletedLead } from "../lib/completedLeadInvoice";
import { resolveWorkerPayout, getCompanySubPayoutPercent } from "../lib/payout";
import { hashPassword, verifyPassword } from "../lib/passwords";
import {
  lockedForSeconds,
  lockedResponse,
  recordLoginFailure,
  clearLoginFailures,
} from "../lib/loginRateLimit";

// Worker login: email + personal password. `pin` is still accepted as an
// alias for the credential field so older clients fail gracefully into the
// password-setup flow instead of a validation error.
const WorkerLoginBody = z
  .object({
    email: z.string().min(1, "email and password are required"),
    password: z.string().min(1).optional(),
    pin: z.string().min(1).optional(),
  })
  .refine((b) => Boolean(b.password || b.pin), { message: "email and password are required" });

// First-login password setup. The setup code is the one-time, high-entropy
// code the employer was shown when creating the worker (or when resetting
// credentials on the Workers screen). Only works while the worker has no
// password yet, and the code is consumed on success.
const WorkerSetupPasswordBody = z.object({
  email: z.string().min(1, "email is required"),
  setupCode: z.string().min(1, "setup code is required"),
  newPassword: z.string().min(8, "Password must be at least 8 characters"),
});

// Multipart bodies — non-file fields arrive as strings, so we describe them
// as strings here and let `expectedUpdatedAtZ` coerce the timestamp.
const WorkerPhotoUploadBody = z.object({
  expectedUpdatedAt: expectedUpdatedAtZ,
  caption: z.string().nullish(),
});

const WorkerReceiptUploadBody = z.object({
  expectedUpdatedAt: expectedUpdatedAtZ,
});

// Worker-portal flavour of the expense create body. Same shape as the
// admin route minus `workerId` — the worker is taken from the bearer token,
// so accepting an explicit workerId here would be a privilege-escalation
// footgun.
const WorkerCreateExpenseBody = z.object({
  expectedUpdatedAt: expectedUpdatedAtZ,
  category: z.enum(["materials", "labor", "overhead", "profit", "tax"]),
  description: z.string().min(1, "description is required"),
  amount: z.coerce.number().refine((n) => Number.isFinite(n), {
    message: "amount must be a finite number",
  }),
  date: z.string().min(1, "date is required"),
  notes: z.string().nullish(),
  receiptObjectPath: z.string().nullish(),
  receiptDriveFileId: z.string().nullish(),
});

const WorkerLeadAttachmentBody = z.preprocess(
  (v) => v ?? {},
  z.object({ notes: z.string().nullish() }),
);

const STALE_PHOTO_MESSAGE =
  "These photos were modified by someone else. Reload to see the latest changes.";

const STALE_EXPENSE_MESSAGE =
  "These expenses were modified by someone else. Reload to see the latest changes.";

function buildStaleJobPhotoConflict(jobId: number, companyId: number) {
  return buildStaleRowConflict(jobsTable, jobId, companyId, STALE_PHOTO_MESSAGE);
}

function buildStaleJobExpenseConflict(jobId: number, companyId: number) {
  return buildStaleRowConflict(jobsTable, jobId, companyId, STALE_EXPENSE_MESSAGE);
}

const router: IRouter = Router();
const workerUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/heic"]);
const MAX_PHOTO_SIZE_BYTES = 20 * 1024 * 1024;

const ALLOWED_ATTACHMENT_TYPES = new Set([
  "image/jpeg", "image/png", "image/gif", "image/webp", "image/heic",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain", "text/csv",
]);

function attachmentKindFromMime(mime: string): "photo" | "document" {
  return mime.startsWith("image/") ? "photo" : "document";
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "file";
}

function getWorkerFromAuthHeader(authHeader?: string): string | null {
  if (!authHeader?.startsWith("Bearer ")) return null;
  return authHeader.slice(7);
}

async function resolveWorkerFromToken(token: string) {
  const [worker] = await db
    .select()
    .from(workersTable)
    .where(eq(workersTable.token, token));
  return worker ?? null;
}

async function requireActiveMarketplaceWorker(req: Request, res: Response) {
  const token = getWorkerFromAuthHeader(req.headers.authorization);
  if (!token) {
    res.status(401).json({ error: "Unauthorized" });
    return null;
  }
  const worker = await resolveWorkerFromToken(token);
  if (!worker) {
    res.status(401).json({ error: "Invalid token" });
    return null;
  }
  if (worker.status !== "active") {
    res.status(403).json({ error: "Account is inactive" });
    return null;
  }
  return worker;
}

const WorkerMarketplaceRequestBody = CreateWorkerJobRequestBody.superRefine((body, ctx) => {
  if (body.pricingChoice === "own_bid" && body.ownBidAmount == null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["ownBidAmount"],
      message: "ownBidAmount is required when pricingChoice is own_bid",
    });
  }
  if (body.pricingChoice === "company_pricing" && body.ownBidAmount != null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["ownBidAmount"],
      message: "ownBidAmount must be omitted when pricingChoice is company_pricing",
    });
  }
});

const OPEN_JOB_STATUSES = ["pending", "scheduled", "active", "in_progress"] as const;
const openJobIsUnassigned = sql<boolean>`
  NOT EXISTS (
    SELECT 1
    FROM lead_assignments marketplace_assignment
    INNER JOIN leads marketplace_lead
      ON marketplace_lead.id = marketplace_assignment.lead_id
      AND marketplace_lead.company_id = marketplace_assignment.company_id
    WHERE marketplace_assignment.company_id = ${jobsTable.companyId}
      AND marketplace_lead.converted_to_client_id = ${jobsTable.clientId}
      AND marketplace_lead.superseded_by_lead_id IS NULL
      AND marketplace_lead.archived_at IS NULL
  )
`;

const safeOpenJobSelection = {
  id: jobsTable.id,
  jobType: jobsTable.jobType,
  status: jobsTable.status,
  scopeOfWork: jobsTable.description,
  city: jobsTable.city,
  state: jobsTable.state,
  phase: jobsTable.phase,
  startDate: jobsTable.startDate,
  endDate: jobsTable.endDate,
  squareFootage: jobsTable.squareFootage,
  concreteDepth: jobsTable.concreteDepth,
  concreteMix: jobsTable.concreteMix,
  estimatedYards: jobsTable.estimatedYards,
};

const marketplaceOpenJobSelection = {
  ...safeOpenJobSelection,
  jobAddress: jobsTable.address,
  clientCity: clientsTable.city,
  clientState: clientsTable.state,
  clientAddress: clientsTable.address,
};

function numberOrNull(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function cityStateFromAddress(address: string | null | undefined): {
  city: string | null;
  state: string | null;
} {
  if (!address) return { city: null, state: null };
  const parts = address
    .split(/[,\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return { city: null, state: null };
  const stateMatch = parts.at(-1)?.match(/^([A-Za-z]{2})(?:\s+\d{5}(?:-\d{4})?)?$/);
  if (!stateMatch) return { city: null, state: null };
  return {
    city: parts.at(-2) ?? null,
    state: stateMatch[1].toUpperCase(),
  };
}

function formatSafeOpenJob<
  T extends {
    id: number;
    jobType: string;
    status: string;
    scopeOfWork?: string | null;
    city?: string | null;
    state?: string | null;
    jobAddress?: string | null;
    clientCity?: string | null;
    clientState?: string | null;
    clientAddress?: string | null;
    phase?: string | null;
    startDate?: string | null;
    endDate?: string | null;
    squareFootage?: string | number | null;
    concreteDepth?: string | number | null;
    concreteMix?: string | null;
    estimatedYards?: string | number | null;
  },
>(job: T, latestRequestStatus: string | null) {
  const parsedJobLocation = cityStateFromAddress(job.jobAddress);
  const parsedClientLocation = cityStateFromAddress(job.clientAddress);
  return {
    id: job.id,
    jobType: job.jobType,
    status: job.status,
    scopeOfWork: job.scopeOfWork?.trim() || null,
    city: job.city?.trim()
      || parsedJobLocation.city
      || job.clientCity?.trim()
      || parsedClientLocation.city
      || null,
    state: job.state?.trim()
      || parsedJobLocation.state
      || job.clientState?.trim()
      || parsedClientLocation.state
      || null,
    phase: job.phase ?? null,
    startDate: job.startDate ?? null,
    endDate: job.endDate ?? null,
    squareFootage: numberOrNull(job.squareFootage),
    concreteDepth: numberOrNull(job.concreteDepth),
    concreteMix: job.concreteMix ?? null,
    estimatedYards: numberOrNull(job.estimatedYards),
    latestRequestStatus,
  };
}

// Resolve the request to a worker AND require their role to be one of the
// admin-equivalent roles that can see company-wide data through the PM
// section of the worker portal. Foremen now share PM-section access with
// project managers so they can use the same dashboard + navigation.
//
// Writes a 401/403 response and returns null when the caller isn't
// allowed; the route handler must `return` immediately in that case.
const PM_ROLES = new Set(["project_manager", "foreman"]);
async function requireWorkerPM(req: Request, res: Response) {
  const token = getWorkerFromAuthHeader(req.headers.authorization);
  if (!token) { res.status(401).json({ error: "Unauthorized" }); return null; }
  const worker = await resolveWorkerFromToken(token);
  if (!worker) { res.status(401).json({ error: "Invalid token" }); return null; }
  if (!PM_ROLES.has(worker.role)) {
    res.status(403).json({ error: "Project Manager access required" });
    return null;
  }
  return worker;
}

function workerLoginPayload(worker: typeof workersTable.$inferSelect) {
  // Surface `role` so the worker-portal UI can branch its layout (e.g.
  // hide the payout card for plain members) without a second round-trip.
  return {
    token: worker.token,
    name: worker.name,
    workerId: worker.id,
    companyId: worker.companyId,
    role: worker.role,
  };
}

router.post("/worker-portal/login", async (req, res) => {
  try {
    const parsed = validateBody(req, res, WorkerLoginBody);
    if (!parsed) return;
    const { email } = parsed;
    const credential = parsed.password ?? parsed.pin ?? "";

    const locked = await lockedForSeconds("worker-login", email);
    if (locked > 0) {
      res.status(429).json(lockedResponse(locked));
      return;
    }

    const workers = await db
      .select()
      .from(workersTable)
      .where(eq(workersTable.email, email));
    if (workers.length === 0) {
      await recordLoginFailure("worker-login", email);
      res.status(401).json({ error: "Invalid email or password" });
      return;
    }
    const activeWorker = workers.find((w) => w.status === "active");
    if (!activeWorker) {
      res.status(403).json({ error: "Account is inactive" });
      return;
    }

    // No personal password yet: the worker must complete first-login
    // setup (choose a password using the PIN their employer gave them).
    // We deliberately do NOT accept the PIN itself as a login credential.
    if (!activeWorker.passwordHash) {
      res.status(409).json({ error: "Password setup required", setupRequired: true });
      return;
    }

    if (!verifyPassword(credential, activeWorker.passwordHash)) {
      await recordLoginFailure("worker-login", email);
      res.status(401).json({ error: "Invalid email or password" });
      return;
    }

    await clearLoginFailures("worker-login", email);
    res.json(workerLoginPayload(activeWorker));
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Login failed" });
  }
});

// One-time password setup for a worker who has no password yet. Verifies
// the high-entropy setup code the admin issued (scrypt setup_code_hash),
// then atomically consumes the code while storing the new password hash so
// the code can never be redeemed twice, and logs the worker straight in.
router.post("/worker-portal/setup-password", async (req, res) => {
  try {
    const parsed = validateBody(req, res, WorkerSetupPasswordBody);
    if (!parsed) return;
    const { email, setupCode, newPassword } = parsed;

    const locked = await lockedForSeconds("worker-setup", email);
    if (locked > 0) {
      res.status(429).json(lockedResponse(locked));
      return;
    }

    const workers = await db
      .select()
      .from(workersTable)
      .where(eq(workersTable.email, email));
    const activeWorker = workers.find((w) => w.status === "active");
    if (!activeWorker) {
      await recordLoginFailure("worker-setup", email);
      res.status(401).json({ error: "Invalid email or setup code" });
      return;
    }
    if (activeWorker.passwordHash) {
      res.status(409).json({ error: "A password is already set for this account. Sign in with your password." });
      return;
    }

    if (!activeWorker.setupCodeHash || !verifyPassword(setupCode, activeWorker.setupCodeHash)) {
      await recordLoginFailure("worker-setup", email);
      res.status(401).json({ error: "Invalid email or setup code" });
      return;
    }

    // Consume the setup code atomically with setting the password: the
    // conditional WHERE means two concurrent redemptions can't both win,
    // and a redeemed code can never be replayed.
    const consumed = await db
      .update(workersTable)
      .set({ passwordHash: hashPassword(newPassword), setupCodeHash: null, updatedAt: new Date() })
      .where(and(
        eq(workersTable.id, activeWorker.id),
        eq(workersTable.setupCodeHash, activeWorker.setupCodeHash),
        isNull(workersTable.passwordHash),
      ))
      .returning({ id: workersTable.id });
    if (consumed.length === 0) {
      res.status(409).json({ error: "This setup code has already been used. Ask your employer for a new one." });
      return;
    }

    await clearLoginFailures("worker-setup", email);
    await clearLoginFailures("worker-login", email);
    res.json(workerLoginPayload(activeWorker));
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Password setup failed" });
  }
});

// Signed-in password change for a worker who already has a password.
// Verifies the current password before storing the new scrypt hash;
// wrong-current attempts are rate-limited like login.
const WorkerChangePasswordBody = z.object({
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(8, "Password must be at least 8 characters"),
});

router.post("/worker-portal/change-password", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }

    const parsed = validateBody(req, res, WorkerChangePasswordBody);
    if (!parsed) return;
    const { currentPassword, newPassword } = parsed;

    if (!worker.passwordHash) {
      res.status(409).json({ error: "Password setup required", setupRequired: true });
      return;
    }

    const scope = "worker-change-password";
    const limiterKey = worker.email;
    const locked = await lockedForSeconds(scope, limiterKey);
    if (locked > 0) {
      res.status(429).json(lockedResponse(locked));
      return;
    }

    if (!verifyPassword(currentPassword, worker.passwordHash)) {
      await recordLoginFailure(scope, limiterKey);
      res.status(401).json({ error: "Current password is incorrect" });
      return;
    }

    await db
      .update(workersTable)
      .set({ passwordHash: hashPassword(newPassword), updatedAt: new Date() })
      .where(eq(workersTable.id, worker.id));

    await clearLoginFailures(scope, limiterKey);
    await clearLoginFailures("worker-login", worker.email);
    res.json({ success: true });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Password change failed" });
  }
});

// List notifications targeted at the calling worker. Mirrors the admin
// notifications feed but filters to rows whose `worker_id` is the bearer
// token's worker. Worker-targeted notifications are emitted when a crew
// member is added/removed from a scheduled lead and when another crew
// member marks a shared job complete. See task #262.
router.get("/worker-portal/notifications", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }

    const rows = await db
      .select()
      .from(notificationsTable)
      .where(and(
        eq(notificationsTable.companyId, worker.companyId),
        eq(notificationsTable.workerId, worker.id),
      ))
      .orderBy(desc(notificationsTable.createdAt));
    res.json(rows);
  } catch (err) {
    console.error("Worker portal list notifications failed:", err);
    res.status(500).json({ error: "Failed to load notifications" });
  }
});

router.post("/worker-portal/notifications/:id/read", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }

    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      res.status(400).json({ error: "Invalid notification id" });
      return;
    }

    const updated = await db
      .update(notificationsTable)
      .set({ readAt: new Date() })
      .where(and(
        eq(notificationsTable.id, id),
        eq(notificationsTable.companyId, worker.companyId),
        eq(notificationsTable.workerId, worker.id),
      ))
      .returning({ id: notificationsTable.id, readAt: notificationsTable.readAt });
    if (updated.length === 0) {
      res.status(404).json({ error: "Notification not found" });
      return;
    }
    res.json({ success: true, readAt: updated[0].readAt });
  } catch (err) {
    console.error("Worker portal mark notification read failed:", err);
    res.status(500).json({ error: "Failed to mark notification read" });
  }
});

router.post("/worker-portal/notifications/read-all", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }

    const updated = await db
      .update(notificationsTable)
      .set({ readAt: new Date() })
      .where(and(
        eq(notificationsTable.companyId, worker.companyId),
        eq(notificationsTable.workerId, worker.id),
        isNull(notificationsTable.readAt),
      ))
      .returning({ id: notificationsTable.id });
    res.json({ success: true, updated: updated.length });
  } catch (err) {
    console.error("Worker portal mark all notifications read failed:", err);
    res.status(500).json({ error: "Failed to mark notifications read" });
  }
});

router.get("/worker-portal/me", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    res.json({
      id: worker.id,
      name: worker.name,
      email: worker.email,
      status: worker.status,
      // The frontend uses this to gate visibility of the payout amount,
      // the "Mark Complete" button, and (later) other role-only controls.
      role: worker.role,
      classification: worker.classification,
      hourlyRate: worker.hourlyRate,
      federalWithholdingPercent: worker.federalWithholdingPercent,
      // Tax form metadata so the worker can see whether they already have
      // a W-4/W-9 on file and replace/view it themselves. We only ever
      // expose the worker's OWN tax form here — never anyone else's.
      taxFormDriveFileId: worker.taxFormDriveFileId,
      taxFormFileName: worker.taxFormFileName,
      taxFormMimeType: worker.taxFormMimeType,
      taxFormKind: worker.taxFormKind,
      taxFormUploadedAt: worker.taxFormUploadedAt,
    });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch worker info" });
  }
});

// Completed vs pending assigned-job counts for the worker dashboard stat
// cards. "Jobs" here means assigned leads — the same rows the worker's
// GET /worker-portal/leads list is built from: a lead counts for this
// worker when they have a lead_assignments row for it. Pending = still in
// the "scheduled" stage (work to do), completed = moved to "completed".
// Superseded leads are excluded from both counts, mirroring the list's
// visibility rules, and other stages (new/rtp) are not counted at all —
// those aren't the worker's assigned work yet.
router.get("/worker-portal/stats", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }

    const [row] = await db
      .select({
        completedJobs: sql<number>`count(*) filter (where ${leadsTable.stage} = 'completed')`,
        pendingJobs: sql<number>`count(*) filter (where ${leadsTable.stage} = 'scheduled')`,
      })
      .from(leadsTable)
      .innerJoin(
        leadAssignmentsTable,
        and(
          eq(leadAssignmentsTable.leadId, leadsTable.id),
          eq(leadAssignmentsTable.companyId, leadsTable.companyId),
          eq(leadAssignmentsTable.workerId, worker.id),
        ),
      )
      .where(and(
        eq(leadsTable.companyId, worker.companyId),
        isNull(leadsTable.supersededByLeadId),
      ));

    // count(*) comes back as a string from pg — normalize to numbers so the
    // client can render the values without coercion.
    res.json({
      completedJobs: Number(row?.completedJobs ?? 0),
      pendingJobs: Number(row?.pendingJobs ?? 0),
    });
  } catch (err) {
    console.error("Worker portal stats fetch failed:", err);
    res.status(500).json({ error: "Failed to load stats" });
  }
});

// Worker self-edit of their payroll profile. Classification (W2 vs 1099)
// is deliberately NOT accepted here — only admins may change it (from the
// admin Workers screen), since it drives time-clock access, tax forms,
// and how payroll is computed. Unknown keys are stripped by zod, so a
// request that still sends `classification` simply has it ignored.
const WorkerPortalProfileUpdate = z.object({
  hourlyRate: z.coerce.number().min(0).max(10000).optional(),
  federalWithholdingPercent: z.coerce.number().min(0).max(100).optional(),
});

router.patch("/worker-portal/me", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    const parsed = validateBody(req, res, WorkerPortalProfileUpdate);
    if (!parsed) return;
    if (parsed.hourlyRate === undefined && parsed.federalWithholdingPercent === undefined) {
      res.status(400).json({ error: "Nothing to update" });
      return;
    }
    const updates: {
      hourlyRate?: string;
      federalWithholdingPercent?: string;
      updatedAt: Date;
    } = { updatedAt: new Date() };
    if (parsed.hourlyRate !== undefined) updates.hourlyRate = String(parsed.hourlyRate);
    if (parsed.federalWithholdingPercent !== undefined) updates.federalWithholdingPercent = String(parsed.federalWithholdingPercent);
    const [updated] = await db
      .update(workersTable)
      .set(updates)
      .where(eq(workersTable.id, worker.id))
      .returning({
        id: workersTable.id,
        name: workersTable.name,
        email: workersTable.email,
        status: workersTable.status,
        role: workersTable.role,
        classification: workersTable.classification,
        hourlyRate: workersTable.hourlyRate,
        federalWithholdingPercent: workersTable.federalWithholdingPercent,
      });
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update profile" });
  }
});

// ---------------------------------------------------------------------------
// Worker self-service tax form (W-4 / W-9) upload + remove. The admin-side
// counterpart lives in routes/workers.ts; both touch the same `workersTable`
// columns and Drive folder so admins continue to see/replace/remove the
// file as before. Workers can only ever act on their OWN row — the token
// resolves to a worker id and we scope every query by it, never trusting
// any worker id from the URL.
// ---------------------------------------------------------------------------
const TAX_FORM_FOLDER_TITLE = "Tax Forms";
const ALLOWED_TAX_FORM_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
]);
const MAX_TAX_FORM_BYTES = 10 * 1024 * 1024;
const taxFormUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_TAX_FORM_BYTES },
});

router.post(
  "/worker-portal/me/tax-form/upload",
  taxFormUpload.single("file"),
  async (req, res) => {
    try {
      const token = getWorkerFromAuthHeader(req.headers.authorization);
      if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
      const worker = await resolveWorkerFromToken(token);
      if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }

      const file = req.file;
      if (!file) { res.status(400).json({ error: "No file provided" }); return; }
      if (!ALLOWED_TAX_FORM_TYPES.has(file.mimetype)) {
        res.status(415).json({ error: `Unsupported file type: ${file.mimetype}` });
        return;
      }
      if (file.size > MAX_TAX_FORM_BYTES) {
        res.status(413).json({ error: "File too large (max 10 MB)" });
        return;
      }

      // Same kind-from-classification rule as the admin route: W2 → W-4,
      // 1099 → W-9, anything else → 400 so we never mislabel the file.
      let kind: "w4" | "w9";
      if (worker.classification === "w2") kind = "w4";
      else if (worker.classification === "1099") kind = "w9";
      else {
        res.status(400).json({ error: "Set your classification before uploading a tax form" });
        return;
      }

      const oldDriveFileId = worker.taxFormDriveFileId;
      const driveFileName = `${kind}_${sanitizeFilename(worker.name)}_${Date.now()}_${sanitizeFilename(file.originalname)}`;
      const { driveFileId } = await uploadFileToJobFolder(
        worker.companyId,
        null,
        TAX_FORM_FOLDER_TITLE,
        file.buffer,
        driveFileName,
        file.mimetype,
      );

      try {
        const [updated] = await db
          .update(workersTable)
          .set({
            taxFormDriveFileId: driveFileId,
            taxFormFileName: file.originalname,
            taxFormMimeType: file.mimetype,
            taxFormKind: kind,
            taxFormUploadedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(and(eq(workersTable.id, worker.id), eq(workersTable.companyId, worker.companyId)))
          .returning({
            taxFormDriveFileId: workersTable.taxFormDriveFileId,
            taxFormFileName: workersTable.taxFormFileName,
            taxFormMimeType: workersTable.taxFormMimeType,
            taxFormKind: workersTable.taxFormKind,
            taxFormUploadedAt: workersTable.taxFormUploadedAt,
          });

        if (oldDriveFileId && oldDriveFileId !== driveFileId) {
          try { await deleteFileFromDrive(oldDriveFileId); } catch (cleanupErr) {
            console.warn("Failed to remove previous tax form from Drive:", cleanupErr);
          }
        }

        res.status(201).json(updated);
      } catch (dbErr) {
        // Roll back the just-uploaded Drive file if the DB update fails so
        // we don't leak an orphaned upload.
        try { await deleteFileFromDrive(driveFileId); } catch (cleanupErr) {
          console.warn("Failed to clean up orphaned tax form upload:", cleanupErr);
        }
        throw dbErr;
      }
    } catch (err: unknown) {
      console.error("Worker portal tax form upload failed:", err);
      res.status(500).json({ error: "Failed to upload tax form" });
    }
  },
);

router.delete("/worker-portal/me/tax-form", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }

    const oldDriveFileId = worker.taxFormDriveFileId;
    await db
      .update(workersTable)
      .set({
        taxFormDriveFileId: null,
        taxFormFileName: null,
        taxFormMimeType: null,
        taxFormKind: null,
        taxFormUploadedAt: null,
        updatedAt: new Date(),
      })
      .where(and(eq(workersTable.id, worker.id), eq(workersTable.companyId, worker.companyId)));

    if (oldDriveFileId) {
      try { await deleteFileFromDrive(oldDriveFileId); } catch (cleanupErr) {
        console.warn("Failed to remove tax form from Drive:", cleanupErr);
      }
    }

    res.json({ success: true });
  } catch (err: unknown) {
    console.error("Worker portal tax form delete failed:", err);
    res.status(500).json({ error: "Failed to remove tax form" });
  }
});

// NOTE: the worker-portal insurance-document routes were removed on
// purpose (Aug 2026) — company insurance certificates are admin-only now
// and live solely under the admin Settings routes in routes/auth.ts.

router.get("/worker-portal/jobs", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    const jobs = await db
      .select({
        id: jobsTable.id,
        title: jobsTable.title,
        status: jobsTable.status,
        jobType: jobsTable.jobType,
        address: jobsTable.address,
        city: jobsTable.city,
        state: jobsTable.state,
        startDate: jobsTable.startDate,
        endDate: jobsTable.endDate,
        phase: jobsTable.phase,
        updatedAt: jobsTable.updatedAt,
        clientFirstName: clientsTable.firstName,
        clientLastName: clientsTable.lastName,
      })
      .from(jobsTable)
      .leftJoin(clientsTable, eq(jobsTable.clientId, clientsTable.id))
      .where(and(eq(jobsTable.status, "active"), eq(jobsTable.companyId, worker.companyId)))
      .orderBy(desc(jobsTable.createdAt));
    res.json(jobs.map((j) => ({ ...j, updatedAt: j.updatedAt.toISOString() })));
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch jobs" });
  }
});

// Dedicated marketplace projection. Do not expand this select with client,
// title/address, pricing, media, notes, or normal job-folder fields: this API
// is the privacy boundary for workers who have not yet been assigned.
router.get("/worker-portal/open-jobs", async (req, res) => {
  try {
    const worker = await requireActiveMarketplaceWorker(req, res);
    if (!worker) return;

    const rows = await db
      .select({
        ...marketplaceOpenJobSelection,
        latestRequestStatus: sql<string | null>`(
          SELECT marketplace_request.status
          FROM job_requests marketplace_request
          WHERE marketplace_request.company_id = ${worker.companyId}
            AND marketplace_request.job_id = ${jobsTable.id}
            AND marketplace_request.worker_id = ${worker.id}
          ORDER BY marketplace_request.created_at DESC, marketplace_request.id DESC
          LIMIT 1
        )`,
      })
      .from(jobsTable)
      .leftJoin(
        clientsTable,
        and(
          eq(clientsTable.id, jobsTable.clientId),
          eq(clientsTable.companyId, jobsTable.companyId),
        ),
      )
      .where(and(
        eq(jobsTable.companyId, worker.companyId),
        isNull(jobsTable.archivedAt),
        inArray(jobsTable.status, OPEN_JOB_STATUSES),
        openJobIsUnassigned,
      ))
      .orderBy(asc(jobsTable.startDate), desc(jobsTable.createdAt));

    const response = ListWorkerOpenJobsResponse.parse(
      rows.map((job) => formatSafeOpenJob(job, job.latestRequestStatus)),
    );
    res.json(response);
  } catch (_err: unknown) {
    res.status(500).json({ error: "Failed to fetch open jobs" });
  }
});

router.get("/worker-portal/open-jobs/:jobId", async (req, res) => {
  try {
    const worker = await requireActiveMarketplaceWorker(req, res);
    if (!worker) return;
    const jobId = Number(paramString(req.params.jobId));
    if (!Number.isInteger(jobId) || jobId <= 0) {
      res.status(404).json({ error: "Open job not found" });
      return;
    }

    const [job] = await db
      .select({
        ...marketplaceOpenJobSelection,
        latestRequestStatus: sql<string | null>`(
          SELECT marketplace_request.status
          FROM job_requests marketplace_request
          WHERE marketplace_request.company_id = ${worker.companyId}
            AND marketplace_request.job_id = ${jobsTable.id}
            AND marketplace_request.worker_id = ${worker.id}
          ORDER BY marketplace_request.created_at DESC, marketplace_request.id DESC
          LIMIT 1
        )`,
      })
      .from(jobsTable)
      .leftJoin(
        clientsTable,
        and(
          eq(clientsTable.id, jobsTable.clientId),
          eq(clientsTable.companyId, jobsTable.companyId),
        ),
      )
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, worker.companyId),
        isNull(jobsTable.archivedAt),
        inArray(jobsTable.status, OPEN_JOB_STATUSES),
        openJobIsUnassigned,
      ));

    if (!job) {
      // Same response for cross-company and no-longer-open IDs.
      res.status(404).json({ error: "Open job not found" });
      return;
    }
    res.json(GetWorkerOpenJobResponse.parse(formatSafeOpenJob(job, job.latestRequestStatus)));
  } catch (_err: unknown) {
    res.status(500).json({ error: "Failed to fetch open job" });
  }
});

router.get("/worker-portal/job-requests", async (req, res) => {
  try {
    const worker = await requireActiveMarketplaceWorker(req, res);
    if (!worker) return;
    const rows = await db
      .select({
        id: jobRequestsTable.id,
        jobId: jobRequestsTable.jobId,
        pricingChoice: jobRequestsTable.pricingChoice,
        ownBidAmount: jobRequestsTable.ownBidAmount,
        status: jobRequestsTable.status,
        decidedAt: jobRequestsTable.decidedAt,
        createdAt: jobRequestsTable.createdAt,
        jobType: jobsTable.jobType,
        city: jobsTable.city,
        state: jobsTable.state,
        phase: jobsTable.phase,
        startDate: jobsTable.startDate,
        endDate: jobsTable.endDate,
      })
      .from(jobRequestsTable)
      .innerJoin(
        jobsTable,
        and(
          eq(jobsTable.id, jobRequestsTable.jobId),
          eq(jobsTable.companyId, jobRequestsTable.companyId),
        ),
      )
      .where(and(
        eq(jobRequestsTable.companyId, worker.companyId),
        eq(jobRequestsTable.workerId, worker.id),
      ))
      .orderBy(desc(jobRequestsTable.createdAt));

    res.json(ListWorkerJobRequestsResponse.parse(rows.map((row) => ({
      ...row,
      ownBidAmount: numberOrNull(row.ownBidAmount),
    }))));
  } catch (_err: unknown) {
    res.status(500).json({ error: "Failed to fetch job requests" });
  }
});

router.post("/worker-portal/open-jobs/:jobId/requests", async (req, res) => {
  try {
    const worker = await requireActiveMarketplaceWorker(req, res);
    if (!worker) return;
    const jobId = Number(paramString(req.params.jobId));
    if (!Number.isInteger(jobId) || jobId <= 0) {
      res.status(404).json({ error: "Open job not found" });
      return;
    }
    const body = validateBody(req, res, WorkerMarketplaceRequestBody);
    if (!body) return;

    const created = await db.transaction(async (tx) => {
      // Acceptance locks this same job row. Taking the lock before the final
      // open check prevents a request being inserted just after another
      // worker was assigned.
      const [lockedJob] = await tx
        .select(safeOpenJobSelection)
        .from(jobsTable)
        .where(and(
          eq(jobsTable.id, jobId),
          eq(jobsTable.companyId, worker.companyId),
        ))
        .for("update");
      if (!lockedJob) return { kind: "not_found" as const };

      const [stillOpen] = await tx
        .select({ id: jobsTable.id })
        .from(jobsTable)
        .where(and(
          eq(jobsTable.id, jobId),
          eq(jobsTable.companyId, worker.companyId),
          isNull(jobsTable.archivedAt),
          inArray(jobsTable.status, OPEN_JOB_STATUSES),
          openJobIsUnassigned,
        ));
      if (!stillOpen) return { kind: "unavailable" as const };

      const [request] = await tx
        .insert(jobRequestsTable)
        .values({
          companyId: worker.companyId,
          jobId,
          workerId: worker.id,
          pricingChoice: body.pricingChoice,
          ownBidAmount: body.pricingChoice === "own_bid"
            ? String(body.ownBidAmount)
            : null,
          status: "pending",
        })
        .returning();
      return { kind: "created" as const, request, job: lockedJob };
    });

    if (created.kind === "not_found") {
      res.status(404).json({ error: "Open job not found" });
      return;
    }
    if (created.kind === "unavailable") {
      res.status(409).json({ error: "This job is no longer open" });
      return;
    }
    res.status(201).json(ListWorkerJobRequestsResponse.element.parse({
      id: created.request.id,
      jobId: created.request.jobId,
      pricingChoice: created.request.pricingChoice,
      ownBidAmount: numberOrNull(created.request.ownBidAmount),
      status: created.request.status,
      decidedAt: created.request.decidedAt,
      createdAt: created.request.createdAt,
      jobType: created.job.jobType,
      city: created.job.city,
      state: created.job.state,
      phase: created.job.phase,
      startDate: created.job.startDate,
      endDate: created.job.endDate,
    }));
  } catch (err: unknown) {
    if (
      typeof err === "object"
      && err !== null
      && "code" in err
      && (err as { code?: string }).code === "23505"
    ) {
      res.status(409).json({ error: "You already have a pending request for this job" });
      return;
    }
    res.status(500).json({ error: "Failed to submit job request" });
  }
});

// Scheduled leads (a.k.a. "jobs" in the worker's vocabulary) that an admin
// has explicitly assigned to the authenticated worker. Pricing fields are
// deliberately stripped — workers should not see deal value.
router.get("/worker-portal/leads", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }
    const payoutPercent = await getCompanySubPayoutPercent(worker.companyId);

    // We deliberately fetch `estimatedValue` so we can compute the
    // worker's payout, but it is removed from the response below —
    // workers must never see the raw deal value, only their cut.
    // Multi-worker assignment: a lead appears for any worker who has a
    // row in lead_assignments for it, not only the denormalized primary.
    // The INNER JOIN against lead_assignments handles both the filter and
    // surfaces `isPrimary` so we can hide pricing for non-primaries.
    const rows = await db
      .select({
        id: leadsTable.id,
        firstName: leadsTable.firstName,
        lastName: leadsTable.lastName,
        rccNumber: leadsTable.rccNumber,
        address: leadsTable.address,
        phone: leadsTable.phone,
        email: leadsTable.email,
        projectType: leadsTable.projectType,
        projectedStartDate: leadsTable.projectedStartDate,
        stage: leadsTable.stage,
        lastReminderSentAt: leadsTable.lastReminderSentAt,
        estimatedValue: leadsTable.estimatedValue,
        payout: leadsTable.payout,
        isPrimary: leadAssignmentsTable.isPrimary,
      })
      .from(leadsTable)
      .innerJoin(
        leadAssignmentsTable,
        and(
          eq(leadAssignmentsTable.leadId, leadsTable.id),
          eq(leadAssignmentsTable.companyId, leadsTable.companyId),
          eq(leadAssignmentsTable.workerId, worker.id),
        ),
      )
      .where(and(
        eq(leadsTable.companyId, worker.companyId),
        eq(leadsTable.stage, "scheduled"),
        // Hide leads that have been auto-archived because a newer lead
        // for the same client took over — the worker should never see
        // a stale assignment that the office has already replaced.
        isNull(leadsTable.supersededByLeadId),
      ))
      .orderBy(desc(leadsTable.updatedAt));

    // ISO-stringify the timestamp so the UI can format it the same way the
    // admin pipeline does (see formatLead in routes/leads.ts), and replace
    // raw `estimatedValue` with the computed `payout`.
    //
    // Pricing rule: only the lead's primary sees payout. Co-assigned
    // crew see the same job in their list but never the deal value.
    // Primacy alone is the pricing gate — role does not factor in, so
    // a member who is set as primary will see the payout for that job.
    const formatted = rows.map((r) => {
      const { estimatedValue, payout: storedPayout, isPrimary, ...safe } = r;
      const showPayout = isPrimary;
      const base = {
        ...safe,
        lastReminderSentAt: r.lastReminderSentAt instanceof Date
          ? r.lastReminderSentAt.toISOString()
          : (r.lastReminderSentAt ?? null),
        isPrimary,
      };
      return showPayout
        ? { ...base, payout: resolveWorkerPayout(storedPayout, estimatedValue, payoutPercent) }
        : base;
    });

    res.json(formatted);
  } catch (err: unknown) {
    console.error("Worker portal leads fetch failed:", err);
    res.status(500).json({ error: "Failed to fetch assigned jobs" });
  }
});

// Detail view for one assigned lead. Returns the full set of fields the
// worker is allowed to see (notes / scope of work, full client info, the
// computed payout) so the dedicated detail page doesn't have to round-trip
// through the list endpoint. Same access control as the list: lead must
// belong to the worker's company and be assigned to that worker.
router.get("/worker-portal/leads/:leadId", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }
    const payoutPercent = await getCompanySubPayoutPercent(worker.companyId);

    const leadId = parseInt(paramString(req.params.leadId, "leadId"), 10);
    if (!Number.isFinite(leadId)) { res.status(400).json({ error: "Invalid lead id" }); return; }

    const [lead] = await db
      .select({
        id: leadsTable.id,
        firstName: leadsTable.firstName,
        lastName: leadsTable.lastName,
        rccNumber: leadsTable.rccNumber,
        address: leadsTable.address,
        phone: leadsTable.phone,
        email: leadsTable.email,
        projectType: leadsTable.projectType,
        projectedStartDate: leadsTable.projectedStartDate,
        notes: leadsTable.notes,
        stage: leadsTable.stage,
        assignedWorkerId: leadsTable.assignedWorkerId,
        estimatedValue: leadsTable.estimatedValue,
        payout: leadsTable.payout,
        supersededByLeadId: leadsTable.supersededByLeadId,
      })
      .from(leadsTable)
      .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, worker.companyId)));
    if (!lead) { res.status(404).json({ error: "Lead not found" }); return; }

    // Access check + crew listing in one round-trip: pull every
    // lead_assignments row for this lead. The requesting worker must have
    // an assignment row; the rest are surfaced as `coAssignedWorkers` so
    // the worker portal can show the rest of the crew.
    const assignmentRows = await db
      .select({
        workerId: leadAssignmentsTable.workerId,
        workerName: workersTable.name,
        isPrimary: leadAssignmentsTable.isPrimary,
      })
      .from(leadAssignmentsTable)
      .leftJoin(workersTable, eq(workersTable.id, leadAssignmentsTable.workerId))
      .where(and(
        eq(leadAssignmentsTable.companyId, worker.companyId),
        eq(leadAssignmentsTable.leadId, lead.id),
      ));
    const myAssignment = assignmentRows.find((a) => a.workerId === worker.id);
    if (!myAssignment) {
      res.status(403).json({ error: "This lead is not assigned to you" });
      return;
    }
    if (lead.supersededByLeadId) {
      res.status(404).json({ error: "Lead is no longer active" });
      return;
    }
    // Match the visibility rules of GET /worker-portal/leads — workers
    // should only see their currently-scheduled assignments, not leads
    // that have moved to other stages (e.g. quoting, complete, archived).
    if (lead.stage !== "scheduled") {
      res.status(404).json({ error: "Lead is not currently scheduled" });
      return;
    }

    const { estimatedValue, payout: storedPayout, assignedWorkerId, supersededByLeadId, ...safe } = lead;
    // Payout-visibility rule: only the lead's primary sees pricing.
    // Co-assigned crew never see pricing. Role is not part of the
    // gate — primacy is the single source of truth.
    const showPayout = myAssignment.isPrimary;
    const coAssignedWorkers = assignmentRows
      .filter((a) => a.workerId !== worker.id)
      .map((a) => ({ workerId: a.workerId, workerName: a.workerName ?? null, isPrimary: a.isPrimary }))
      .sort((a, b) => {
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
        return a.workerId - b.workerId;
      });
    const base = { ...safe, isPrimary: myAssignment.isPrimary, coAssignedWorkers };
    res.json(
      showPayout
        ? { ...base, payout: resolveWorkerPayout(storedPayout, estimatedValue, payoutPercent) }
        : base,
    );
  } catch (err: unknown) {
    console.error("Worker portal lead detail fetch failed:", err);
    res.status(500).json({ error: "Failed to fetch lead" });
  }
});

// "My Jobs" — every lead the worker is (or was) assigned to, across ALL
// stages (scheduled, completed, …), newest first. Unlike
// GET /worker-portal/leads this is the worker's job history, so there is
// no stage filter; superseded leads stay hidden (a newer dedup'd record
// replaced them). Each row carries the linked job (latest job for the
// lead's client — dup leads for one client share one job row, which is
// the expected linkage model) so the UI can open the job folder, plus:
//   • payout — primary assignee ONLY (same rule as the leads list),
//     resolved via the shared @workspace/payout lib.
//   • paid — true once a NON-draft 1099 payroll run exists for this
//     worker + job. Draft runs are office work-in-progress and must
//     never show as money paid.
router.get("/worker-portal/my-jobs", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }
    const payoutPercent = await getCompanySubPayoutPercent(worker.companyId);

    // Latest job per client, built with a connection-less QueryBuilder so
    // the route stays at exactly two top-level db.select() calls (the test
    // dbMock shifts one queued result per select).
    const qb = new QueryBuilder();
    const latestJobPerClient = qb
      .selectDistinctOn([jobsTable.clientId], {
        clientId: jobsTable.clientId,
        id: jobsTable.id,
        title: jobsTable.title,
        status: jobsTable.status,
        startDate: jobsTable.startDate,
        endDate: jobsTable.endDate,
      })
      .from(jobsTable)
      .where(eq(jobsTable.companyId, worker.companyId))
      .orderBy(jobsTable.clientId, desc(jobsTable.updatedAt), desc(jobsTable.id))
      .as("worker_latest_job");

    const rows = await db
      .select({
        leadId: leadsTable.id,
        firstName: leadsTable.firstName,
        lastName: leadsTable.lastName,
        rccNumber: leadsTable.rccNumber,
        address: leadsTable.address,
        projectType: leadsTable.projectType,
        projectedStartDate: leadsTable.projectedStartDate,
        stage: leadsTable.stage,
        estimatedValue: leadsTable.estimatedValue,
        storedPayout: leadsTable.payout,
        updatedAt: leadsTable.updatedAt,
        isPrimary: leadAssignmentsTable.isPrimary,
        jobId: latestJobPerClient.id,
        jobTitle: latestJobPerClient.title,
        jobStatus: latestJobPerClient.status,
        startDate: latestJobPerClient.startDate,
        endDate: latestJobPerClient.endDate,
      })
      .from(leadsTable)
      .innerJoin(
        leadAssignmentsTable,
        and(
          eq(leadAssignmentsTable.leadId, leadsTable.id),
          eq(leadAssignmentsTable.companyId, leadsTable.companyId),
          eq(leadAssignmentsTable.workerId, worker.id),
        ),
      )
      .leftJoin(latestJobPerClient, eq(latestJobPerClient.clientId, leadsTable.convertedToClientId))
      .where(and(
        eq(leadsTable.companyId, worker.companyId),
        isNull(leadsTable.supersededByLeadId),
      ))
      .orderBy(desc(leadsTable.updatedAt), desc(leadsTable.id));

    // Paid flag: fetch this worker's payroll runs once and filter in JS —
    // a run only counts as "paid" when it is a 1099 (contractor) run tied
    // to a job AND it is no longer a draft.
    const runRows = await db
      .select({
        jobId: payrollRunsTable.jobId,
        status: payrollRunsTable.status,
        classification: payrollRunsTable.classification,
      })
      .from(payrollRunsTable)
      .where(and(
        eq(payrollRunsTable.companyId, worker.companyId),
        eq(payrollRunsTable.workerId, worker.id),
      ));
    const paidJobIds = new Set(
      runRows
        .filter((r) => r.jobId != null && r.status !== "draft" && r.classification === "1099")
        .map((r) => r.jobId as number),
    );

    res.json(rows.map((r) => {
      const base = {
        leadId: r.leadId,
        firstName: r.firstName,
        lastName: r.lastName,
        rccNumber: r.rccNumber,
        address: r.address,
        projectType: r.projectType,
        projectedStartDate: r.projectedStartDate,
        stage: r.stage,
        jobId: r.jobId ?? null,
        jobTitle: r.jobTitle ?? null,
        jobStatus: r.jobStatus ?? null,
        startDate: r.startDate ?? null,
        endDate: r.endDate ?? null,
        updatedAt: r.updatedAt instanceof Date ? r.updatedAt.toISOString() : r.updatedAt,
        isPrimary: !!r.isPrimary,
        paid: r.jobId != null && paidJobIds.has(r.jobId),
      };
      // Pricing rule (same as GET /worker-portal/leads): only the primary
      // sees a payout amount; co-assigned crew see the job without money.
      return r.isPrimary
        ? { ...base, payout: resolveWorkerPayout(r.storedPayout, r.estimatedValue, payoutPercent) }
        : base;
    }));
  } catch (err: unknown) {
    console.error("Worker portal my-jobs fetch failed:", err);
    res.status(500).json({ error: "Failed to fetch jobs" });
  }
});

// Worker view of the job folder. Same layout data the admin folder route
// serves (documents, photos, client & job details, permit status) but:
//   • authorized strictly by the worker's OWN lead assignment for the
//     job's client (cross-company lookups 404 via the company-scoped job
//     fetch; same-company unassigned workers get 403),
//   • internal financials are stripped — no job totalValue, no lead
//     estimatedValue, no estimateId, no sub payout base — and financial
//     document categories (signed quote with full pricing, receipts,
//     sub-invoices) are filtered out,
//   • the only money in the response is the worker's own payout, and only
//     when they are the primary assignee.
// Shared with the drive-files download route so the redaction policy and
// the file-authorization policy can never drift apart.
import { WORKER_HIDDEN_DOC_CATEGORIES } from "../lib/workerDocPolicy";

router.get("/worker-portal/jobs/:jobId/folder", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }
    const payoutPercent = await getCompanySubPayoutPercent(worker.companyId);

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    if (!Number.isFinite(jobId)) { res.status(400).json({ error: "Invalid job id" }); return; }

    // Light job fetch first: company scoping means another company's job id
    // is indistinguishable from a nonexistent one (404, no existence leak).
    const [jobRow] = await db
      .select({ id: jobsTable.id, clientId: jobsTable.clientId })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, worker.companyId)));
    if (!jobRow) { res.status(404).json({ error: "Job not found" }); return; }

    // Authorization: the worker must hold an assignment on a (non-superseded)
    // lead for this job's client. This is the same lead↔job linkage the rest
    // of the app uses (jobs.clientId = leads.convertedToClientId).
    const assignmentRows = await db
      .select({ isPrimary: leadAssignmentsTable.isPrimary })
      .from(leadAssignmentsTable)
      .innerJoin(leadsTable, eq(leadsTable.id, leadAssignmentsTable.leadId))
      .where(and(
        eq(leadAssignmentsTable.companyId, worker.companyId),
        eq(leadAssignmentsTable.workerId, worker.id),
        eq(leadsTable.companyId, worker.companyId),
        eq(leadsTable.convertedToClientId, jobRow.clientId),
        isNull(leadsTable.supersededByLeadId),
      ));
    if (assignmentRows.length === 0) {
      res.status(403).json({ error: "This job is not assigned to you" });
      return;
    }
    const isPrimary = assignmentRows.some((a) => a.isPrimary);

    const core = await fetchJobFolderCore(worker.companyId, jobId);
    if (!core) { res.status(404).json({ error: "Job not found" }); return; }
    const { job, lead, permitNeeded, docs, photos } = core;

    res.json({
      job: {
        id: job.id,
        title: job.title,
        clientName: job.clientFirstName || job.clientLastName
          ? `${job.clientFirstName ?? ""} ${job.clientLastName ?? ""}`.trim()
          : null,
        clientEmail: job.clientEmail,
        clientPhone: job.clientPhone,
        jobType: job.jobType,
        status: job.status,
        description: job.description,
        address: job.address,
        city: job.city,
        state: job.state,
        squareFootage: job.squareFootage != null ? Number(job.squareFootage) : null,
        concreteDepth: job.concreteDepth != null ? Number(job.concreteDepth) : null,
        concreteMix: job.concreteMix,
        estimatedYards: job.estimatedYards != null ? Number(job.estimatedYards) : null,
        phase: job.phase,
        startDate: job.startDate,
        endDate: job.endDate,
        permitNeeded,
        permitCompletedAt: job.permitCompletedAt instanceof Date
          ? job.permitCompletedAt.toISOString()
          : job.permitCompletedAt,
        createdAt: job.createdAt instanceof Date ? job.createdAt.toISOString() : job.createdAt,
        updatedAt: job.updatedAt.toISOString(),
      },
      lead: lead ? {
        id: lead.id,
        rccNumber: lead.rccNumber,
        company: lead.company,
        address: lead.address,
        phone: lead.phone,
        email: lead.email,
        projectedStartDate: lead.projectedStartDate,
      } : null,
      documents: docs
        .filter((d) => !WORKER_HIDDEN_DOC_CATEGORIES.has(d.category))
        .map((d) => ({
          id: d.id,
          jobId: d.jobId,
          objectPath: d.objectPath,
          driveFileId: d.driveFileId,
          fileName: d.fileName,
          fileType: d.fileType,
          category: d.category,
          notes: d.notes,
          createdAt: d.createdAt instanceof Date ? d.createdAt.toISOString() : d.createdAt,
        })),
      photos: photos.map((p) => ({
        ...p,
        createdAt: p.createdAt instanceof Date ? p.createdAt.toISOString() : p.createdAt,
      })),
      isPrimary,
      // The one money field a worker may see: their own payout, primary only.
      myPayout: isPrimary ? resolveWorkerPayout(lead?.payout ?? null, lead?.estimatedValue ?? null, payoutPercent) : null,
      updatedAt: job.updatedAt.toISOString(),
    });
  } catch (err: unknown) {
    console.error("Worker portal job folder fetch failed:", err);
    res.status(500).json({ error: "Failed to fetch job folder" });
  }
});

// Mark an assigned scheduled lead as complete from the worker portal.
// This is the worker's "I'm done, send it to the office for invoicing"
// signal. We:
//   1. Verify the lead is currently scheduled and assigned to this worker
//      (same access rules as GET /worker-portal/leads/:id).
//   2. Move it to stage = "completed".
//   3. Drop a notification on the company's notification feed so the
//      admin sees a "Job ready for invoicing" item next time they open
//      the dashboard.
//
// Idempotent in the sense that re-completing an already-completed lead
// returns 404 (the GET endpoint stops surfacing it once it's no longer
// scheduled), so the UI can't accidentally fire two notifications.
router.post("/worker-portal/leads/:leadId/complete", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }

    const leadId = parseInt(paramString(req.params.leadId, "leadId"), 10);
    if (!Number.isFinite(leadId)) { res.status(400).json({ error: "Invalid lead id" }); return; }

    // Atomic transition: do the access checks, the stage flip, the
    // draft-invoice creation, and the admin notification in a single
    // transaction so two concurrent requests can't both pass the
    // "stage === scheduled" guard and emit duplicate "ready for
    // invoicing" notifications / invoices. Only the request that
    // actually moves the row from scheduled -> completed gets to do
    // the rest; everything else gets a 409.
    const updated = await db.transaction(async (tx) => {
      // Worker must have a row in lead_assignments for this lead — any
      // assigned crew member can mark the job complete, not just the
      // primary foreman. We do a cheap existence check inside the tx so
      // the stage-flip + notification stay atomic.
      const [assignmentRow] = await tx
        .select({ id: leadAssignmentsTable.id })
        .from(leadAssignmentsTable)
        .where(and(
          eq(leadAssignmentsTable.companyId, worker.companyId),
          eq(leadAssignmentsTable.leadId, leadId),
          eq(leadAssignmentsTable.workerId, worker.id),
        ))
        .limit(1);
      if (!assignmentRow) return [] as Array<{ id: number; firstName: string | null; lastName: string | null; rccNumber: string | null }>;

      const rows = await tx
        .update(leadsTable)
        .set({ stage: "completed", updatedAt: new Date() })
        .where(and(
          eq(leadsTable.id, leadId),
          eq(leadsTable.companyId, worker.companyId),
          eq(leadsTable.stage, "scheduled"),
          isNull(leadsTable.supersededByLeadId),
        ))
        .returning({
          id: leadsTable.id,
          firstName: leadsTable.firstName,
          lastName: leadsTable.lastName,
          rccNumber: leadsTable.rccNumber,
        });

      if (rows.length === 0) return rows;

      const lead = rows[0];

      // Mirror the admin pipeline: marking a lead complete creates a
      // draft invoice on the company's Invoices tab. The helper
      // no-ops if the lead was never converted to a client or if a
      // non-void invoice already exists for the client+estimate.
      await createDraftInvoiceForCompletedLead(tx, worker.companyId, lead.id);

      // Build a human-friendly title for the office. Prefer the RCC #,
      // fall back to the customer name, fall back to the lead id so
      // the row is never anonymous.
      const customerName = `${lead.firstName ?? ""} ${lead.lastName ?? ""}`.trim();
      const label = lead.rccNumber
        ? `#${lead.rccNumber}`
        : customerName || `Lead #${lead.id}`;

      await tx.insert(notificationsTable).values({
        companyId: worker.companyId,
        type: "lead_ready_for_invoicing",
        title: "Job ready for invoicing",
        message: `${worker.name} marked ${label} complete. Time to send the invoice.`,
        relatedType: "lead",
        relatedId: lead.id,
      });

      // Co-crew notifications: any other worker on the lead_assignments
      // row for this lead is notified that the job is finished and who
      // marked it complete. The acting worker (resolved from the bearer
      // token) is excluded — they already know. See task #262.
      const coCrew = await tx
        .select({ workerId: leadAssignmentsTable.workerId })
        .from(leadAssignmentsTable)
        .where(and(
          eq(leadAssignmentsTable.companyId, worker.companyId),
          eq(leadAssignmentsTable.leadId, lead.id),
        ));
      const coCrewRows = coCrew
        .filter((r) => r.workerId !== worker.id)
        .map((r) => ({
          companyId: worker.companyId,
          workerId: r.workerId,
          type: "lead_completed_by_crew" as const,
          title: "A job you were on was completed",
          message: `${worker.name} marked ${label} complete.`,
          relatedType: "lead" as const,
          relatedId: lead.id,
        }));
      if (coCrewRows.length > 0) {
        await tx.insert(notificationsTable).values(coCrewRows);
      }

      return rows;
    });

    if (updated.length === 0) {
      // Figure out *why* the conditional update missed so the worker
      // sees a useful error rather than a generic 409. Authorization
      // here mirrors the rest of the worker portal: any worker present
      // in `lead_assignments` (primary or not) is allowed to complete
      // the job, so check the join table — not the legacy
      // `leads.assigned_worker_id` pointer, which only tracks the
      // primary and would 403 co-assigned crew on a benign retry.
      const [existing] = await db
        .select({
          stage: leadsTable.stage,
          supersededByLeadId: leadsTable.supersededByLeadId,
        })
        .from(leadsTable)
        .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, worker.companyId)));
      if (!existing) { res.status(404).json({ error: "Lead not found" }); return; }
      const [assignmentRow] = await db
        .select({ workerId: leadAssignmentsTable.workerId })
        .from(leadAssignmentsTable)
        .where(and(
          eq(leadAssignmentsTable.companyId, worker.companyId),
          eq(leadAssignmentsTable.leadId, leadId),
          eq(leadAssignmentsTable.workerId, worker.id),
        ))
        .limit(1);
      if (!assignmentRow) {
        res.status(403).json({ error: "This lead is not assigned to you" });
        return;
      }
      if (existing.supersededByLeadId) {
        res.status(409).json({ error: "Lead is no longer active" });
        return;
      }
      // Either already completed (idempotent re-call) or moved to a
      // different stage by the office. Treat both as 409 — the UI
      // invalidates queries on success, so re-clicking after a real
      // success simply won't happen.
      res.status(409).json({ error: "Only scheduled jobs can be marked complete" });
      return;
    }

    res.json({ ok: true });
  } catch (err: unknown) {
    console.error("Worker portal lead complete failed:", err);
    res.status(500).json({ error: "Failed to mark lead complete" });
  }
});

async function getWorkerJobRccInfo(jobId: number): Promise<{ rccNumber: string | null; title: string }> {
  const [job] = await db.select({ title: jobsTable.title, clientId: jobsTable.clientId }).from(jobsTable).where(eq(jobsTable.id, jobId));
  if (!job) return { rccNumber: null, title: `Job-${jobId}` };
  // A scheduled lead can be retained in the table after being superseded
  // (e.g. the office archived this RCC and replaced it with a newer lead
  // for the same client). Filter those out so the worker app surfaces
  // the still-active RCC number, not a stale one the office abandoned.
  const [lead] = await db.select({ rccNumber: leadsTable.rccNumber }).from(leadsTable).where(and(
    eq(leadsTable.convertedToClientId, job.clientId),
    eq(leadsTable.stage, "scheduled"),
    isNull(leadsTable.supersededByLeadId),
  ));
  return { rccNumber: lead?.rccNumber ?? null, title: job.title };
}

router.post("/worker-portal/jobs/:jobId/photos/upload", workerUpload.single("file"), async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);

    const parsed = validateBody(req, res, WorkerPhotoUploadBody);
    if (!parsed) return;
    const expectedDate = parsed.expectedUpdatedAt;

    // Pre-flight: check the row at the expected version before doing any
    // Drive work so we skip uploads when we already see a stale write.
    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, worker.companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!job) {
      const stale = await buildStaleJobPhotoConflict(jobId, worker.companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const file = req.file;
    if (!file) { res.status(400).json({ error: "No file provided" }); return; }
    if (!ALLOWED_IMAGE_TYPES.has(file.mimetype)) { res.status(415).json({ error: "Only image files are allowed" }); return; }

    const caption = parsed.caption ?? null;
    const { rccNumber, title } = await getWorkerJobRccInfo(jobId);
    const ext = file.originalname.split(".").pop() || "jpg";
    const driveFileName = `photo_${caption || "img"}_${Date.now()}.${ext}`;
    const { driveFileId } = await uploadFileToJobFolder(worker.companyId, rccNumber, title, file.buffer, driveFileName, file.mimetype);

    async function cleanupDriveOnFailure() {
      try { await deleteFileFromDrive(driveFileId); } catch (cleanupErr) {
        console.warn("Failed to clean up orphaned Drive upload after conflict:", cleanupErr);
      }
    }

    const newUpdatedAt = await bumpRowUpdatedAtIfFresh(jobsTable, jobId, worker.companyId, expectedDate);
    if (!newUpdatedAt) {
      // Lost the race after Drive upload — clean up the orphan file before
      // reporting the conflict so we don't leave dangling uploads.
      await cleanupDriveOnFailure();
      const stale = await buildStaleJobPhotoConflict(jobId, worker.companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    try {
      const [photo] = await db
        .insert(jobPhotosTable)
        .values({ jobId, workerId: worker.id, companyId: worker.companyId, driveFileId, caption, visibleToClient: true })
        .returning();
      res.status(201).json({ ...photo, updatedAt: newUpdatedAt.toISOString() });
    } catch (insertErr) {
      // The conditional bump already moved the job's updatedAt forward, so
      // there is no DB rollback we can perform — but we can still avoid
      // leaving the Drive file dangling without a photo row to anchor it.
      await cleanupDriveOnFailure();
      throw insertErr;
    }
  } catch (err: unknown) {
    console.error("Worker photo upload error:", err);
    res.status(500).json({ error: "Failed to upload photo" });
  }
});

// Atomic create: accepts the form fields and an optional receipt file in one
// multipart/form-data request (or plain JSON when no file is attached). The
// previous two-step flow uploaded the receipt to Drive before the worker hit
// "Save" and was leaking orphan files when the dialog was closed, the worker
// navigated away, or the network failed mid-flow. Holding the file on the
// client until submit removes the abandonable intermediate state entirely.
router.post("/worker-portal/jobs/:jobId/expenses/receipt-upload", workerUpload.single("file"), async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);

    const parsed = validateBody(req, res, WorkerReceiptUploadBody);
    if (!parsed) return;
    const expectedDate = parsed.expectedUpdatedAt;

    // Pre-flight: verify the job is at the expected version before doing
    // any Drive work so we skip uploads when we already see a stale write.
    // We don't bump jobs.updatedAt here — the receipt upload is a staging
    // step, and the subsequent POST /worker-portal/jobs/:jobId/expenses
    // performs the conditional bump that actually serializes the create.
    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, worker.companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!job) {
      const stale = await buildStaleJobExpenseConflict(jobId, worker.companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const file = req.file;
    if (!file) { res.status(400).json({ error: "No file provided" }); return; }
    const ALLOWED_RECEIPT_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"]);
    if (!ALLOWED_RECEIPT_TYPES.has(file.mimetype)) { res.status(415).json({ error: "Only images and PDFs are allowed" }); return; }

    const { rccNumber, title } = await getWorkerJobRccInfo(jobId);
    const driveFileName = `receipt_${Date.now()}.${file.originalname.split(".").pop() || "jpg"}`;
    const { driveFileId } = await uploadFileToJobFolder(worker.companyId, rccNumber, title, file.buffer, driveFileName, file.mimetype);
    res.json({ driveFileId });
  } catch (err: unknown) {
    console.error("Worker receipt upload error:", err);
    res.status(500).json({ error: "Failed to upload receipt" });
  }
});

router.post("/worker-portal/jobs/:jobId/expenses", workerUpload.single("file"), async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);

    const parsed = validateBody(req, res, WorkerCreateExpenseBody);
    if (!parsed) return;
    const {
      expectedUpdatedAt: expectedDate,
      category,
      description,
      amount,
      date,
      notes,
      receiptObjectPath,
      receiptDriveFileId: callerDriveFileIdRaw,
    } = parsed;

    const file = req.file;
    const ALLOWED_RECEIPT_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"]);
    if (file && !ALLOWED_RECEIPT_TYPES.has(file.mimetype)) {
      return void res.status(415).json({ error: "Only images and PDFs are allowed for receipts" });
    }

    // Legacy: JSON callers may still pass a pre-existing receiptDriveFileId.
    // First-party clients now always send the file directly; we keep accepting
    // this for external/scripted callers and treat it the same as a file we
    // upload here for cleanup purposes.
    const callerDriveFileId = callerDriveFileIdRaw && callerDriveFileIdRaw.length > 0
      ? callerDriveFileIdRaw
      : null;
    async function cleanupCallerDrive() {
      if (!callerDriveFileId) return;
      try { await deleteFileFromDrive(callerDriveFileId); } catch (cleanupErr) {
        console.warn("Failed to clean up orphaned receipt upload after conflict:", cleanupErr);
      }
    }

    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, worker.companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!job) {
      await cleanupCallerDrive();
      const stale = await buildStaleJobExpenseConflict(jobId, worker.companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    if (file && callerDriveFileId) {
      res.status(400).json({ error: "Provide either a file upload or receiptDriveFileId, not both" });
      return;
    }

    // Duplicate-receipt guard: bail out BEFORE the Drive upload when the
    // (company, date, amount, materials) tuple already matches an existing
    // expense. This catches the common "worker taps Submit twice" case and
    // any cross-job re-submits inside the same tenant without leaving a
    // stranded file in Drive.
    const duplicateExpenseId = await findDuplicateExpense(
      worker.companyId,
      jobId,
      date,
      amount,
      category,
      description,
    );
    if (duplicateExpenseId !== null) {
      await cleanupCallerDrive();
      return void res.status(200).json({
        skipped: "duplicate",
        duplicateExpenseId,
        date,
        amount: amount.toFixed(2),
        updatedAt: expectedDate.toISOString(),
        message: `This receipt looks like a duplicate of an existing expense from ${date} for $${amount.toFixed(2)} — skipped.`,
      });
    }

    let uploadedDriveFileId: string | null = null;
    if (file) {
      const { rccNumber, title } = await getWorkerJobRccInfo(jobId);
      const driveFileName = `receipt_${Date.now()}.${file.originalname.split(".").pop() || "jpg"}`;
      const uploaded = await uploadFileToJobFolder(worker.companyId, rccNumber, title, file.buffer, driveFileName, file.mimetype);
      uploadedDriveFileId = uploaded.driveFileId;
    }
    const effectiveDriveFileId = uploadedDriveFileId ?? callerDriveFileId;

    async function cleanupDriveOnFailure() {
      if (!effectiveDriveFileId) return;
      try { await deleteFileFromDrive(effectiveDriveFileId); } catch (cleanupErr) {
        console.warn("Failed to clean up orphaned receipt upload after conflict:", cleanupErr);
      }
    }

    const newUpdatedAt = await bumpRowUpdatedAtIfFresh(jobsTable, jobId, worker.companyId, expectedDate);
    if (!newUpdatedAt) {
      await cleanupDriveOnFailure();
      const stale = await buildStaleJobExpenseConflict(jobId, worker.companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    try {
      const [expense] = await db
        .insert(jobExpensesTable)
        .values({
          jobId,
          companyId: worker.companyId,
          workerId: worker.id,
          category,
          description,
          amount: String(amount),
          receiptObjectPath: receiptObjectPath ?? null,
          receiptDriveFileId: effectiveDriveFileId,
          date,
          notes: notes ?? null,
        })
        .returning();
      res.status(201).json({ ...expense, updatedAt: newUpdatedAt.toISOString() });
    } catch (insertErr) {
      // The conditional bump already moved the job's updatedAt forward, so
      // we can't roll the DB back — but we can still avoid leaving the Drive
      // file dangling without an expense row to anchor it.
      await cleanupDriveOnFailure();
      throw insertErr;
    }
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to log expense" });
  }
});

router.get("/worker-portal/jobs/:jobId/expenses", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    const [job] = await db
      .select({ updatedAt: jobsTable.updatedAt })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, worker.companyId)));
    if (!job) { res.status(404).json({ error: "Job not found" }); return; }

    // Regular workers only see receipts they logged themselves — material
    // costs and other people's expenses are company financials and stay
    // foreman/PM-only. Enforced here on the server, not just hidden in the UI.
    const expenseWhere = PM_ROLES.has(worker.role)
      ? and(eq(jobExpensesTable.jobId, jobId), eq(jobExpensesTable.companyId, worker.companyId))
      : and(
          eq(jobExpensesTable.jobId, jobId),
          eq(jobExpensesTable.companyId, worker.companyId),
          eq(jobExpensesTable.workerId, worker.id),
        );
    const expenses = await db
      .select()
      .from(jobExpensesTable)
      .where(expenseWhere)
      .orderBy(desc(jobExpensesTable.date));
    res.json({ expenses, updatedAt: job.updatedAt.toISOString() });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch expenses" });
  }
});

router.get("/worker-portal/jobs/:jobId/photos", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    const [job] = await db
      .select({ updatedAt: jobsTable.updatedAt })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, worker.companyId)));
    if (!job) { res.status(404).json({ error: "Job not found" }); return; }
    const photos = await db
      .select()
      .from(jobPhotosTable)
      .where(and(eq(jobPhotosTable.jobId, jobId), eq(jobPhotosTable.companyId, worker.companyId)))
      .orderBy(desc(jobPhotosTable.createdAt));
    res.json({ photos, updatedAt: job.updatedAt.toISOString() });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch photos" });
  }
});

// ----- Lead attachments (worker uploads documents/photos to an assigned lead) -----

router.get("/worker-portal/leads/:leadId/attachments", async (req, res) => {
  try {
    const token = getWorkerFromAuthHeader(req.headers.authorization);
    if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
    const worker = await resolveWorkerFromToken(token);
    if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }

    const leadId = parseInt(paramString(req.params.leadId, "leadId"), 10);
    if (!Number.isFinite(leadId)) { res.status(400).json({ error: "Invalid lead id" }); return; }

    const [lead] = await db
      .select({
        id: leadsTable.id,
        rccNumber: leadsTable.rccNumber,
      })
      .from(leadsTable)
      .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, worker.companyId)));
    if (!lead) { res.status(404).json({ error: "Lead not found" }); return; }
    // Any worker with a lead_assignments row can view the attachments.
    const [assignmentRow] = await db
      .select({ id: leadAssignmentsTable.id })
      .from(leadAssignmentsTable)
      .where(and(
        eq(leadAssignmentsTable.companyId, worker.companyId),
        eq(leadAssignmentsTable.leadId, leadId),
        eq(leadAssignmentsTable.workerId, worker.id),
      ))
      .limit(1);
    if (!assignmentRow) {
      res.status(403).json({ error: "This lead is not assigned to you" });
      return;
    }

    const rows = await db
      .select()
      .from(leadAttachmentsTable)
      .where(and(
        eq(leadAttachmentsTable.leadId, leadId),
        eq(leadAttachmentsTable.companyId, worker.companyId),
      ))
      .orderBy(desc(leadAttachmentsTable.createdAt));

    // Surface customer-uploaded photos from the draft estimate that produced
    // this lead. They live in `estimates.notes` (JSON) rather than
    // `lead_attachments`, so we splice them in here as synthetic rows tagged
    // with `source: "customer"`. Worker-uploaded rows are tagged "worker".
    const workerRows = rows.map((r) => ({ ...r, source: "worker" as const }));

    type CustomerRow = {
      id: string;
      leadId: number;
      companyId: number;
      workerId: number | null;
      driveFileId: string;
      fileName: string;
      fileType: string;
      kind: "photo";
      notes: string | null;
      createdAt: string;
      source: "customer";
    };
    let customerRows: CustomerRow[] = [];
    if (lead.rccNumber) {
      const [estimate] = await db
        .select({ notes: estimatesTable.notes })
        .from(estimatesTable)
        .where(and(
          eq(estimatesTable.estimateNumber, lead.rccNumber),
          eq(estimatesTable.companyId, worker.companyId),
        ))
        .limit(1);
      if (estimate) {
        const customerPhotos = readQuotePhotos(estimate.notes).filter(
          (p) => p.source === "request-info",
        );
        customerRows = customerPhotos.map((p) => ({
          // Synthetic id — the client uses this as a React key. Prefixed
          // with `customer:` so it can never collide with a numeric
          // lead_attachments row id.
          id: `customer:${p.driveFileId}`,
          leadId,
          companyId: worker.companyId,
          workerId: null,
          driveFileId: p.driveFileId,
          fileName: p.fileName,
          fileType: p.mimeType ?? "image/*",
          kind: "photo",
          notes: p.caption ?? null,
          createdAt: p.uploadedAt || new Date(0).toISOString(),
          source: "customer",
        }));
      }
    }

    // Customer photos first (they arrived before the lead even existed),
    // then worker uploads in their original recency order.
    res.json([...customerRows, ...workerRows]);
  } catch (err: unknown) {
    console.error("Lead attachments fetch failed:", err);
    res.status(500).json({ error: "Failed to fetch attachments" });
  }
});

router.post(
  "/worker-portal/leads/:leadId/attachments/upload",
  workerUpload.single("file"),
  async (req, res) => {
    try {
      const token = getWorkerFromAuthHeader(req.headers.authorization);
      if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
      const worker = await resolveWorkerFromToken(token);
      if (!worker) { res.status(401).json({ error: "Invalid token" }); return; }

      const leadId = parseInt(paramString(req.params.leadId, "leadId"), 10);
      if (!Number.isFinite(leadId)) { res.status(400).json({ error: "Invalid lead id" }); return; }

      const [lead] = await db
        .select({
          id: leadsTable.id,
          firstName: leadsTable.firstName,
          lastName: leadsTable.lastName,
          rccNumber: leadsTable.rccNumber,
        })
        .from(leadsTable)
        .where(and(eq(leadsTable.id, leadId), eq(leadsTable.companyId, worker.companyId)));
      if (!lead) { res.status(404).json({ error: "Lead not found" }); return; }
      // Any worker with a lead_assignments row can upload attachments.
      const [assignmentRow] = await db
        .select({ id: leadAssignmentsTable.id })
        .from(leadAssignmentsTable)
        .where(and(
          eq(leadAssignmentsTable.companyId, worker.companyId),
          eq(leadAssignmentsTable.leadId, leadId),
          eq(leadAssignmentsTable.workerId, worker.id),
        ))
        .limit(1);
      if (!assignmentRow) {
        res.status(403).json({ error: "This lead is not assigned to you" });
        return;
      }

      const file = req.file;
      if (!file) { res.status(400).json({ error: "No file provided" }); return; }
      if (!ALLOWED_ATTACHMENT_TYPES.has(file.mimetype)) {
        res.status(415).json({ error: `Unsupported file type: ${file.mimetype}` });
        return;
      }

      const parsed = validateBody(req, res, WorkerLeadAttachmentBody);
      if (!parsed) return;
      const notes = typeof parsed.notes === "string" && parsed.notes.trim()
        ? parsed.notes.trim().slice(0, 500)
        : null;

      const folderTitle = `${lead.firstName ?? ""} ${lead.lastName ?? ""}`.trim() || `Lead-${leadId}`;
      const driveFileName = `${Date.now()}_${sanitizeFilename(file.originalname)}`;
      const { driveFileId } = await uploadFileToJobFolder(
        worker.companyId,
        lead.rccNumber,
        folderTitle,
        file.buffer,
        driveFileName,
        file.mimetype,
      );

      try {
        const [row] = await db
          .insert(leadAttachmentsTable)
          .values({
            companyId: worker.companyId,
            leadId,
            workerId: worker.id,
            driveFileId,
            fileName: file.originalname,
            fileType: file.mimetype,
            kind: attachmentKindFromMime(file.mimetype),
            notes,
          })
          .returning();
        res.status(201).json(row);
      } catch (dbErr) {
        // Roll back the orphan Drive file if the DB insert fails so we don't
        // leave dangling uploads.
        try { await deleteFileFromDrive(driveFileId); } catch (cleanupErr) {
          console.warn("Failed to clean up orphaned Drive upload after DB error:", cleanupErr);
        }
        throw dbErr;
      }
    } catch (err: unknown) {
      console.error("Lead attachment upload failed:", err);
      res.status(500).json({ error: "Failed to upload attachment" });
    }
  },
);

// ---------------------------------------------------------------------------
// Project Manager (PM) endpoints
// ---------------------------------------------------------------------------
// PMs are workers (they sign in via the worker portal with their bearer
// token) but their role grants them admin-style read access to the whole
// company. These endpoints intentionally:
//   - Are read-only. Editing/CRUD still goes through the admin portal —
//     the PM section of the worker portal is "look but don't touch" for
//     this first iteration.
//   - Always scope by `worker.companyId`. PMs see their own company,
//     never another tenant's data.
//   - Use `requireWorkerPM` so every endpoint enforces the same role
//     gate; non-PM workers get a 403 instead of leaking data.
// ---------------------------------------------------------------------------

// Quick at-a-glance metrics for the PM dashboard tile. We compute counts
// in SQL (rather than fetching full lists) so this endpoint is cheap to
// poll on every dashboard mount.
router.get("/worker-portal/pm/dashboard", async (req, res) => {
  try {
    const worker = await requireWorkerPM(req, res);
    if (!worker) return;
    const cid = worker.companyId;

    const [leadCounts] = await db
      .select({
        newLeads: sql<number>`count(*) filter (where ${leadsTable.stage} = 'new' and ${leadsTable.supersededByLeadId} is null)`,
        scheduled: sql<number>`count(*) filter (where ${leadsTable.stage} = 'scheduled' and ${leadsTable.supersededByLeadId} is null)`,
        completed: sql<number>`count(*) filter (where ${leadsTable.stage} = 'completed' and ${leadsTable.supersededByLeadId} is null)`,
      })
      .from(leadsTable)
      .where(eq(leadsTable.companyId, cid));

    const [clientCount] = await db
      .select({ total: sql<number>`count(*) filter (where ${clientsTable.deletedAt} is null)` })
      .from(clientsTable)
      .where(eq(clientsTable.companyId, cid));

    const [workerCount] = await db
      .select({
        total: sql<number>`count(*) filter (where ${workersTable.status} = 'active')`,
      })
      .from(workersTable)
      .where(eq(workersTable.companyId, cid));

    res.json({
      newLeads: Number(leadCounts?.newLeads ?? 0),
      scheduled: Number(leadCounts?.scheduled ?? 0),
      completed: Number(leadCounts?.completed ?? 0),
      clients: Number(clientCount?.total ?? 0),
      activeWorkers: Number(workerCount?.total ?? 0),
    });
  } catch (err) {
    console.error("PM dashboard fetch failed:", err);
    res.status(500).json({ error: "Failed to fetch dashboard" });
  }
});

// Full company calendar view — every active scheduled lead with a
// projected start date, plus the worker it's assigned to. The PM
// calendar UI buckets these by date.
router.get("/worker-portal/pm/calendar", async (req, res) => {
  try {
    const worker = await requireWorkerPM(req, res);
    if (!worker) return;

    const rows = await db
      .select({
        id: leadsTable.id,
        firstName: leadsTable.firstName,
        lastName: leadsTable.lastName,
        rccNumber: leadsTable.rccNumber,
        address: leadsTable.address,
        projectType: leadsTable.projectType,
        projectedStartDate: leadsTable.projectedStartDate,
        stage: leadsTable.stage,
        assignedWorkerId: leadsTable.assignedWorkerId,
        assignedWorkerName: workersTable.name,
      })
      .from(leadsTable)
      .leftJoin(workersTable, eq(leadsTable.assignedWorkerId, workersTable.id))
      .where(and(
        eq(leadsTable.companyId, worker.companyId),
        eq(leadsTable.stage, "scheduled"),
        isNull(leadsTable.supersededByLeadId),
      ))
      .orderBy(desc(leadsTable.projectedStartDate));

    res.json(rows);
  } catch (err) {
    console.error("PM calendar fetch failed:", err);
    res.status(500).json({ error: "Failed to fetch calendar" });
  }
});

// Full client database. Returns every non-deleted client for the company,
// ordered by most recently touched. We deliberately omit Stripe customer
// id and portal token here — those are sensitive admin-portal concerns.
router.get("/worker-portal/pm/clients", async (req, res) => {
  try {
    const worker = await requireWorkerPM(req, res);
    if (!worker) return;

    const rows = await db
      .select({
        id: clientsTable.id,
        firstName: clientsTable.firstName,
        lastName: clientsTable.lastName,
        company: clientsTable.company,
        email: clientsTable.email,
        phone: clientsTable.phone,
        address: clientsTable.address,
        city: clientsTable.city,
        state: clientsTable.state,
        status: clientsTable.status,
        updatedAt: clientsTable.updatedAt,
      })
      .from(clientsTable)
      .where(and(
        eq(clientsTable.companyId, worker.companyId),
        isNull(clientsTable.deletedAt),
      ))
      .orderBy(desc(clientsTable.updatedAt));

    res.json(rows.map(r => ({ ...r, updatedAt: r.updatedAt.toISOString() })));
  } catch (err) {
    console.error("PM clients fetch failed:", err);
    res.status(500).json({ error: "Failed to fetch clients" });
  }
});

// Full leads pipeline (a.k.a. Operations). Returns every active lead in
// the company, with stage, value, and assigned worker so the PM can
// triage at a glance. Mirrors what the admin Operations page sees.
router.get("/worker-portal/pm/operations", async (req, res) => {
  try {
    const worker = await requireWorkerPM(req, res);
    if (!worker) return;

    const rows = await db
      .select({
        id: leadsTable.id,
        firstName: leadsTable.firstName,
        lastName: leadsTable.lastName,
        rccNumber: leadsTable.rccNumber,
        phone: leadsTable.phone,
        email: leadsTable.email,
        address: leadsTable.address,
        projectType: leadsTable.projectType,
        stage: leadsTable.stage,
        estimatedValue: leadsTable.estimatedValue,
        projectedStartDate: leadsTable.projectedStartDate,
        assignedWorkerId: leadsTable.assignedWorkerId,
        assignedWorkerName: workersTable.name,
        updatedAt: leadsTable.updatedAt,
      })
      .from(leadsTable)
      .leftJoin(workersTable, eq(leadsTable.assignedWorkerId, workersTable.id))
      .where(and(
        eq(leadsTable.companyId, worker.companyId),
        isNull(leadsTable.supersededByLeadId),
      ))
      .orderBy(desc(leadsTable.updatedAt));

    res.json(rows.map(r => ({ ...r, updatedAt: r.updatedAt.toISOString() })));
  } catch (err) {
    console.error("PM operations fetch failed:", err);
    res.status(500).json({ error: "Failed to fetch operations" });
  }
});

// Workers roster. PMs can see who is on the team, their role, and
// status — read-only. Token, pinHash and email-based auth fields are
// deliberately excluded so the PM page can't leak credentials even if
// the response is logged or screen-captured.
router.get("/worker-portal/pm/workers", async (req, res) => {
  try {
    const worker = await requireWorkerPM(req, res);
    if (!worker) return;

    const rows = await db
      .select({
        id: workersTable.id,
        name: workersTable.name,
        email: workersTable.email,
        role: workersTable.role,
        status: workersTable.status,
        createdAt: workersTable.createdAt,
      })
      .from(workersTable)
      .where(eq(workersTable.companyId, worker.companyId))
      .orderBy(workersTable.name);

    res.json(rows.map(r => ({ ...r, createdAt: r.createdAt.toISOString() })));
  } catch (err) {
    console.error("PM workers fetch failed:", err);
    res.status(500).json({ error: "Failed to fetch workers" });
  }
});


// ---------------------------------------------------------------------------
// Worker time clock (task #566). Workers clock in/out against a job, with
// unpaid breaks tracked per entry. At most ONE open entry per worker — the
// partial unique index time_entries_one_open_per_worker_idx backstops the
// application check under concurrent requests. All week math lives in
// lib/timesheets.ts so worker, admin, and payroll views always agree.
// ---------------------------------------------------------------------------

async function resolveWorkerOr401(req: Request, res: Response) {
  const token = getWorkerFromAuthHeader(req.headers.authorization);
  if (!token) { res.status(401).json({ error: "Unauthorized" }); return null; }
  const worker = await resolveWorkerFromToken(token);
  if (!worker) { res.status(401).json({ error: "Invalid token" }); return null; }
  // The time clock (and the timesheets built from it) is a W2/payroll
  // concept — 1099 contractors are paid per-job, not hourly, so every
  // time-clock route is closed to them. The portal hides the Time tab for
  // non-W2 workers; this is the backstop.
  if (worker.classification !== "w2") {
    res.status(403).json({ error: "The time clock is only available to W2 employees." });
    return null;
  }
  return worker;
}

async function findOpenEntry(workerId: number, companyId: number) {
  const [open] = await db
    .select()
    .from(timeEntriesTable)
    .where(and(
      eq(timeEntriesTable.companyId, companyId),
      eq(timeEntriesTable.workerId, workerId),
      eq(timeEntriesTable.status, "open"),
    ));
  return open ?? null;
}

// Current clock state: the open entry (if any) plus today's total paid
// minutes so the portal can render the running timer + daily total.
router.get("/worker-portal/time-clock", async (req, res) => {
  try {
    const worker = await resolveWorkerOr401(req, res);
    if (!worker) return;
    const now = new Date();
    const open = await findOpenEntry(worker.id, worker.companyId);
    const todayStart = easternMidnightUtc(easternDateOf(now));
    const todayEntries = await db
      .select()
      .from(timeEntriesTable)
      .where(and(
        eq(timeEntriesTable.companyId, worker.companyId),
        eq(timeEntriesTable.workerId, worker.id),
        gte(timeEntriesTable.clockInAt, todayStart),
      ));
    const todayMinutes = todayEntries.reduce((sum, e) => sum + paidMinutes(e, now), 0);
    res.json({ open, todayMinutes, now: now.toISOString() });
  } catch (err) {
    console.error("Worker time-clock status failed:", err);
    res.status(500).json({ error: "Failed to load time clock" });
  }
});

const ClockInBody = z.object({ jobId: z.coerce.number().int().positive() });

router.post("/worker-portal/time-clock/clock-in", async (req, res) => {
  try {
    const worker = await resolveWorkerOr401(req, res);
    if (!worker) return;
    const parsed = validateBody(req, res, ClockInBody);
    if (!parsed) return;

    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, parsed.jobId), eq(jobsTable.companyId, worker.companyId)));
    if (!job) { res.status(404).json({ error: "Job not found" }); return; }

    const open = await findOpenEntry(worker.id, worker.companyId);
    if (open) {
      res.status(409).json({ error: "Already clocked in. Clock out first.", open });
      return;
    }

    // An approved week is locked end-to-end: if this week's timesheet was
    // already approved (possible after an unapprove/re-approve cycle or a
    // backdated approval), new entries would bypass admin review on their
    // way to payroll. Admin must unapprove first.
    const [approval] = await db
      .select({ id: timesheetApprovalsTable.id })
      .from(timesheetApprovalsTable)
      .where(and(
        eq(timesheetApprovalsTable.companyId, worker.companyId),
        eq(timesheetApprovalsTable.workerId, worker.id),
        eq(timesheetApprovalsTable.weekStart, weekStartOf(new Date())),
      ));
    if (approval) {
      res.status(409).json({ error: "This week's timesheet is already approved. Ask the office to unapprove it first." });
      return;
    }

    try {
      const [entry] = await db
        .insert(timeEntriesTable)
        .values({ companyId: worker.companyId, workerId: worker.id, jobId: parsed.jobId, clockInAt: new Date() })
        .returning();
      res.status(201).json({ entry });
    } catch (err) {
      // Unique-index race: a concurrent clock-in already created the open
      // entry. Surface the same 409 as the pre-check.
      const code = (err as { code?: string })?.code;
      if (code === "23505") {
        res.status(409).json({ error: "Already clocked in. Clock out first." });
        return;
      }
      throw err;
    }
  } catch (err) {
    console.error("Worker clock-in failed:", err);
    res.status(500).json({ error: "Failed to clock in" });
  }
});

router.post("/worker-portal/time-clock/break/start", async (req, res) => {
  try {
    const worker = await resolveWorkerOr401(req, res);
    if (!worker) return;
    const open = await findOpenEntry(worker.id, worker.companyId);
    if (!open) { res.status(409).json({ error: "Not clocked in" }); return; }
    if (open.breakStartedAt) { res.status(409).json({ error: "Break already started" }); return; }
    const [entry] = await db
      .update(timeEntriesTable)
      .set({ breakStartedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(timeEntriesTable.id, open.id), eq(timeEntriesTable.status, "open")))
      .returning();
    res.json({ entry });
  } catch (err) {
    console.error("Worker break start failed:", err);
    res.status(500).json({ error: "Failed to start break" });
  }
});

router.post("/worker-portal/time-clock/break/end", async (req, res) => {
  try {
    const worker = await resolveWorkerOr401(req, res);
    if (!worker) return;
    const open = await findOpenEntry(worker.id, worker.companyId);
    if (!open) { res.status(409).json({ error: "Not clocked in" }); return; }
    if (!open.breakStartedAt) { res.status(409).json({ error: "No break in progress" }); return; }
    const now = new Date();
    const extra = Math.max(0, Math.round((now.getTime() - open.breakStartedAt.getTime()) / 60000));
    const [entry] = await db
      .update(timeEntriesTable)
      .set({ breakMinutes: (open.breakMinutes ?? 0) + extra, breakStartedAt: null, updatedAt: now })
      .where(and(eq(timeEntriesTable.id, open.id), eq(timeEntriesTable.status, "open")))
      .returning();
    res.json({ entry });
  } catch (err) {
    console.error("Worker break end failed:", err);
    res.status(500).json({ error: "Failed to end break" });
  }
});

router.post("/worker-portal/time-clock/clock-out", async (req, res) => {
  try {
    const worker = await resolveWorkerOr401(req, res);
    if (!worker) return;
    const open = await findOpenEntry(worker.id, worker.companyId);
    if (!open) { res.status(409).json({ error: "Not clocked in" }); return; }
    const now = new Date();
    // A still-running break is folded into breakMinutes at clock-out so the
    // worker never has to remember to end it separately.
    let breakMinutes = open.breakMinutes ?? 0;
    if (open.breakStartedAt) {
      breakMinutes += Math.max(0, Math.round((now.getTime() - open.breakStartedAt.getTime()) / 60000));
    }
    const [entry] = await db
      .update(timeEntriesTable)
      .set({ clockOutAt: now, breakMinutes, breakStartedAt: null, status: "closed", updatedAt: now })
      .where(and(eq(timeEntriesTable.id, open.id), eq(timeEntriesTable.status, "open")))
      .returning();
    if (!entry) { res.status(409).json({ error: "Entry was already closed" }); return; }
    res.json({ entry, paidMinutes: paidMinutes(entry, now) });
  } catch (err) {
    console.error("Worker clock-out failed:", err);
    res.status(500).json({ error: "Failed to clock out" });
  }
});

// This week's entries + totals (regular vs overtime) for the worker.
// Optional ?weekStart=YYYY-MM-DD (an Eastern-local Sunday) shows past weeks.
router.get("/worker-portal/time-clock/week", async (req, res) => {
  try {
    const worker = await resolveWorkerOr401(req, res);
    if (!worker) return;
    const now = new Date();
    const requested = typeof req.query.weekStart === "string" ? req.query.weekStart : "";
    const weekStart = requested || weekStartOf(now);
    if (!isValidWeekStart(weekStart)) {
      res.status(400).json({ error: "weekStart must be a Sunday in YYYY-MM-DD format" });
      return;
    }
    const bounds = easternWeekBoundsUtc(weekStart);
    const entries = await db
      .select()
      .from(timeEntriesTable)
      .where(and(
        eq(timeEntriesTable.companyId, worker.companyId),
        eq(timeEntriesTable.workerId, worker.id),
        gte(timeEntriesTable.clockInAt, bounds.start),
        lt(timeEntriesTable.clockInAt, bounds.end),
      ))
      .orderBy(asc(timeEntriesTable.clockInAt));
    const jobIds = Array.from(new Set(entries.map((e) => e.jobId)));
    const jobTitles = new Map<number, string>();
    if (jobIds.length > 0) {
      const jobs = await db
        .select({ id: jobsTable.id, title: jobsTable.title })
        .from(jobsTable)
        .where(and(eq(jobsTable.companyId, worker.companyId), inArray(jobsTable.id, jobIds)));
      for (const j of jobs) jobTitles.set(j.id, j.title);
    }
    const [approval] = await db
      .select()
      .from(timesheetApprovalsTable)
      .where(and(
        eq(timesheetApprovalsTable.companyId, worker.companyId),
        eq(timesheetApprovalsTable.workerId, worker.id),
        eq(timesheetApprovalsTable.weekStart, weekStart),
      ));
    const totalMinutes = entries.reduce((sum, e) => sum + paidMinutes(e, now), 0);
    res.json({
      weekStart,
      weekEnd: weekEndOf(weekStart),
      approved: Boolean(approval),
      entries: entries.map((e) => ({
        ...e,
        jobTitle: jobTitles.get(e.jobId) ?? null,
        paidMinutes: paidMinutes(e, now),
        flags: entryFlags(e, now),
      })),
      totalMinutes,
      ...splitOvertime(totalMinutes),
    });
  } catch (err) {
    console.error("Worker time-clock week failed:", err);
    res.status(500).json({ error: "Failed to load weekly timesheet" });
  }
});

export default router;
