import { Router, type IRouter } from "express";
import multer from "multer";
import { z } from "zod";
import { db, jobPhotosTable, workersTable, jobsTable, leadsTable } from "@workspace/db";
import { eq, desc, and, sql } from "drizzle-orm";
import { getJobFolderId, uploadFileToJobFolder, deleteFileFromDrive } from "../lib/googleDrive";
import {
  parseExpectedUpdatedAt,
  buildStaleRowConflict,
  bumpRowUpdatedAtIfFresh,
} from "../lib/rowConcurrency";
import { expectedUpdatedAtZ } from "@workspace/api-zod";
import { validateBody } from "../lib/validateBody";
import { paramString } from "../lib/requireString";

// Multipart upload of a job photo. The form arrives as multipart/form-data
// so the booleans/numbers come through as strings — we mirror the legacy
// truthiness rules (`visibleToClient !== "false"`) by accepting either form
// and computing the boolean below.
const UploadJobPhotoBody = z.object({
  expectedUpdatedAt: expectedUpdatedAtZ,
  caption: z.string().nullish(),
  visibleToClient: z.union([z.string(), z.boolean()]).optional(),
  workerId: z
    .union([z.coerce.number(), z.literal(""), z.null()])
    .nullish()
    .transform((v) =>
      v === "" || v === null || v === undefined || Number.isNaN(Number(v))
        ? null
        : Number(v),
    ),
});

// JSON-only "save photo metadata" — the file is already in object storage or
// Drive at this point, so we only need a reference to it. We require at
// least one of `objectPath`/`driveFileId` via a refinement so the failure
// mode matches the legacy explicit check.
const CreateJobPhotoBody = z
  .object({
    expectedUpdatedAt: expectedUpdatedAtZ,
    objectPath: z.string().nullish(),
    driveFileId: z.string().nullish(),
    caption: z.string().nullish(),
    visibleToClient: z.boolean().optional(),
    workerId: z.number().int().nullish(),
  })
  .refine(
    (v) => Boolean(v.objectPath) || Boolean(v.driveFileId),
    { message: "objectPath or driveFileId is required" },
  );

const STALE_PHOTO_MESSAGE =
  "These photos were modified by someone else. Reload to see the latest changes.";

function buildStaleJobPhotoConflict(jobId: number, companyId: number) {
  return buildStaleRowConflict(jobsTable, jobId, companyId, STALE_PHOTO_MESSAGE);
}

const router: IRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/heic"]);

async function getRccNumberForJob(jobId: number): Promise<{ rccNumber: string | null; title: string }> {
  const [job] = await db
    .select({ title: jobsTable.title, clientId: jobsTable.clientId })
    .from(jobsTable)
    .where(eq(jobsTable.id, jobId));
  if (!job) return { rccNumber: null, title: `Job-${jobId}` };
  const [lead] = await db
    .select({ rccNumber: leadsTable.rccNumber })
    .from(leadsTable)
    .where(and(eq(leadsTable.convertedToClientId, job.clientId), eq(leadsTable.stage, "scheduled")));
  return { rccNumber: lead?.rccNumber ?? null, title: job.title };
}

router.get("/jobs/:jobId/photos", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    const [job] = await db
      .select({ updatedAt: jobsTable.updatedAt })
      .from(jobsTable)
      .where(and(eq(jobsTable.id, jobId), eq(jobsTable.companyId, companyId)));
    if (!job) { res.status(404).json({ error: "Job not found" }); return; }

    const { rccNumber, title } = await getRccNumberForJob(jobId);
    getJobFolderId(companyId, rccNumber, title).catch(() => {});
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
    res.json({ photos, updatedAt: job.updatedAt.toISOString() });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch photos" });
  }
});

router.post("/jobs/:jobId/photos/upload", upload.single("file"), async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);

    const parsed = validateBody(req, res, UploadJobPhotoBody);
    if (!parsed) return;
    const expectedDate = parsed.expectedUpdatedAt;

    // Check the row at the expected version up-front so we can skip Drive
    // work if we already see a stale write.
    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!job) {
      const stale = await buildStaleJobPhotoConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const file = req.file;
    if (!file) { res.status(400).json({ error: "No file provided" }); return; }
    if (!ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
      res.status(415).json({ error: "Only image files are allowed" });
      return;
    }

    const caption = parsed.caption ?? null;
    // Multipart booleans arrive as strings; preserve the legacy "anything
    // other than the literal string 'false' is true" semantics.
    const visibleToClient = parsed.visibleToClient === false || parsed.visibleToClient === "false"
      ? false
      : true;
    const workerId = parsed.workerId;

    const { rccNumber, title } = await getRccNumberForJob(jobId);

    const ext = file.originalname.split(".").pop() || "jpg";
    const timestamp = Date.now();
    const driveFileName = `photo_${caption || "img"}_${timestamp}.${ext}`;
    const { driveFileId } = await uploadFileToJobFolder(companyId, rccNumber, title, file.buffer, driveFileName, file.mimetype);

    async function cleanupDriveOnFailure() {
      try { await deleteFileFromDrive(driveFileId); } catch (cleanupErr) {
        console.warn("Failed to clean up orphaned Drive upload after conflict:", cleanupErr);
      }
    }

    const newUpdatedAt = await bumpRowUpdatedAtIfFresh(jobsTable, jobId, companyId, expectedDate);
    if (!newUpdatedAt) {
      // Lost the race after Drive upload — clean up the orphan file before
      // reporting the conflict so we don't leave dangling uploads.
      await cleanupDriveOnFailure();
      const stale = await buildStaleJobPhotoConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    try {
      const [photo] = await db
        .insert(jobPhotosTable)
        .values({
          jobId,
          companyId,
          workerId,
          driveFileId,
          caption,
          visibleToClient,
        })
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
    console.error("Photo upload error:", err);
    res.status(500).json({ error: "Failed to upload photo" });
  }
});

