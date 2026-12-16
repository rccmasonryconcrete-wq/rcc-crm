import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import multer from "multer";
import { z } from "zod";
import { db, requestTokensTable, clientsTable, estimatesTable, leadsTable } from "@workspace/db";
import { eq, sql, and } from "drizzle-orm";
import { randomBytes } from "crypto";
import sharp from "sharp";
import { sendOutlookEmail } from "../lib/outlookClient";
import { uploadFileToJobFolder } from "../lib/googleDrive";
import { findExistingClient, acquireClientDedupLock } from "../lib/dedup";
import { nextEstimateNumber, isEstimateNumberConflict } from "../lib/estimateNumber";
import { validateBody } from "../lib/validateBody";
import { paramString } from "../lib/requireString";
import { sendCustomerThankYouEmail } from "../lib/customerThankYouEmail";
import { getCompanyIdentity } from "../lib/companyIdentity";
import { getTrustedPublicBaseUrl } from "../lib/publicBaseUrl";

// Public submission body. The form is multipart so non-file fields all
// arrive as strings. We require the two name fields the legacy handler
// already enforced and accept the rest as optional strings.
const RequestInfoSubmitBody = z.object({
  firstName: z.string().min(1, "First name and last name are required"),
  lastName: z.string().min(1, "First name and last name are required"),
  email: z.string().optional(),
  phone: z.string().optional(),
  address: z.string().optional(),
  projectType: z.string().optional(),
  description: z.string().optional(),
  timeline: z.string().optional(),
});

// Private "send link" body. Email is optional (admin can create a link
// without addressing it).
const SendRequestInfoBody = z.preprocess(
  (v) => v ?? {},
  z.object({ email: z.string().optional() }),
);

// Publishing a draft accepts no body.
const PublishEstimateBody = z.preprocess(
  (v) => v ?? {},
  z.object({}).strict(),
);

// Per-file ceiling on the public form. The frontend compresses photos to
// ~1600px JPEG (typically well under 500KB) before upload, so this is a
// safety net for uncompressed/HEIC originals — not the expected case.
// Kept conservative because the endpoint is unauthenticated and multer
// buffers each request in memory: max RAM per request = 10MB * 10 = ~100MB.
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

// Wrap multer's middleware so file-too-large / too-many-files errors
// (which would otherwise fall through to Express's default HTML 500
// handler) become friendly JSON the public form can show the customer.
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
    console.error("Unexpected upload error:", err);
    return void res.status(500).json({ error: "Failed to receive photos. Please try again." });
  });
}

