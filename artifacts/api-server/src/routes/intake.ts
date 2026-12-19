import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import { z } from "zod";
import { db, clientsTable, estimatesTable, companiesTable, jobPicturesTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { randomBytes } from "crypto";
import { uploadFileToJobFolder } from "../lib/googleDrive";
import { findExistingClient, acquireClientDedupLock } from "../lib/dedup";
import { nextEstimateNumber, isEstimateNumberConflict } from "../lib/estimateNumber";
import { toStoredPicture } from "../lib/jobPictures";
import { validateBody } from "../lib/validateBody";
import { paramString } from "../lib/requireString";
import { DEFAULT_BRAND_COLOR, getCompanyProfile, readableOn, thankYouText } from "../lib/companyProfile";
import { sendCustomerThankYouEmail } from "../lib/customerThankYouEmail";

// Public, REUSABLE intake form. Unlike the per-customer request-info link
// (one-time token, emailed by an admin), this link is keyed only by the
// company id so a single URL can live on the company's marketing website
// and accept unlimited submissions. Every field is optional — a visitor
// can submit even if they only have, say, a phone number.
const IntakeSubmitBody = z.object({
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  email: z.string().optional(),
  phone: z.string().optional(),
  address: z.string().optional(),
  projectType: z.string().optional(),
  description: z.string().optional(),
  timeline: z.string().optional(),
});

// Per-file ceiling on the public form. The frontend compresses photos to
// ~1600px JPEG before upload, so this is a safety net for uncompressed/HEIC
// originals. Kept conservative because the endpoint is unauthenticated and
// multer buffers each request in memory.
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_PHOTO_COUNT = 10;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PHOTO_BYTES, files: MAX_PHOTO_COUNT },
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif"];
    cb(null, allowed.includes(file.mimetype));
  },
});

// Turn multer's file-too-large / too-many-files errors into friendly JSON
// the public form can show the visitor, instead of Express's default HTML 500.
function uploadPhotosWithFriendlyErrors(req: Request, res: Response, next: NextFunction) {
  upload.array("photos", MAX_PHOTO_COUNT)(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      const maxMb = Math.round(MAX_PHOTO_BYTES / (1024 * 1024));
      if (err.code === "LIMIT_FILE_SIZE") {
        return void res.status(400).json({
          error: `One of your photos is too large. Please use photos under ${maxMb} MB each (try cropping or resizing on your phone).`,
        });
      }
      if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") {
        return void res.status(400).json({
          error: `You can attach up to ${MAX_PHOTO_COUNT} photos.`,
        });
      }
      return void res.status(400).json({ error: `Photo upload error: ${err.message}` });
    }
    console.error("Unexpected intake upload error:", err);
    return void res.status(500).json({ error: "Failed to receive photos. Please try again." });
  });
}

function parseCompanyId(raw: string): number | null {
  const id = parseInt(raw, 10);
  if (!Number.isInteger(id) || id <= 0) return null;
  return id;
}

export const intakePublicRouter: IRouter = Router();

// Validate the link and surface the company name for the form header.
intakePublicRouter.get("/intake/:companyId", async (req, res) => {
  try {
    const companyId = parseCompanyId(paramString(req.params.companyId, "companyId"));
    if (companyId === null) {
      res.status(404).json({ error: "Link not found" });
      return;
    }
    const [company] = await db
      .select({ id: companiesTable.id, name: companiesTable.name, logoUrl: companiesTable.logoUrl })
      .from(companiesTable)
      .where(eq(companiesTable.id, companyId));
    if (!company) {
      res.status(404).json({ error: "Link not found" });
      return;
    }
    const profile = await getCompanyProfile(company.id);
    const color = profile.brandColor ?? DEFAULT_BRAND_COLOR;
    res.json({
      companyId: company.id,
      companyName: company.name,
      // Null = the contractor hasn't personalized this yet; the form keeps
      // its standard look and wording.
      brandColor: profile.brandColor,
      onBrandColor: readableOn(color),
      hasLogo: !!company.logoUrl,
      headline: profile.intakeHeadline,
      serviceArea: profile.serviceArea,
      services: profile.services,
      thankYouByEmail: thankYouText(company.name, profile.thankYouMessage, true),
      thankYouNoEmail: thankYouText(company.name, profile.thankYouMessage, false),
    });
  } catch (err) {
    console.error("Intake get error:", err);
    res.status(500).json({ error: "Failed to load form" });
  }
});

