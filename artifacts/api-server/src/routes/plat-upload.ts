import { Router, type IRouter } from "express";
import multer from "multer";
import { Readable } from "stream";
import type { ReadableStream as WebReadableStream } from "stream/web";
import {
  db,
  signingTokensTable,
  clientsTable,
  estimatesTable,
  jobsTable,
  jobDocumentsTable,
  notificationsTable,
} from "@workspace/db";
import { eq, and, notInArray, inArray, desc, sql } from "drizzle-orm";
import { uploadFileToJobFolder, downloadFileFromDrive, isDriveNotFoundError } from "../lib/googleDrive";
import { paramString } from "../lib/requireString";
import { PLAT_UPLOAD_TOKEN_TYPE, PLAT_OF_SURVEY_CATEGORY } from "../lib/platUpload";
import { getCompanyIdentity } from "../lib/companyIdentity";

// Public, token-gated plat-of-survey upload endpoints. The token is minted
// at quote-signing time for permit-flagged quotes (see lib/platUpload.ts)
// and emailed to the customer. The token deliberately never flips out of
// "pending": customers commonly send several files (front/back photos, a
// revised PDF), so the same link must accept multiple uploads.

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

// Plats of survey are photos or scans — tighter than the general document
// allow-list on purpose since this endpoint is public.
const ALLOWED_PLAT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/heic",
  "application/pdf",
]);

// Job-folder categories a CUSTOMER may see on the public project page.
// Strict allow-list — this page is outside the CRM, so anything internal or
// sub/contractor-financial (receipts, sub-invoices, uncategorized "general"
// files, generated payout sheets) must never appear. Enforced in BOTH the
// listing and the download route: document ids are not an authorization
// boundary.
//
// PRODUCT DECISION: "signed-quote" and "contract" ARE client-safe. They are
// the customer's own client-facing documents — the client received and
// signed that exact quote via the public signing link, so the price on it
// is the price they agreed to. The boundary this list protects is INTERNAL
// financials (sub pricing, payouts, costs), not the customer's own agreed
// contract price.
const CLIENT_SAFE_DOC_CATEGORIES = [
  "signed-quote",
  "permit",
  PLAT_OF_SURVEY_CATEGORY,
  "survey",
  "drawing",
  "spec-sheet",
  "contract",
];

async function loadPlatToken(token: string) {
  const [row] = await db
    .select()
    .from(signingTokensTable)
    .where(
      and(
        eq(signingTokensTable.token, token),
        eq(signingTokensTable.documentType, PLAT_UPLOAD_TOKEN_TYPE),
      ),
    );
  return row ?? null;
}

// Resolve the open (not completed/cancelled) job the token's signed quote
// produced via advanceSignedLead → ensureJobForLead. The token carries the
// estimate id (documentId), so the binding is estimate-scoped, not merely
// client-scoped — a plat link for quote A must never drop files into the
// client's unrelated job B.
//
// Tier 1 (precise): jobs titled from the quote's RCC number — ensureJobForLead
// names rcc-linked jobs `RCC #<estimateNumber> — <name>`, so the estimate
// number pins the exact job.
// Tier 2 (safe fallback): the client's open jobs, but ONLY when there is
// exactly one — with several open jobs we cannot know which the plat belongs
// to, so we refuse ("ambiguous") rather than guess.
// Returns null when no open job exists yet (brief window right after signing).
// Fields the public project page may see. Deliberately EXCLUDES totalValue,
// deposit columns, payout data and every other financial field — this feeds
// a page outside the CRM.
const publicJobFields = {
  id: jobsTable.id,
  title: jobsTable.title,
  status: jobsTable.status,
  startDate: jobsTable.startDate,
  address: jobsTable.address,
  permitAppSubmitted: jobsTable.permitAppSubmitted,
  permitApprovedOverride: jobsTable.permitApprovedOverride,
  permitCompletedAt: jobsTable.permitCompletedAt,
};

type PublicJob = {
  id: number;
  title: string;
  status: string | null;
  startDate: string | null;
  address: string | null;
  permitAppSubmitted: boolean | null;
  permitApprovedOverride: boolean | null;
  permitCompletedAt: Date | null;
};

async function findOpenJobForToken(
  tokenRow: { companyId: number; clientId: number },
  estimateNumber: string | null,
): Promise<PublicJob | null | "ambiguous"> {
  if (estimateNumber) {
    const [rccJob] = await db
      .select(publicJobFields)
      .from(jobsTable)
      .where(
        and(
          eq(jobsTable.companyId, tokenRow.companyId),
          eq(jobsTable.clientId, tokenRow.clientId),
          notInArray(jobsTable.status, ["completed", "cancelled"]),
          sql`(${jobsTable.title} LIKE ${"RCC #" + estimateNumber + " %"} OR ${jobsTable.title} LIKE ${"#" + estimateNumber + " %"})`,
        ),
      )
      .orderBy(desc(jobsTable.id))
      .limit(1);
    if (rccJob) return rccJob;
  }

  const jobs = await db
    .select(publicJobFields)
    .from(jobsTable)
    .where(
      and(
        eq(jobsTable.companyId, tokenRow.companyId),
        eq(jobsTable.clientId, tokenRow.clientId),
        notInArray(jobsTable.status, ["completed", "cancelled"]),
      ),
    )
    .orderBy(desc(jobsTable.id))
    .limit(2);
  if (jobs.length === 1) return jobs[0];
  if (jobs.length > 1) return "ambiguous";
  return null;
}