function requestInfoEmail(opts: {
  link: string;
  companyName: string;
}) {
  const safeCompany = opts.companyName
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:32px 0">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.1)">
        <tr><td style="background:#5C1A0B;padding:24px 32px">
          <h1 style="margin:0;color:#fff;font-size:22px;font-weight:700">${safeCompany}</h1>
          <p style="margin:4px 0 0;color:rgba(255,255,255,.85);font-size:14px">Project Information Request</p>
        </td></tr>
        <tr><td style="padding:32px">
          <p style="margin:0 0 8px;color:#555;font-size:15px">Hello,</p>
          <p style="margin:0 0 24px;color:#555;font-size:15px">We'd love to learn more about your project! Please fill out the form below so we can prepare an accurate estimate for you.</p>
          <div style="text-align:center;margin:32px 0">
            <a href="${opts.link}" style="display:inline-block;background:#5C1A0B;color:#fff;text-decoration:none;padding:16px 40px;border-radius:8px;font-size:16px;font-weight:600;letter-spacing:.3px">Submit Project Details</a>
          </div>
          <p style="margin:24px 0 0;color:#555;font-size:14px">Or copy and paste this link into your browser:</p>
          <p style="margin:8px 0 0;color:#5C1A0B;font-size:13px;word-break:break-all">${opts.link}</p>
        </td></tr>
        <tr><td style="padding:20px 32px;background:#f9f9f9;border-top:1px solid #eee">
          <p style="margin:0;color:#999;font-size:12px;text-align:center">${safeCompany} · This is an automated message.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

export const requestInfoPublicRouter: IRouter = Router();

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function requestInfoPreviewSvg(companyName: string): string {
  const displayName = companyName.length > 38 ? `${companyName.slice(0, 35)}…` : companyName;
  const safeCompany = escapeHtml(displayName);
  const companyFontSize = displayName.length > 27 ? 17 : 20;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#FFF8F1"/><stop offset="1" stop-color="#F2DDCC"/></linearGradient>
    <filter id="shadow"><feDropShadow dx="0" dy="14" stdDeviation="18" flood-color="#5C1A0B" flood-opacity=".14"/></filter>
  </defs>
  <rect width="1200" height="630" rx="32" fill="url(#bg)"/>
  <circle cx="1015" cy="92" r="170" fill="#EA6A3A" opacity=".12"/><circle cx="1115" cy="540" r="220" fill="#5C1A0B" opacity=".06"/>
  <g transform="translate(730 90)" filter="url(#shadow)">
    <rect width="370" height="450" rx="32" fill="#fff"/><rect x="32" y="32" width="306" height="215" rx="22" fill="#F9EEE6"/>
    <path d="M90 170 L185 88 L280 170 V225 H90 Z" fill="#EA6A3A"/><path d="M120 163 V113 H150 V137" fill="none" stroke="#5C1A0B" stroke-width="14" stroke-linejoin="round"/>
    <rect x="163" y="174" width="45" height="51" rx="4" fill="#5C1A0B"/><path d="M75 225 H295" stroke="#5C1A0B" stroke-width="10" stroke-linecap="round"/>
    <circle cx="62" cy="296" r="15" fill="#EA6A3A"/><rect x="90" y="283" width="220" height="14" rx="7" fill="#342A27" opacity=".85"/>
    <circle cx="62" cy="347" r="15" fill="#EA6A3A"/><rect x="90" y="334" width="180" height="14" rx="7" fill="#342A27" opacity=".6"/>
    <rect x="32" y="390" width="306" height="42" rx="21" fill="#5C1A0B"/>
    <text x="185" y="418" text-anchor="middle" font-family="Arial,sans-serif" font-size="18" font-weight="700" fill="#fff">START PROJECT FORM  →</text>
  </g>
  <g font-family="Arial,sans-serif">
    <rect x="70" y="66" width="430" height="44" rx="22" fill="#fff" stroke="#E7C8B5"/><circle cx="96" cy="88" r="11" fill="#EA6A3A"/>
    <text x="118" y="96" font-size="${companyFontSize}" font-weight="700" fill="#5C1A0B">${safeCompany}</text>
    <text x="70" y="205" font-size="57" font-weight="800" fill="#2D2421">Tell us about</text><text x="70" y="274" font-size="57" font-weight="800" fill="#EA5C2A">your project</text>
    <text x="70" y="341" font-size="26" fill="#5A4D48">A few quick details help us prepare</text><text x="70" y="378" font-size="26" fill="#5A4D48">for your free estimate.</text>
    <rect x="70" y="438" width="230" height="52" rx="26" fill="#fff"/><text x="185" y="472" text-anchor="middle" font-size="19" font-weight="700" fill="#5C1A0B">Takes about 2 minutes</text>
    <text x="70" y="553" font-size="18" fill="#7A6D68">Secure project request • No obligation</text>
  </g>
</svg>`;
}

async function requestInfoRecord(token: string) {
  const [record] = await db
    .select()
    .from(requestTokensTable)
    .where(eq(requestTokensTable.token, token));
  return record ?? null;
}

requestInfoPublicRouter.get("/request-info/open/:token/og-image", async (req, res) => {
  try {
    const token = paramString(req.params.token, "token");
    const record = await requestInfoRecord(token);
    if (!record) return void res.status(404).send("Link not found");
    const identity = await getCompanyIdentity(record.companyId);
    const png = await sharp(Buffer.from(requestInfoPreviewSvg(identity.name))).png().toBuffer();
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("Content-Length", String(png.length));
    res.end(png);
  } catch (err) {
    console.error("Request info preview image failed:", err);
    res.status(500).send("Failed to render preview");
  }
});

requestInfoPublicRouter.get("/request-info/open/:token", async (req, res) => {
  try {
    const token = paramString(req.params.token, "token");
    const record = await requestInfoRecord(token);
    if (!record) return void res.status(404).send("Link not found or expired");
    const identity = await getCompanyIdentity(record.companyId);
    const baseUrl = getTrustedPublicBaseUrl(req);
    const destination = `/request-info/${encodeURIComponent(token)}`;
    const imageUrl = `${baseUrl}/api/request-info/open/${encodeURIComponent(token)}/og-image`;
    const safeCompany = escapeHtml(identity.name);
    const title = `${safeCompany} — Tell us about your project`;
    const description = "Share a few quick project details so we can prepare for your free estimate.";
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title}</title>
  <meta name="description" content="${description}">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:image" content="${escapeHtml(imageUrl)}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${title}">
  <meta name="twitter:description" content="${description}">
  <meta name="twitter:image" content="${escapeHtml(imageUrl)}">
</head>
<body>
  <p>Opening the project information form…</p>
  <p><a href="${destination}">Continue to the form</a></p>
  <script>window.location.replace(${JSON.stringify(destination)});</script>
</body>
</html>`);
  } catch (err) {
    console.error("Request info preview page failed:", err);
    res.status(500).send("Failed to open request form");
  }
});