router.post("/jobs/:jobId/photos", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);

    const parsed = validateBody(req, res, CreateJobPhotoBody);
    if (!parsed) return;
    const { objectPath, driveFileId, caption, visibleToClient, workerId } = parsed;
    const expectedDate = parsed.expectedUpdatedAt;

    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!job) {
      const stale = await buildStaleJobPhotoConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const newUpdatedAt = await bumpRowUpdatedAtIfFresh(jobsTable, jobId, companyId, expectedDate);
    if (!newUpdatedAt) {
      const stale = await buildStaleJobPhotoConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const [photo] = await db
      .insert(jobPhotosTable)
      .values({
        jobId,
        companyId,
        workerId: workerId ?? null,
        objectPath: objectPath ?? null,
        driveFileId: driveFileId ?? null,
        caption: caption ?? null,
        visibleToClient: visibleToClient !== false,
      })
      .returning();
    res.status(201).json({ ...photo, updatedAt: newUpdatedAt.toISOString() });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to save photo" });
  }
});

const UpdateJobPhotoBody = z.object({
  caption: z.string().nullable().optional(),
  visibleToClient: z.boolean().optional(),
  expectedUpdatedAt: expectedUpdatedAtZ,
});
router.patch("/jobs/:jobId/photos/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    const id = parseInt(paramString(req.params.id, "id"), 10);

    const parsed = validateBody(req, res, UpdateJobPhotoBody);
    if (!parsed) return;
    const { caption, visibleToClient, expectedUpdatedAt: expectedDate } = parsed;

    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!job) {
      const stale = await buildStaleJobPhotoConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const [existingPhoto] = await db
      .select({ id: jobPhotosTable.id })
      .from(jobPhotosTable)
      .where(and(
        eq(jobPhotosTable.id, id),
        eq(jobPhotosTable.companyId, companyId),
        eq(jobPhotosTable.jobId, jobId),
      ));
    if (!existingPhoto) { res.status(404).json({ error: "Photo not found" }); return; }

    const newUpdatedAt = await bumpRowUpdatedAtIfFresh(jobsTable, jobId, companyId, expectedDate);
    if (!newUpdatedAt) {
      const stale = await buildStaleJobPhotoConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const updates: Record<string, unknown> = {};
    if (caption !== undefined) updates.caption = caption;
    if (visibleToClient !== undefined) updates.visibleToClient = visibleToClient;

    const [photo] = await db
      .update(jobPhotosTable)
      .set(updates)
      .where(and(eq(jobPhotosTable.id, id), eq(jobPhotosTable.companyId, companyId)))
      .returning();
    res.json({ ...photo, updatedAt: newUpdatedAt.toISOString() });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to update photo" });
  }
});

router.delete("/jobs/:jobId/photos/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const jobId = parseInt(paramString(req.params.jobId, "jobId"), 10);
    const id = parseInt(paramString(req.params.id, "id"), 10);

    // Accept expectedUpdatedAt from query string (DELETE bodies are awkward)
    // or body for clients that send it that way.
    const expectedRaw =
      (req.query?.expectedUpdatedAt as unknown) ??
      (req.body as Record<string, unknown> | undefined)?.expectedUpdatedAt;
    const expected = parseExpectedUpdatedAt(expectedRaw);
    if (!expected.ok) return void res.status(expected.status).json({ error: expected.error });

    const [job] = await db
      .select({ id: jobsTable.id })
      .from(jobsTable)
      .where(and(
        eq(jobsTable.id, jobId),
        eq(jobsTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${jobsTable.updatedAt}) = ${expected.date}`,
      ));
    if (!job) {
      const stale = await buildStaleJobPhotoConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    const [photo] = await db
      .select({ driveFileId: jobPhotosTable.driveFileId })
      .from(jobPhotosTable)
      .where(and(eq(jobPhotosTable.id, id), eq(jobPhotosTable.companyId, companyId), eq(jobPhotosTable.jobId, jobId)));
    if (!photo) { res.status(404).json({ error: "Photo not found" }); return; }

    const newUpdatedAt = await bumpRowUpdatedAtIfFresh(jobsTable, jobId, companyId, expected.date);
    if (!newUpdatedAt) {
      const stale = await buildStaleJobPhotoConflict(jobId, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Job not found" });
    }

    await db.delete(jobPhotosTable).where(and(eq(jobPhotosTable.id, id), eq(jobPhotosTable.companyId, companyId)));

    if (photo.driveFileId) {
      try { await deleteFileFromDrive(photo.driveFileId); } catch (e) { console.error("Drive delete error:", e); }
    }

    res.json({ success: true, updatedAt: newUpdatedAt.toISOString() });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete photo" });
  }
});

export default router;