intakePublicRouter.post("/intake/:companyId/submit", uploadPhotosWithFriendlyErrors, async (req, res) => {
  try {
    const companyId = parseCompanyId(paramString(req.params.companyId, "companyId"));
    if (companyId === null) {
      res.status(404).json({ error: "Link not found" });
      return;
    }
    const [company] = await db
      .select({ id: companiesTable.id })
      .from(companiesTable)
      .where(eq(companiesTable.id, companyId));
    if (!company) {
      res.status(404).json({ error: "Link not found" });
      return;
    }

    const parsed = validateBody(req, res, IntakeSubmitBody);
    if (!parsed) return;

    const firstName = (parsed.firstName || "").trim();
    const lastName = (parsed.lastName || "").trim();
    const email = (parsed.email || "").trim();
    const phone = (parsed.phone || "").trim();
    const address = (parsed.address || "").trim();
    const projectType = (parsed.projectType || "").trim();
    const description = (parsed.description || "").trim();
    const timeline = (parsed.timeline || "").trim();

    const photos = (req.files as Express.Multer.File[]) || [];

    // Guard against totally-empty submissions (an accidental click that
    // would otherwise create a blank draft). Every individual field is
    // still optional — the visitor only needs to fill in one thing.
    const hasAnyContent =
      !!firstName || !!lastName || !!email || !!phone || !!address ||
      !!projectType || !!description || photos.length > 0;
    if (!hasAnyContent) {
      res.status(400).json({ error: "Please fill in at least one field before submitting." });
      return;
    }

    // Build a human-readable name for the client row / draft title /
    // Drive folder. clients.firstName / lastName are NOT NULL, so a fully
    // anonymous submission gets a placeholder rather than empty strings.
    const hasAnyName = !!firstName || !!lastName;
    const safeFirst = firstName || (hasAnyName ? "" : "Website");
    const safeLast = lastName || (hasAnyName ? "" : "Inquiry");
    const displayName = [safeFirst, safeLast].filter(Boolean).join(" ") || "Website Inquiry";

    let driveFileIds: string[] = [];
    const photosNew: Array<{
      driveFileId: string;
      fileName: string;
      mimeType?: string;
      uploadedAt: string;
      source: "intake";
    }> = [];
    if (photos.length > 0) {
      try {
        const folderTitle = `${projectType || "Project"} - ${displayName}`;
        for (const photo of photos) {
          const { driveFileId } = await uploadFileToJobFolder(
            null,
            folderTitle,
            photo.buffer,
            photo.originalname,
            photo.mimetype,
          );
          driveFileIds.push(driveFileId);
          photosNew.push({
            driveFileId,
            fileName: photo.originalname,
            mimeType: photo.mimetype,
            uploadedAt: new Date().toISOString(),
            source: "intake",
          });
        }
      } catch (driveErr) {
        console.error("Drive upload failed for intake photos:", driveErr);
      }
    }

    const submittedClientId = await db.transaction(async (tx) => {
      // Same dedup discipline as request-info: lock on the identity fields,
      // then look up an existing client. findExistingClient returns null
      // when there's neither a usable email nor phone, so anonymous
      // submissions always create a fresh client (they never collapse into
      // one shared "Website Inquiry" record).
      await acquireClientDedupLock(tx, companyId, safeFirst, safeLast, phone || null, email || null);
      const existingClientId = await findExistingClient(safeFirst, safeLast, phone || null, email || null, companyId, tx);

      let clientId: number;
      if (existingClientId) {
        clientId = existingClientId;
      } else {
        const portalToken = randomBytes(16).toString("hex");
        const [client] = await tx.insert(clientsTable).values({
          firstName: safeFirst,
          lastName: safeLast,
          email: email || "",
          phone: phone || "",
          address: address || "",
          notes: `Website intake submission`,
          status: "active",
          portalToken,
          companyId,
        }).returning();
        clientId = client.id;
      }

      const estimateNumber = await nextEstimateNumber(companyId, tx);

      // Stash the raw submitted contact details on the draft so the later
      // /publish step builds the New Lead from what the visitor actually
      // typed rather than the (possibly deduped) client row.
      const quoteData = {
        _quoteData: true,
        _customerRequest: true,
        _websiteIntake: true,
        projectType: projectType || "",
        description: description || "",
        timeline: timeline || "",
        photos: photosNew,
        photosDriveIds: driveFileIds,
        submittedFirstName: firstName,
        submittedLastName: lastName,
        submittedEmail: email,
        submittedPhone: phone,
        submittedAddress: address,
      };

      // Land as a DRAFT estimate so the submission shows up in the
      // dashboard's Drafts section. It intentionally does NOT create a lead
      // here — an admin reviews the draft and publishes it (which calls
      // /estimates/:id/publish) to enter the New Leads pipeline. This gives
      // a spam-review buffer for a publicly reachable link.
      await tx.insert(estimatesTable).values({
        estimateNumber,
        clientId,
        companyId,
        title: `${projectType || "Project"} - ${displayName}`,
        status: "draft",
        subtotal: "0",
        taxRate: "0",
        taxAmount: "0",
        total: "0",
        lineItems: [],
        notes: JSON.stringify(quoteData),
      });
      return clientId;
    });

    // Kept here too, so the pictures reach the contractor and crew even when
    // Google Drive isn't connected.
    for (const photo of photos) {
      try {
        const data = await toStoredPicture(photo.buffer);
        await db.insert(jobPicturesTable).values({ companyId, clientId: submittedClientId, source: "client", data });
      } catch (pictureErr) {
        console.error("Intake picture could not be saved:", pictureErr);
      }
    }

    if (email) {
      try {
        await sendCustomerThankYouEmail({ to: email, firstName, companyId });
      } catch (emailErr) {
        console.error("Intake thank-you email failed:", emailErr);
      }
    }

    res.json({ success: true });
  } catch (err) {
    console.error("Intake submit error:", err);
    if (isEstimateNumberConflict(err)) {
      res.status(409).json({ error: "Please try again." });
      return;
    }
    res.status(500).json({ error: "Failed to submit. Please try again." });
  }
});