requestInfoPublicRouter.get("/request-info/:token", async (req, res) => {
  try {
    const [record] = await db
      .select()
      .from(requestTokensTable)
      .where(eq(requestTokensTable.token, req.params.token));

    if (!record) {
      res.status(404).json({ error: "Link not found or expired" });
      return;
    }

    const displayStatus = record.status === "processing" ? "submitted" : record.status;
    // Brand the public form with the company that minted the token.
    const identity = await getCompanyIdentity(record.companyId);
    res.json({
      status: displayStatus,
      token: record.token,
      companyName: identity.name,
    });
  } catch (err) {
    console.error("Request info get error:", err);
    res.status(500).json({ error: "Failed to load request form" });
  }
});

requestInfoPublicRouter.post("/request-info/:token/submit", uploadPhotosWithFriendlyErrors, async (req, res) => {
  const token = paramString(req.params.token, "token");
  try {
    // Validate BEFORE the atomic claim so that a malformed submission
    // doesn't burn the token slot (the legacy handler claimed first and
    // then had to manually revert on validation failure).
    const parsed = validateBody(req, res, RequestInfoSubmitBody);
    if (!parsed) return;
    const { firstName, lastName, email, phone, address, projectType, description, timeline } = parsed;

    const claimed = await db.update(requestTokensTable)
      .set({ status: "processing", updatedAt: new Date() })
      .where(and(
        eq(requestTokensTable.token, token),
        eq(requestTokensTable.status, "pending"),
      ))
      .returning();

    if (claimed.length === 0) {
      const [existing] = await db.select({ status: requestTokensTable.status })
        .from(requestTokensTable)
        .where(eq(requestTokensTable.token, token));
      if (!existing) {
        res.status(404).json({ error: "Link not found" });
      } else {
        res.status(400).json({ error: "This form has already been submitted" });
      }
      return;
    }

    const photos = (req.files as Express.Multer.File[]) || [];

    let driveFileIds: string[] = [];
    const photosNew: Array<{
      driveFileId: string;
      fileName: string;
      mimeType?: string;
      uploadedAt: string;
      source: "request-info";
    }> = [];
    if (photos.length > 0) {
      try {
        const folderTitle = `${projectType || "Project"} - ${firstName} ${lastName}`;
        for (const photo of photos) {
          const { driveFileId } = await uploadFileToJobFolder(
            claimed[0].companyId,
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
            source: "request-info",
          });
        }
      } catch (driveErr) {
        console.error("Drive upload failed for request photos:", driveErr);
      }
    }

    const tokenCompanyId = claimed[0].companyId;

    await db.transaction(async (tx) => {
      // Take a transaction-scoped advisory lock keyed by the same identity
      // fields the dedup logic matches on, then run the existence check on
      // the transaction handle. Without this, two concurrent customer
      // submissions for the same person can both miss each other's pending
      // INSERT and each create a duplicate client row.
      await acquireClientDedupLock(tx, tokenCompanyId, firstName, lastName, phone || null, email || null);
      const existingClientId = await findExistingClient(firstName, lastName, phone || null, email || null, tokenCompanyId, tx);

      let clientId: number;
      if (existingClientId) {
        clientId = existingClientId;
      } else {
        const portalToken = randomBytes(16).toString("hex");
        const [client] = await tx.insert(clientsTable).values({
          firstName,
          lastName,
          email: email || "",
          phone: phone || "",
          address: address || "",
          notes: `Customer request submission`,
          status: "active",
          portalToken,
          companyId: tokenCompanyId,
        }).returning();
        clientId = client.id;
      }

      // Use the shared atomic counter helper. The previous code missed the
      // `companyId` filter on its MAX query, which could collide across
      // companies as well as race within a company.
      const estimateNumber = await nextEstimateNumber(tokenCompanyId, tx);

      // Persist the submitter's raw contact details on the draft so that the
      // later /publish step can build the New Lead from the freshly submitted
      // values rather than the (possibly stale, deduped) client row.
      const quoteData = {
        _quoteData: true,
        _customerRequest: true,
        projectType: projectType || "",
        description: description || "",
        timeline: timeline || "",
        photos: photosNew,
        photosDriveIds: driveFileIds,
        submittedFirstName: firstName,
        submittedLastName: lastName,
        submittedEmail: email || "",
        submittedPhone: phone || "",
        submittedAddress: address || "",
      };

      // Customer form submissions land as a DRAFT estimate so they show up
      // in the dashboard's Drafts section. They intentionally do NOT create
      // a lead here — the admin must explicitly publish the draft (which
      // calls /estimates/:id/publish) for the submission to enter the New
      // Leads pipeline.
      const [estimate] = await tx.insert(estimatesTable).values({
        estimateNumber,
        clientId,
        companyId: tokenCompanyId,
        title: `${projectType || "Project"} - ${firstName} ${lastName}`,
        status: "draft",
        subtotal: "0",
        taxRate: "0",
        taxAmount: "0",
        total: "0",
        lineItems: [],
        notes: JSON.stringify(quoteData),
      }).returning();

      await tx.update(requestTokensTable).set({
        status: "submitted",
        submittedData: {
          firstName, lastName, email, phone, address, projectType,
          description, timeline, photosDriveIds: driveFileIds,
          clientId, estimateId: estimate.id,
        },
        resultClientId: String(clientId),
        resultEstimateId: String(estimate.id),
        updatedAt: new Date(),
      }).where(eq(requestTokensTable.token, token));
    });

    if (email) {
      try {
        await sendCustomerThankYouEmail({ to: email, firstName, companyId: tokenCompanyId });
      } catch (emailErr) {
        console.error("Request info thank-you email failed:", emailErr);
      }
    }

    res.json({ success: true });
  } catch (err) {
    console.error("Request info submit error:", err);
    await db.update(requestTokensTable)
      .set({ status: "pending", updatedAt: new Date() })
      .where(and(
        eq(requestTokensTable.token, token),
        eq(requestTokensTable.status, "processing"),
      )).catch(() => {});
    if (isEstimateNumberConflict(err)) {
      res.status(409).json({ error: "Estimate number conflict, please retry" });
      return;
    }
    res.status(500).json({ error: "Failed to submit project information" });
  }
});