export const platUploadPublicRouter: IRouter = Router();

// Landing info for the public customer project page: who it's for, key
// project facts (address, scheduled date, status, permit progress) and the
// customer-shareable slice of the job folder. Never returns pricing,
// payouts, receipts or any other financial data — see
// CLIENT_SAFE_DOC_CATEGORIES and publicJobFields.
platUploadPublicRouter.get("/plat-upload/:token", async (req, res) => {
  try {
    const tokenRow = await loadPlatToken(paramString(req.params.token, "token"));
    if (!tokenRow) {
      res.status(404).json({ error: "This upload link is invalid or has expired." });
      return;
    }

    const [client] = await db
      .select({ firstName: clientsTable.firstName })
      .from(clientsTable)
      .where(eq(clientsTable.id, tokenRow.clientId));

    const [estimate] = await db
      .select({ estimateNumber: estimatesTable.estimateNumber })
      .from(estimatesTable)
      .where(eq(estimatesTable.id, tokenRow.documentId));

    // Brand the public page with the company that owns the quote.
    const identity = await getCompanyIdentity(tokenRow.companyId);

    // Project card + document list are best-effort: when the job can't be
    // resolved (not created yet, or ambiguous), the page still works as a
    // plain upload page.
    const job = await findOpenJobForToken(tokenRow, estimate?.estimateNumber ?? null);
    let project: Record<string, unknown> | null = null;
    let documents: Array<Record<string, unknown>> = [];
    if (job && job !== "ambiguous") {
      project = {
        title: job.title,
        status: job.status ?? null,
        startDate: job.startDate ?? null,
        address: job.address ?? null,
        permitAppSubmitted: !!job.permitAppSubmitted,
        permitApproved: job.permitApprovedOverride ?? (job.permitCompletedAt != null),
      };
      const docs = await db
        .select({
          id: jobDocumentsTable.id,
          fileName: jobDocumentsTable.fileName,
          fileType: jobDocumentsTable.fileType,
          category: jobDocumentsTable.category,
          createdAt: jobDocumentsTable.createdAt,
        })
        .from(jobDocumentsTable)
        .where(
          and(
            eq(jobDocumentsTable.jobId, job.id),
            eq(jobDocumentsTable.companyId, tokenRow.companyId),
            inArray(jobDocumentsTable.category, CLIENT_SAFE_DOC_CATEGORIES),
          ),
        )
        .orderBy(desc(jobDocumentsTable.createdAt));
      documents = docs.map((d) => ({
        id: d.id,
        fileName: d.fileName,
        fileType: d.fileType,
        category: d.category,
        createdAt: d.createdAt instanceof Date ? d.createdAt.toISOString() : d.createdAt,
      }));
    }

    res.json({
      clientFirstName: client?.firstName ?? null,
      estimateNumber: estimate?.estimateNumber ?? null,
      companyName: identity.name,
      project,
      documents,
    });
  } catch (err) {
    console.error("Plat upload info error:", err);
    res.status(500).json({ error: "Failed to load upload page" });
  }
});

