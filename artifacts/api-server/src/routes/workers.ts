import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import { z } from "zod";
import { db, workersTable, auditLogTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { randomBytes } from "crypto";
import { validateBody } from "../lib/validateBody";
import { hashPassword, generateSetupCode } from "../lib/passwords";
import { paramString } from "../lib/requireString";
import { uploadFileToJobFolder, deleteFileFromDrive } from "../lib/googleDrive";

// File types we accept for the W-4 / W-9 upload. The tax form should be
// a PDF in practice, but admins sometimes scan a paper form to a phone
// photo, so we also allow PNG/JPG. 10 MB is plenty for either case and
// matches the limits used elsewhere for receipt-style uploads.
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

function sanitizeFilename(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "file";
}

// Tax forms live in a per-company "Tax Forms" subfolder of the same RCC
// Drive tree everything else uses. We piggy-back on `uploadFileToJobFolder`
// (which already handles cache + stale-folder recovery) by passing a
// fake rccNumber of null and a synthetic title that resolves to a
// "Tax Forms" folder bucket.
const TAX_FORM_FOLDER_TITLE = "Tax Forms";

// Office-user vs worker-token gate. The shared `authMiddleware` accepts
// both admin sessions and worker bearer tokens (PMs/foremen need access
// to other parts of the admin API), so any endpoint that must be
// office-only has to additionally reject worker-token identities.
function isAdmin(req: Request): boolean {
  if (!req.user) return false;
  // Explicit claim set by authMiddleware for worker bearer tokens; the id
  // prefix check remains as a defensive fallback for older call paths.
  if (req.user.isWorkerToken) return false;
  return !String(req.user.id ?? "").startsWith("worker:");
}

// Build the actor descriptor used on explicit audit-log inserts written
// from this router (tax-form upload/replace/remove). Mirrors the same
// shape produced by the generic `auditMiddleware` so entries from both
// sources render uniformly on the admin audit-log page.
function describeAuditActor(req: Request): {
  actorType: "admin" | "worker";
  actorId: string | null;
  actorLabel: string;
  actorRole: string;
} {
  const u = req.user;
  const id = u?.id ?? "";
  if (id.startsWith("worker:")) {
    const label = u?.firstName ?? u?.email ?? id;
    return { actorType: "worker", actorId: id, actorLabel: label, actorRole: "worker" };
  }
  const parts: string[] = [];
  if (u?.firstName) parts.push(u.firstName);
  if (u?.lastName) parts.push(u.lastName);
  const label = parts.join(" ").trim() || u?.email || id || "Admin";
  return { actorType: "admin", actorId: id || null, actorLabel: label, actorRole: "admin" };
}

// Format the human-readable tax-form kind ("W-4" / "W-9") from the
// stored short code. Falls back to upper-cased input for safety.
function formatTaxFormKind(kind: string): string {
  if (kind === "w4") return "W-4";
  if (kind === "w9") return "W-9";
  return kind.toUpperCase();
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!isAdmin(req)) {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

const router: IRouter = Router();

// Roles drive worker-portal access tiers. Keep this list in sync with the
// admin UI's role picker and any per-role authorization checks elsewhere.
const WorkerRole = z.enum(["member", "foreman", "project_manager"]);

// Payroll classification. Stored on the worker row and edited by both
// admins (via this route) and the worker themselves (via worker-portal).
const Classification = z.enum(["w2", "1099"]);

// Decimal-as-text coercion for hourlyRate / federalWithholdingPercent.
// We accept a number or numeric string from the UI and store it as
// the decimal text Drizzle expects.
const decimalString = z
  .union([z.number(), z.string()])
  .transform((v) => (typeof v === "number" ? String(v) : v.trim()))
  .refine((v) => v === "" || (!isNaN(Number(v)) && Number(v) >= 0), {
    message: "must be a non-negative number",
  })
  .transform((v) => (v === "" ? null : v));

// Optional phone. Accepts any string the UI sends (already formatted)
// and normalizes empty/whitespace to null so it round-trips cleanly.
const phoneString = z
  .string()
  .transform((v) => v.trim())
  .transform((v) => (v === "" ? null : v));

const CreateWorkerBody = z.object({
  name: z.string().min(1, "name is required"),
  email: z.string().min(1, "email is required"),
  phone: phoneString.nullish(),
  role: WorkerRole.optional(),
  classification: Classification.optional(),
  hourlyRate: decimalString.nullish(),
  federalWithholdingPercent: decimalString.nullish(),
});

const UpdateWorkerBody = z.object({
  name: z.string().min(1).optional(),
  email: z.string().min(1).optional(),
  phone: phoneString.nullish(),
  status: z.string().optional(),
  role: WorkerRole.optional(),
  classification: Classification.optional(),
  hourlyRate: decimalString.nullish(),
  federalWithholdingPercent: decimalString.nullish(),
});

const ResetWorkerTokenBody = z.preprocess(
  (v) => v ?? {},
  z.object({}).strict(),
);

function generateWorkerToken(): string {
  return randomBytes(20).toString("hex");
}

router.get("/workers", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const workers = await db
      .select({
        id: workersTable.id,
        name: workersTable.name,
        email: workersTable.email,
        phone: workersTable.phone,
        token: workersTable.token,
        status: workersTable.status,
        role: workersTable.role,
        classification: workersTable.classification,
        hourlyRate: workersTable.hourlyRate,
        federalWithholdingPercent: workersTable.federalWithholdingPercent,
        taxFormDriveFileId: workersTable.taxFormDriveFileId,
        taxFormFileName: workersTable.taxFormFileName,
        taxFormMimeType: workersTable.taxFormMimeType,
        taxFormKind: workersTable.taxFormKind,
        taxFormUploadedAt: workersTable.taxFormUploadedAt,
        // Certified payroll (WH-347): default classification + the
        // identifying-number last four. Admin-only — stripped below.
        defaultWorkClassification: workersTable.defaultWorkClassification,
        ssnLastFour: workersTable.ssnLastFour,
        createdAt: workersTable.createdAt,
      })
      .from(workersTable)
      .where(eq(workersTable.companyId, companyId))
      .orderBy(workersTable.name);

    // Tax form metadata is admin-only — strip it for worker-token callers
    // (PMs/foremen) so a non-admin can never even see that another worker
    // has a W-4/W-9 on file, let alone the drive file id.
    const admin = isAdmin(req);
    const payload = admin ? workers : workers.map(({
      taxFormDriveFileId: _a,
      taxFormFileName: _b,
      taxFormMimeType: _c,
      taxFormKind: _d,
      taxFormUploadedAt: _e,
      // SSN last-four is PII — never expose it to worker-token callers.
      ssnLastFour: _f,
      ...rest
    }) => rest);
    res.json(payload);
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch workers" });
  }
});