export const requestInfoPrivateRouter: IRouter = Router();

requestInfoPrivateRouter.post("/request-info/send", async (req, res) => {
  try {
    const parsed = validateBody(req, res, SendRequestInfoBody);
    if (!parsed) return;
    const { email } = parsed;

    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const token = randomBytes(32).toString("hex");
    await db.insert(requestTokensTable).values({
      token,
      companyId,
      status: "pending",
      recipientEmail: email || null,
    });

    const baseUrl = getTrustedPublicBaseUrl(req);
    const link = `${baseUrl}/api/request-info/open/${token}`;

    let emailSent = false;
    if (email) {
      try {
        const identity = await getCompanyIdentity(companyId);
        await sendOutlookEmail({
          to: email,
          subject: `${identity.name} — Project Information Request`,
          html: requestInfoEmail({ link, companyName: identity.name }),
          companyId,
        });
        emailSent = true;
      } catch (emailErr) {
        console.error("Request info email failed:", emailErr);
      }
    }

    res.status(201).json({
      success: true,
      token,
      link,
      emailSent,
    });
  } catch (err) {
    console.error("Request info send error:", err);
    res.status(500).json({ error: "Failed to create request link" });
  }
});

requestInfoPrivateRouter.post("/estimates/:id/publish", async (req, res) => {
  try {
    if (!validateBody(req, res, PublishEstimateBody)) return;
    const estimateId = parseInt(req.params.id);

    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const [estimate] = await db
      .select({
        id: estimatesTable.id,
        estimateNumber: estimatesTable.estimateNumber,
        clientId: estimatesTable.clientId,
        title: estimatesTable.title,
        status: estimatesTable.status,
        total: estimatesTable.total,
        notes: estimatesTable.notes,
      })
      .from(estimatesTable)
      .where(and(eq(estimatesTable.id, estimateId), eq(estimatesTable.companyId, companyId)));

    if (!estimate) {
      res.status(404).json({ error: "Estimate not found" });
      return;
    }

    if (estimate.status !== "draft") {
      res.status(400).json({ error: "Only draft estimates can be published" });
      return;
    }

    const [client] = await db
      .select()
      .from(clientsTable)
      .where(and(eq(clientsTable.id, estimate.clientId), eq(clientsTable.companyId, companyId)));

    if (!client) {
      res.status(404).json({ error: "Client not found for this estimate" });
      return;
    }

    let meta: any = {};
    try {
      meta = typeof estimate.notes === "string" ? JSON.parse(estimate.notes) : {};
    } catch {}

    const existingLead = await db
      .select({ id: leadsTable.id })
      .from(leadsTable)
      .where(and(eq(leadsTable.rccNumber, estimate.estimateNumber), eq(leadsTable.companyId, companyId)))
      .limit(1);

    if (existingLead.length > 0) {
      await db
        .update(estimatesTable)
        .set({ status: "pending", updatedAt: new Date() })
        .where(and(eq(estimatesTable.id, estimateId), eq(estimatesTable.companyId, companyId)));

      res.json({ success: true, leadId: existingLead[0].id, alreadyExisted: true });
      return;
    }

    const autoRemoveAt = new Date();
    autoRemoveAt.setDate(autoRemoveAt.getDate() + 30);

    // Prefer raw submitter values stashed on the draft over the (possibly
    // stale, deduped) client row, so a published lead reflects what the
    // customer actually typed in the form.
    const submittedFirstName = typeof meta.submittedFirstName === "string" && meta.submittedFirstName ? meta.submittedFirstName : client.firstName;
    const submittedLastName = typeof meta.submittedLastName === "string" && meta.submittedLastName ? meta.submittedLastName : client.lastName;
    const submittedEmail = typeof meta.submittedEmail === "string" && meta.submittedEmail ? meta.submittedEmail : (client.email || "");
    const submittedPhone = typeof meta.submittedPhone === "string" && meta.submittedPhone ? meta.submittedPhone : (client.phone || "");
    const submittedAddress = typeof meta.submittedAddress === "string" && meta.submittedAddress ? meta.submittedAddress : (client.address || "");

    const [lead] = await db.insert(leadsTable).values({
      firstName: submittedFirstName,
      lastName: submittedLastName,
      email: submittedEmail,
      phone: submittedPhone,
      address: submittedAddress,
      source: meta._customerRequest ? "Customer Request" : "Quote",
      stage: "new",
      projectType: meta.projectType || "General",
      estimatedValue: String(estimate.total || "0"),
      notes: meta.description || meta.scopeOfWork || "",
      rccNumber: estimate.estimateNumber,
      autoRemoveAt,
      convertedToClientId: client.id,
      companyId,
    }).returning();

    await db
      .update(estimatesTable)
      .set({ status: "pending", updatedAt: new Date() })
      .where(and(eq(estimatesTable.id, estimateId), eq(estimatesTable.companyId, companyId)));

    res.json({ success: true, leadId: lead.id });
  } catch (err) {
    console.error("Publish estimate error:", err);
    res.status(500).json({ error: "Failed to publish estimate" });
  }
});