// Token-gated download of ONE customer-safe job document. Re-checks the
// category allow-list here as well — knowing a document id must never be
// enough to fetch a receipt or sub-invoice through this public route.
platUploadPublicRouter.get("/plat-upload/:token/documents/:docId/download", async (req, res) => {
  try {
    const tokenRow = await loadPlatToken(paramString(req.params.token, "token"));
    if (!tokenRow) {
      res.status(404).json({ error: "This link is invalid or has expired." });
      return;
    }
    const docId = parseInt(paramString(req.params.docId, "docId"), 10);
    if (!Number.isFinite(docId) || docId <= 0) {
      res.status(400).json({ error: "Invalid document id" });
      return;
    }

    const [estimate] = await db
      .select({ estimateNumber: estimatesTable.estimateNumber })
      .from(estimatesTable)
      .where(eq(estimatesTable.id, tokenRow.documentId));
    const job = await findOpenJobForToken(tokenRow, estimate?.estimateNumber ?? null);
    if (!job || job === "ambiguous") {
      res.status(404).json({ error: "Document not found" });
      return;
    }

    const [doc] = await db
      .select({
        driveFileId: jobDocumentsTable.driveFileId,
        fileName: jobDocumentsTable.fileName,
      })
      .from(jobDocumentsTable)
      .where(
        and(
          eq(jobDocumentsTable.id, docId),
          eq(jobDocumentsTable.jobId, job.id),
          eq(jobDocumentsTable.companyId, tokenRow.companyId),
          inArray(jobDocumentsTable.category, CLIENT_SAFE_DOC_CATEGORIES),
        ),
      );
    if (!doc?.driveFileId) {
      res.status(404).json({ error: "Document not found" });
      return;
    }

    const { stream, mimeType, size } = await downloadFileFromDrive(doc.driveFileId);
    res.setHeader("Content-Type", mimeType);
    if (size) res.setHeader("Content-Length", size);
    // Attachment disposition with a sanitized name so the browser saves the
    // file rather than rendering unknown content inline on a public origin.
    const safeName = (doc.fileName || "document").replace(/[^\w.\- ]+/g, "_").slice(0, 150);
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
    res.setHeader("Cache-Control", "private, max-age=0, no-store");
    const nodeStream = Readable.fromWeb(stream as WebReadableStream);
    nodeStream.pipe(res);
  } catch (err) {
    if (isDriveNotFoundError(err)) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    console.error("Plat document download error:", err);
    res.status(500).json({ error: "Failed to download document" });
  }
});

// Accepts one file per request (the page loops for multiple files). Stores
// the file in the job's Drive folder, records it in job_documents under the
// dedicated "plat-of-survey" category, and notifies the admins in-app.
platUploadPublicRouter.post(
  "/plat-upload/:token/upload",
  upload.single("file"),
  async (req, res) => {
    try {
      const tokenRow = await loadPlatToken(paramString(req.params.token, "token"));
      if (!tokenRow) {
        res.status(404).json({ error: "This upload link is invalid or has expired." });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: "No file uploaded" });
        return;
      }
      if (!ALLOWED_PLAT_TYPES.has(file.mimetype)) {
        res.status(400).json({
          error: "Please upload a photo (JPG, PNG, HEIC) or a PDF of your plat of survey.",
        });
        return;
      }

      // The token is bound to one specific estimate; the estimate number is
      // what pins the upload to the right job folder.
      const [estimate] = await db
        .select({ estimateNumber: estimatesTable.estimateNumber })
        .from(estimatesTable)
        .where(eq(estimatesTable.id, tokenRow.documentId));

      // Resolve the job folder this plat belongs to. Right after signing
      // there can be a brief window before the job row exists — surface a
      // friendly retry message instead of losing the file silently. When the
      // client has several open jobs and none matches the quote number, we
      // refuse rather than guess the wrong folder.
      const job = await findOpenJobForToken(tokenRow, estimate?.estimateNumber ?? null);
      if (job === "ambiguous") {
        res.status(409).json({
          error:
            "We couldn't automatically match this upload to your project. Please reply to your quote email and we'll take care of it.",
        });
        return;
      }
      if (!job) {
        res.status(409).json({
          error:
            "We're still setting up your project folder. Please try again in a few minutes.",
        });
        return;
      }

      const [client] = await db
        .select({ firstName: clientsTable.firstName, lastName: clientsTable.lastName })
        .from(clientsTable)
        .where(eq(clientsTable.id, tokenRow.clientId));

      const fileName = (file.originalname || "plat-of-survey").slice(0, 255);
      const { driveFileId } = await uploadFileToJobFolder(
        tokenRow.companyId,
        estimate?.estimateNumber ?? null,
        job.title,
        file.buffer,
        fileName,
        file.mimetype,
      );

      const [doc] = await db
        .insert(jobDocumentsTable)
        .values({
          jobId: job.id,
          companyId: tokenRow.companyId,
          driveFileId,
          fileName,
          fileType: file.mimetype,
          category: PLAT_OF_SURVEY_CATEGORY,
          notes: "Uploaded by customer via plat of survey link",
        })
        .returning();

      // Best-effort admin alert deep-linking to the job folder — a
      // notification failure must never fail the customer's upload.
      try {
        const clientName = client
          ? `${client.firstName ?? ""} ${client.lastName ?? ""}`.trim()
          : "";
        await db.insert(notificationsTable).values({
          companyId: tokenRow.companyId,
          type: "plat_of_survey_uploaded",
          title: clientName
            ? `Plat of survey uploaded by ${clientName}`
            : "Plat of survey uploaded",
          message: `${fileName} was added to the job folder for ${job.title}.`,
          relatedType: "job",
          relatedId: job.id,
        });
      } catch (notifyErr) {
        console.error("Failed to create plat-of-survey notification:", notifyErr);
      }

      res.status(201).json({ success: true, fileName: doc?.fileName ?? fileName });
    } catch (err) {
      console.error("Plat upload error:", err);
      res.status(500).json({ error: "Failed to upload your file. Please try again." });
    }
  },
);