router.post("/workers", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const parsed = validateBody(req, res, CreateWorkerBody);
    if (!parsed) return;
    const { name, email, phone, role, classification, hourlyRate, federalWithholdingPercent } = parsed;
    // One-time, high-entropy setup code: returned to the admin exactly once
    // (in this response) and stored only as an scrypt hash. The worker
    // redeems it on first login to choose their password.
    const setupCode = generateSetupCode();
    const [worker] = await db
      .insert(workersTable)
      .values({
        name,
        email,
        ...(phone != null ? { phone } : {}),
        setupCodeHash: hashPassword(setupCode),
        token: generateWorkerToken(),
        companyId,
        ...(role ? { role } : {}),
        ...(classification ? { classification } : {}),
        ...(hourlyRate != null ? { hourlyRate } : {}),
        ...(federalWithholdingPercent != null ? { federalWithholdingPercent } : {}),
      })
      .returning({
        id: workersTable.id,
        name: workersTable.name,
        email: workersTable.email,
        phone: workersTable.phone,
        token: workersTable.token,
        status: workersTable.status,
        role: workersTable.role,
        classification: workersTable.classification,
        hourlyRate: workersTable.hourlyRate,
        federalWithholdingPercent: workersTable.federalWithholdingPercent,
        createdAt: workersTable.createdAt,
      });
    res.status(201).json({ ...worker, setupCode });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to create worker" });
  }
});

router.put("/workers/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id, 10);
    const parsed = validateBody(req, res, UpdateWorkerBody);
    if (!parsed) return;
    const { name, email, phone, status, role, classification, hourlyRate, federalWithholdingPercent } = parsed;
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (name) updates.name = name;
    if (email) updates.email = email;
    if (phone !== undefined) updates.phone = phone;
    if (status) updates.status = status;
    if (role) updates.role = role;
    if (classification) updates.classification = classification;
    if (hourlyRate !== undefined) updates.hourlyRate = hourlyRate;
    if (federalWithholdingPercent !== undefined) updates.federalWithholdingPercent = federalWithholdingPercent;
    const [worker] = await db
      .update(workersTable)
      .set(updates)
      .where(and(eq(workersTable.id, id), eq(workersTable.companyId, companyId)))
      .returning({
        id: workersTable.id,
        name: workersTable.name,
        email: workersTable.email,
        phone: workersTable.phone,
        token: workersTable.token,
        status: workersTable.status,
        role: workersTable.role,
        classification: workersTable.classification,
        hourlyRate: workersTable.hourlyRate,
        federalWithholdingPercent: workersTable.federalWithholdingPercent,
      });
    if (!worker) {
      res.status(404).json({ error: "Worker not found" });
      return;
    }
    res.json(worker);
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to update worker" });
  }
});