requestInfoPrivateRouter.get("/customer-request-drafts", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const drafts = await db
      .select({
        id: estimatesTable.id,
        estimateNumber: estimatesTable.estimateNumber,
        title: estimatesTable.title,
        clientId: estimatesTable.clientId,
        status: estimatesTable.status,
        total: estimatesTable.total,
        notes: estimatesTable.notes,
        createdAt: estimatesTable.createdAt,
        siteVisitDate: estimatesTable.siteVisitDate,
        siteVisitTime: estimatesTable.siteVisitTime,
        siteVisitCrew: estimatesTable.siteVisitCrew,
        clientName: sql<string>`${clientsTable.firstName} || ' ' || ${clientsTable.lastName}`.as("client_name"),
      })
      .from(estimatesTable)
      .leftJoin(clientsTable, eq(estimatesTable.clientId, clientsTable.id))
      .where(and(eq(estimatesTable.status, "draft"), eq(estimatesTable.companyId, companyId)))
      .orderBy(sql`${estimatesTable.createdAt} DESC`);

    const customerRequestDrafts = drafts.filter((d) => {
      try {
        const parsed = typeof d.notes === "string" ? JSON.parse(d.notes) : null;
        return parsed && parsed._customerRequest === true;
      } catch {
        return false;
      }
    }).map((d) => {
      let meta: any = {};
      try {
        meta = typeof d.notes === "string" ? JSON.parse(d.notes) : {};
      } catch {}
      return {
        id: d.id,
        estimateNumber: d.estimateNumber,
        title: d.title,
        clientId: d.clientId,
        clientName: d.clientName,
        status: d.status,
        total: Number(d.total),
        projectType: meta.projectType || "",
        description: meta.description || "",
        timeline: meta.timeline || "",
        photoCount: (() => {
          const ids = new Set<string>();
          if (Array.isArray(meta.photos)) {
            for (const p of meta.photos) {
              if (p && typeof p.driveFileId === "string") ids.add(p.driveFileId);
            }
          }
          if (Array.isArray(meta.photosDriveIds)) {
            for (const dId of meta.photosDriveIds) {
              if (typeof dId === "string" && dId) ids.add(dId);
            }
          }
          return ids.size;
        })(),
        createdAt: d.createdAt instanceof Date ? d.createdAt.toISOString() : d.createdAt,
        siteVisitDate: d.siteVisitDate,
        siteVisitTime: d.siteVisitTime,
        siteVisitCrew: d.siteVisitCrew,
        reachedOut: meta._reachedOut === true,
      };
    });

    res.json(customerRequestDrafts);
  } catch (err) {
    console.error("Drafts fetch error:", err);
    res.status(500).json({ error: "Failed to fetch drafts" });
  }
});