router.delete("/workers/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id, 10);
    await db.delete(workersTable).where(and(eq(workersTable.id, id), eq(workersTable.companyId, companyId)));
    res.json({ success: true });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete worker" });
  }
});

// ---------------------------------------------------------------------------
// Tax form (W-4 / W-9) upload + remove. Admin-only — the worker portal must
// never surface these endpoints or files (see worker-portal.ts auth model:
// these endpoints sit under the session-authed admin router only).
// ---------------------------------------------------------------------------

router.post(
  "/workers/:id/tax-form/upload",
  requireAdmin,
  taxFormUpload.single("file"),
  async (req, res) => {
    try {
      const companyId = req.user?.companyId;
      if (!companyId) return void res.status(401).json({ error: "No company context" });

      const id = parseInt(String(req.params.id), 10);
      if (!Number.isFinite(id)) {
        res.status(400).json({ error: "Invalid worker id" });
        return;
      }

      const [worker] = await db
        .select({
          id: workersTable.id,
          name: workersTable.name,
          classification: workersTable.classification,
          oldDriveFileId: workersTable.taxFormDriveFileId,
        })
        .from(workersTable)
        .where(and(eq(workersTable.id, id), eq(workersTable.companyId, companyId)));
      if (!worker) {
        res.status(404).json({ error: "Worker not found" });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: "No file provided" });
        return;
      }
      if (!ALLOWED_TAX_FORM_TYPES.has(file.mimetype)) {
        res.status(415).json({ error: `Unsupported file type: ${file.mimetype}` });
        return;
      }
      if (file.size > MAX_TAX_FORM_BYTES) {
        res.status(413).json({ error: "File too large (max 10 MB)" });
        return;
      }

      // The form kind always tracks the worker's current classification —
      // W-4 for W2 employees, W-9 for 1099 contractors. Reject the upload
      // when classification isn't a recognized value so we never store a
      // form mislabeled as W-4 by default; the UI also keeps the button
      // disabled in that state, but the API enforces it independently.
      let kind: "w4" | "w9";
      if (worker.classification === "w2") kind = "w4";
      else if (worker.classification === "1099") kind = "w9";
      else {
        res.status(400).json({ error: "Set worker classification before uploading a tax form" });
        return;
      }

      const driveFileName = `${kind}_${sanitizeFilename(worker.name)}_${Date.now()}_${sanitizeFilename(file.originalname)}`;
      const { driveFileId } = await uploadFileToJobFolder(
        companyId,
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
          .where(and(eq(workersTable.id, id), eq(workersTable.companyId, companyId)))
          .returning({
            taxFormDriveFileId: workersTable.taxFormDriveFileId,
            taxFormFileName: workersTable.taxFormFileName,
            taxFormMimeType: workersTable.taxFormMimeType,
            taxFormKind: workersTable.taxFormKind,
            taxFormUploadedAt: workersTable.taxFormUploadedAt,
          });

        // If a previous form was attached, clean up the old Drive file so
        // we don't leave orphans behind on every replace.
        const isReplace = !!(worker.oldDriveFileId && worker.oldDriveFileId !== driveFileId);
        if (isReplace) {
          try { await deleteFileFromDrive(worker.oldDriveFileId as string); } catch (cleanupErr) {
            console.warn("Failed to remove previous tax form from Drive:", cleanupErr);
          }
        }

        // Audit trail — explicit, descriptive entry that captures the
        // actor, worker, form kind, action (upload vs replace), file
        // name, and timestamp. Marks res.locals.skipAudit so the
        // generic auditMiddleware doesn't also write a near-empty
        // duplicate row for this multipart POST.
        try {
          const actor = describeAuditActor(req);
          const kindLabel = formatTaxFormKind(kind);
          const action = isReplace ? "Replaced" : "Uploaded";
          await db.insert(auditLogTable).values({
            companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            actorLabel: actor.actorLabel,
            actorRole: actor.actorRole,
            method: req.method,
            path: req.path,
            entity: "workers",
            entityId: String(worker.id),
            summary: `${action} ${kindLabel} tax form for ${worker.name}`,
            changes: {
              action: isReplace ? "replace" : "upload",
              workerId: worker.id,
              workerName: worker.name,
              kind,
              kindLabel,
              fileName: file.originalname,
              mimeType: file.mimetype,
              fileSize: file.size,
              uploadedAt: new Date().toISOString(),
              previousDriveFileId: worker.oldDriveFileId ?? null,
            },
            statusCode: 201,
            ipAddress: req.ip || (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() || null,
            userAgent: (req.headers["user-agent"] as string | undefined) ?? null,
          });
          // Only suppress the generic middleware row when our richer
          // entry actually landed; if the explicit insert threw, let
          // the middleware's fallback row still record that the
          // mutation happened.
          (res.locals as { skipAudit?: boolean }).skipAudit = true;
        } catch (auditErr) {
          console.error("[audit] failed to record tax form upload:", auditErr);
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
      console.error("Tax form upload failed:", err);
      res.status(500).json({ error: "Failed to upload tax form" });
    }
  },
);

router.delete("/workers/:id/tax-form", requireAdmin, async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(String(req.params.id), 10);
    if (!Number.isFinite(id)) {
      res.status(400).json({ error: "Invalid worker id" });
      return;
    }

    const [worker] = await db
      .select({
        id: workersTable.id,
        name: workersTable.name,
        driveFileId: workersTable.taxFormDriveFileId,
        kind: workersTable.taxFormKind,
        fileName: workersTable.taxFormFileName,
        mimeType: workersTable.taxFormMimeType,
        uploadedAt: workersTable.taxFormUploadedAt,
      })
      .from(workersTable)
      .where(and(eq(workersTable.id, id), eq(workersTable.companyId, companyId)));
    if (!worker) {
      res.status(404).json({ error: "Worker not found" });
      return;
    }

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
      .where(and(eq(workersTable.id, id), eq(workersTable.companyId, companyId)));

    if (worker.driveFileId) {
      try { await deleteFileFromDrive(worker.driveFileId); } catch (cleanupErr) {
        console.warn("Failed to remove tax form from Drive:", cleanupErr);
      }
    }

    // Audit trail — explicit removal entry. Captures the kind that was
    // previously attached (so the log reads "Removed W-9 tax form…"
    // even though the row no longer carries that value) plus the
    // original file name and upload time for forensic context. Marks
    // res.locals.skipAudit so the generic worker-update diff captured
    // by auditMiddleware (taxForm* fields → null) doesn't duplicate
    // this entry.
    try {
      const actor = describeAuditActor(req);
      const kindLabel = worker.kind ? formatTaxFormKind(worker.kind) : "tax";
      await db.insert(auditLogTable).values({
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorLabel: actor.actorLabel,
        actorRole: actor.actorRole,
        method: req.method,
        path: req.path,
        entity: "workers",
        entityId: String(worker.id),
        summary: `Removed ${kindLabel} tax form for ${worker.name}`,
        changes: {
          action: "remove",
          workerId: worker.id,
          workerName: worker.name,
          kind: worker.kind,
          kindLabel,
          fileName: worker.fileName,
          mimeType: worker.mimeType,
          previousDriveFileId: worker.driveFileId,
          previouslyUploadedAt: worker.uploadedAt instanceof Date ? worker.uploadedAt.toISOString() : worker.uploadedAt,
          removedAt: new Date().toISOString(),
        },
        statusCode: 200,
        ipAddress: req.ip || (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() || null,
        userAgent: (req.headers["user-agent"] as string | undefined) ?? null,
      });
      // Only suppress the generic middleware row when our richer entry
      // actually landed; if the explicit insert threw, let the
      // middleware's fallback row still record that the mutation
      // happened.
      (res.locals as { skipAudit?: boolean }).skipAudit = true;
    } catch (auditErr) {
      console.error("[audit] failed to record tax form removal:", auditErr);
    }

    res.json({ success: true });
  } catch (err: unknown) {
    console.error("Tax form delete failed:", err);
    res.status(500).json({ error: "Failed to remove tax form" });
  }
});

router.post("/workers/:id/reset-token", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    if (!validateBody(req, res, ResetWorkerTokenBody)) return;
    const id = parseInt(req.params.id, 10);
    const [worker] = await db
      .update(workersTable)
      .set({ token: generateWorkerToken(), updatedAt: new Date() })
      .where(and(eq(workersTable.id, id), eq(workersTable.companyId, companyId)))
      .returning({ id: workersTable.id, token: workersTable.token });
    if (!worker) {
      res.status(404).json({ error: "Worker not found" });
      return;
    }
    res.json({ token: worker.token });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to reset token" });
  }
});

// Full credential reset for a worker: issues a fresh one-time setup code
// (returned to the admin exactly once) and clears any existing password so
// a departed/compromised credential can no longer log in. Also used to
// onboard pre-migration workers who never set a password.
router.post("/workers/:id/reset-setup-code", requireAdmin, async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(paramString(req.params.id), 10);
    const setupCode = generateSetupCode();
    const [worker] = await db
      .update(workersTable)
      .set({ setupCodeHash: hashPassword(setupCode), passwordHash: null, updatedAt: new Date() })
      .where(and(eq(workersTable.id, id), eq(workersTable.companyId, companyId)))
      .returning({ id: workersTable.id });
    if (!worker) {
      res.status(404).json({ error: "Worker not found" });
      return;
    }
    res.json({ setupCode });
  } catch (err: unknown) {
    console.error(err);
    res.status(500).json({ error: "Failed to reset setup code" });
  }
});

export default router;
