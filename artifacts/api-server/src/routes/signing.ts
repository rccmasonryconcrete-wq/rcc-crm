import { Router, type IRouter } from "express";
import { z } from "zod";
import { db, clientsTable, invoicesTable, estimatesTable, signingTokensTable, leadsTable, notificationsTable } from "@workspace/db";
import { readQuotePhotos } from "../lib/quotePhotos";
import { eq, and, desc } from "drizzle-orm";
import { randomBytes } from "crypto";
import { sendOutlookEmail } from "../lib/outlookClient";
import { ObjectStorageService, ObjectNotFoundError } from "../lib/objectStorage";
import { validateBody } from "../lib/validateBody";
import { advanceSignedLead } from "../lib/advanceSignedLead";
import { getCompanyIdentity } from "../lib/companyIdentity";

const objectStorageService = new ObjectStorageService();

// Public submit body — `signatureData` is a base64 PNG data URL, capped at
// the same ~512KB the legacy handler enforced so the request can't blow up
// the JSON body limit.
const SubmitSigningBody = z.object({
  signatureData: z
    .string()
    .min(1, "Signature data is required")
    .max(512_000, "Signature data too large"),
  signerName: z.string().optional(),
});

// Private "send signing request" body.
//
// `additionalEmails` is an optional list of extra recipients beyond the
// client's primary email (e.g. a spouse, a property manager, or the
// homeowner's accountant who also needs to see the contract). Every
// recipient receives the same signing link, so whoever clicks first and
// submits a signature wins — that matches the existing single-token
// model. Capped at 10 to keep request bodies bounded.
const SendSigningBody = z.object({
  documentType: z.enum(["invoice_attachment", "estimate"]),
  documentId: z.number().int(),
  attachmentIndex: z.number().int().nullish(),
  via: z.enum(["email", "sms", "both", "outlook"]),
  additionalEmails: z
    .array(z.string().email("Each additional recipient must be a valid email address"))
    .max(10, "At most 10 additional recipients are allowed")
    .optional(),
});

interface InvoiceAttachment {
  name: string;
  objectPath?: string;
  url?: string;
  requiresSignature?: boolean;
  signatureData?: string;
  signerName?: string;
  signedAt?: string;
}

function getSigningBaseUrl(req: { headers: Record<string, string | string[] | undefined> }): string {
  const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
  const proto = req.headers["x-forwarded-proto"] || "https";
  const hostStr = Array.isArray(host) ? host[0] : host;
  const protoStr = Array.isArray(proto) ? proto[0] : proto;
  return `${protoStr}://${hostStr}`;
}

function signingRequestEmail(opts: {
  clientFirstName: string;
  documentName: string;
  signingLink: string;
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
          <p style="margin:4px 0 0;color:rgba(255,255,255,.85);font-size:14px">Document Signature Request</p>
        </td></tr>
        <tr><td style="padding:32px">
          <p style="margin:0 0 8px;color:#555;font-size:15px">Hi ${opts.clientFirstName},</p>
          <p style="margin:0 0 24px;color:#555;font-size:15px">You have a document ready for your signature. Please review and sign it at your earliest convenience.</p>
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f9f9;border-radius:8px;padding:20px;border:1px solid #eee;margin-bottom:24px">
            <tr><td style="padding:6px 0">
              <p style="margin:0;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.5px">Document</p>
              <p style="margin:4px 0 0;font-size:16px;font-weight:600;color:#1a1a1a">${opts.documentName}</p>
            </td></tr>
          </table>
          <div style="text-align:center;margin:32px 0">
            <a href="${opts.signingLink}" style="display:inline-block;background:#5C1A0B;color:#fff;text-decoration:none;padding:16px 40px;border-radius:8px;font-size:16px;font-weight:600;letter-spacing:.3px">View Quote</a>
          </div>
          <p style="margin:24px 0 0;color:#555;font-size:14px">Or copy and paste this link into your browser:</p>
          <p style="margin:8px 0 0;color:#5C1A0B;font-size:13px;word-break:break-all">${opts.signingLink}</p>
          <p style="margin:24px 0 0;color:#888;font-size:13px">By signing, you acknowledge that the electronic signature has the same legal validity as a handwritten signature.</p>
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

export const signingPublicRouter: IRouter = Router();

signingPublicRouter.get("/signing/:token", async (req, res) => {
  try {
    const [signingToken] = await db
      .select()
      .from(signingTokensTable)
      .where(eq(signingTokensTable.token, req.params.token));

    if (!signingToken) {
      res.status(404).json({ error: "Signing link not found" });
      return;
    }

    const [client] = await db
      .select({
        id: clientsTable.id,
        firstName: clientsTable.firstName,
        lastName: clientsTable.lastName,
        company: clientsTable.company,
      })
      .from(clientsTable)
      .where(eq(clientsTable.id, signingToken.clientId));

    if (!client) {
      res.status(404).json({ error: "Client not found" });
      return;
    }

    // The public signing page brands itself with the company that owns
    // the underlying document — never a hardcoded default.
    const identity = await getCompanyIdentity(signingToken.companyId);

    let documentDisplay: Record<string, unknown> = {};

    if (signingToken.documentType === "invoice_attachment") {
      const [invoice] = await db
        .select()
        .from(invoicesTable)
        .where(eq(invoicesTable.id, signingToken.documentId));

      if (invoice) {
        const attachments = (invoice.attachments as InvoiceAttachment[]) || [];
        const idx = signingToken.attachmentIndex ?? 0;
        const attachment = attachments[idx];
        documentDisplay = {
          invoiceNumber: invoice.invoiceNumber,
          invoiceTitle: invoice.title,
          attachmentName: attachment?.name,
          attachmentUrl: attachment?.url,
          alreadySigned: !!attachment?.signedAt,
          signedAt: attachment?.signedAt,
          signerName: attachment?.signerName,
        };
      }
    } else if (signingToken.documentType === "estimate") {
      const [estimate] = await db
        .select()
        .from(estimatesTable)
        .where(eq(estimatesTable.id, signingToken.documentId));

      if (estimate) {
        let quoteData: Record<string, unknown> = {};
        try {
          const parsed = typeof estimate.notes === "string" ? JSON.parse(estimate.notes) : null;
          if (parsed && parsed._quoteData) quoteData = parsed;
        } catch {}

        documentDisplay = {
          estimateNumber: estimate.estimateNumber,
          customerTerms: estimate.customerTerms,
          estimateTitle: estimate.title,
          total: estimate.total,
          scopeOfWork: (quoteData.scopeOfWork as string) || "",
          lineItems: Array.isArray(estimate.lineItems) ? estimate.lineItems : [],
          clientName: (quoteData.clientName as string) || "",
          clientEmail: (quoteData.clientEmail as string) || "",
          clientPhone: (quoteData.clientPhone as string) || "",
          clientAddress: (quoteData.clientAddress as string) || "",
          projectType: (quoteData.projectType as string) || "",
          additionalNotes: (quoteData.additionalNotes as string) || "",
          deposits: (quoteData.deposits as Record<string, unknown>) || {},
          quoteDate: (quoteData.date as string) || estimate.createdAt,
          alreadySigned: !!(quoteData.clientSignature),
          signedAt: quoteData.clientSignedAt,
          signerName: quoteData.clientSignerName,
          photos: readQuotePhotos(typeof estimate.notes === "string" ? estimate.notes : null),
        };
      }
    }

    res.json({
      status: signingToken.status,
      documentType: signingToken.documentType,
      documentId: signingToken.documentId,
      attachmentIndex: signingToken.attachmentIndex,
      documentName: signingToken.documentName,
      companyName: identity.name,
      client: {
        firstName: client.firstName,
        lastName: client.lastName,
        company: client.company,
      },
      documentDisplay,
    });
  } catch (err) {
    console.error("Signing get error:", err);
    res.status(500).json({ error: "Failed to load signing document" });
  }
});

signingPublicRouter.get("/signing/:token/document", async (req, res) => {
  try {
    const [signingToken] = await db
      .select()
      .from(signingTokensTable)
      .where(eq(signingTokensTable.token, req.params.token));

    if (!signingToken || signingToken.documentType !== "invoice_attachment") {
      res.status(404).json({ error: "Not found" });
      return;
    }

    const [invoice] = await db
      .select()
      .from(invoicesTable)
      .where(eq(invoicesTable.id, signingToken.documentId));

    if (!invoice) {
      res.status(404).json({ error: "Invoice not found" });
      return;
    }

    const attachments = (invoice.attachments as InvoiceAttachment[]) || [];
    const idx = signingToken.attachmentIndex ?? 0;
    const attachment = attachments[idx];

    if (!attachment?.objectPath) {
      res.status(404).json({ error: "Document not found" });
      return;
    }

    try {
      const objectFile = await objectStorageService.getObjectEntityFile(attachment.objectPath);
      const response = await objectStorageService.downloadObject(objectFile);
      res.status(response.status);
      response.headers.forEach((value, key) => res.setHeader(key, value));
      const reader = response.body?.getReader();
      if (!reader) { res.end(); return; }
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
    } catch (err) {
      if (err instanceof ObjectNotFoundError) {
        res.status(404).json({ error: "File not found in storage" });
      } else {
        throw err;
      }
    }
  } catch (err) {
    console.error("Signing document download error:", err);
    res.status(500).json({ error: "Failed to retrieve document" });
  }
});

signingPublicRouter.post("/signing/:token/submit", async (req, res) => {
  try {
    const parsed = validateBody(req, res, SubmitSigningBody);
    if (!parsed) return;
    const { signatureData, signerName } = parsed;

    // Atomically claim the token: only one concurrent submitter wins, so
    // downstream side effects (signature persistence, notifications, lead
    // stage updates) cannot fire twice for the same signing link.
    const claimed = await db
      .update(signingTokensTable)
      .set({ status: "signed", updatedAt: new Date() })
      .where(
        and(
          eq(signingTokensTable.token, req.params.token),
          eq(signingTokensTable.status, "pending"),
        ),
      )
      .returning();

    if (claimed.length === 0) {
      const [existing] = await db
        .select()
        .from(signingTokensTable)
        .where(eq(signingTokensTable.token, req.params.token));
      if (!existing) {
        res.status(404).json({ error: "Signing link not found" });
      } else {
        res.status(400).json({ error: "This document has already been signed" });
      }
      return;
    }
    const signingToken = claimed[0];

    const [client] = await db
      .select()
      .from(clientsTable)
      .where(eq(clientsTable.id, signingToken.clientId));

    const resolvedSignerName = signerName || (client ? `${client.firstName} ${client.lastName}` : "Client");

    if (signingToken.documentType === "invoice_attachment") {
      const [invoice] = await db
        .select()
        .from(invoicesTable)
        .where(eq(invoicesTable.id, signingToken.documentId));

      if (!invoice) {
        res.status(404).json({ error: "Invoice not found" });
        return;
      }

      const attachments: InvoiceAttachment[] = [...((invoice.attachments as InvoiceAttachment[]) || [])];
      const idx = signingToken.attachmentIndex ?? 0;

      if (!attachments[idx]) {
        res.status(404).json({ error: "Attachment not found" });
        return;
      }

      attachments[idx] = {
        ...attachments[idx],
        signatureData,
        signerName: resolvedSignerName,
        signedAt: new Date().toISOString(),
      };

      await db
        .update(invoicesTable)
        .set({ attachments, updatedAt: new Date() })
        .where(eq(invoicesTable.id, signingToken.documentId));

      try {
        const fileLabel = (attachments[idx] as any)?.fileName || "Document";
        await db.insert(notificationsTable).values({
          companyId: invoice.companyId!,
          type: "invoice_signed",
          title: `${fileLabel} signed by ${resolvedSignerName}`,
          message: `Invoice #${invoice.invoiceNumber ?? invoice.id} attachment signed.`,
          relatedType: "invoice",
          relatedId: invoice.id,
        });
      } catch (notifyErr) {
        console.error("Failed to create signed-invoice notification:", notifyErr);
      }
    } else if (signingToken.documentType === "estimate") {
      const [estimate] = await db
        .select()
        .from(estimatesTable)
        .where(eq(estimatesTable.id, signingToken.documentId));

      if (!estimate) {
        res.status(404).json({ error: "Estimate not found" });
        return;
      }

      let quoteData: Record<string, unknown> = {};
      try {
        const parsed = typeof estimate.notes === "string" ? JSON.parse(estimate.notes) : null;
        if (parsed && parsed._quoteData) quoteData = parsed;
      } catch {}

      const updatedData = {
        ...quoteData,
        _quoteData: true,
        clientSignature: signatureData,
        clientSignedAt: new Date().toISOString(),
        clientSignerName: resolvedSignerName,
      };

      await db
        .update(estimatesTable)
        .set({ notes: JSON.stringify(updatedData), updatedAt: new Date() })
        .where(eq(estimatesTable.id, signingToken.documentId));

      try {
        const numberLabel = estimate.estimateNumber || `#${estimate.id}`;
        await db.insert(notificationsTable).values({
          companyId: estimate.companyId!,
          type: "estimate_signed",
          title: `Quote ${numberLabel} signed by ${resolvedSignerName}`,
          message: estimate.title
            ? `${estimate.title} — ready to schedule.`
            : `Quote signed and ready to schedule.`,
          relatedType: "estimate",
          relatedId: estimate.id,
        });
      } catch (notifyErr) {
        console.error("Failed to create signed-estimate notification:", notifyErr);
      }

      // Auto-move any matching "new" lead to "Scheduled" once the quote is
      // signed. The tiered matching, the ">1 is ambiguous → skip + notify"
      // guard, and the try/catch isolation all live in the shared helper so
      // the in-app signature-pad save path behaves identically.
      await advanceSignedLead(estimate, client, db);
      // NOTE: no customer email is sent at signing time. The office holds
      // the thank-you until the 25% deposit payment link is entered on the
      // RTP checklist, which sends one combined email — including the
      // plat-of-survey upload link for permit-flagged quotes (see
      // routes/rtp.ts).
    }

    // Token was already atomically claimed (status -> "signed") at the top
    // of this handler. No second update is needed here.

    res.json({ success: true });
  } catch (err) {
    console.error("Signing submit error:", err);
    res.status(500).json({ error: "Failed to save signature" });
  }
});

export const signingPrivateRouter: IRouter = Router();

signingPrivateRouter.post("/signing/send", async (req, res) => {
  try {
    const parsed = validateBody(req, res, SendSigningBody);
    if (!parsed) return;
    const { documentType, documentId, attachmentIndex, via, additionalEmails } = parsed;

    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    let clientId: number;
    let documentName: string;
    // For estimates, the customer's email is sometimes only present on the
    // quote itself (quoteData.clientEmail entered in the quote editor) and was
    // never written to the client record — e.g. a quote created before the
    // client had contact info. Capture it here so the email gate below can fall
    // back to it (and backfill the client) instead of failing with "no email
    // on file" while the email is sitting right on the quote.
    let quoteClientEmail: string | null = null;

    // Same lightweight check the client uses (mirrors view-quote's EMAIL_RE)
    // so we never try to send to a malformed quote email.
    const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (documentType === 'invoice_attachment') {
      if (attachmentIndex === undefined || attachmentIndex === null) {
        res.status(400).json({ error: "attachmentIndex is required for invoice_attachment" });
        return;
      }

      const [invoice] = await db.select().from(invoicesTable).where(and(eq(invoicesTable.id, documentId), eq(invoicesTable.companyId, companyId)));
      if (!invoice) {
        res.status(404).json({ error: "Invoice not found" });
        return;
      }

      const attachments = (invoice.attachments as InvoiceAttachment[]) || [];
      const attachment = attachments[attachmentIndex];
      if (!attachment) {
        res.status(404).json({ error: "Attachment not found" });
        return;
      }

      clientId = invoice.clientId;
      documentName = attachment.name || `Invoice Attachment #${attachmentIndex + 1}`;
    } else {
      const [estimate] = await db.select().from(estimatesTable).where(and(eq(estimatesTable.id, documentId), eq(estimatesTable.companyId, companyId)));
      if (!estimate) {
        res.status(404).json({ error: "Estimate not found" });
        return;
      }
      // Refuse to send a draft quote to a customer for signing — drafts
      // are intentionally unpublished work-in-progress. The admin must
      // publish first (either via the Save & Publish button or from the
      // Drafts section on the New Leads page).
      if (estimate.status === "draft") {
        res.status(400).json({ error: "Publish this draft before sending it for signature." });
        return;
      }

      clientId = estimate.clientId;
      documentName = estimate.title || `Estimate #${estimate.estimateNumber}`;

      // Pull the email entered on the quote itself, used as a fallback below.
      try {
        const meta = typeof estimate.notes === "string" ? JSON.parse(estimate.notes) : null;
        const raw =
          meta && typeof meta.clientEmail === "string" ? meta.clientEmail.trim() : "";
        if (raw && EMAIL_RE.test(raw)) quoteClientEmail = raw;
      } catch {}
    }

    const [client] = await db.select().from(clientsTable).where(and(eq(clientsTable.id, clientId), eq(clientsTable.companyId, companyId)));
    if (!client) {
      res.status(404).json({ error: "Client not found" });
      return;
    }

    if (!client.email) {
      // Recover a usable email the admin already entered elsewhere, in order:
      // (1) the email typed on the quote itself, then (2) any linked lead's
      // email. Whichever we find, backfill it onto the client so the record is
      // permanently fixed and future sends don't have to fall back again.
      let fallbackEmail: string | null = quoteClientEmail;
      if (!fallbackEmail) {
        const candidateLeads = await db
          .select()
          .from(leadsTable)
          .where(and(
            eq(leadsTable.companyId, companyId),
            eq(leadsTable.convertedToClientId, clientId),
          ));
        const leadWithEmail = candidateLeads.find((l) => {
          const e = l.email?.trim();
          return !!e && EMAIL_RE.test(e);
        });
        fallbackEmail = leadWithEmail?.email?.trim() || null;
      }
      if (fallbackEmail) {
        await db
          .update(clientsTable)
          .set({ email: fallbackEmail, updatedAt: new Date() })
          .where(eq(clientsTable.id, clientId));
        client.email = fallbackEmail;
      } else {
        res.status(400).json({ error: "Client has no email address on file" });
        return;
      }
    }

    const token = randomBytes(32).toString("hex");
    await db.insert(signingTokensTable).values({
      token,
      companyId,
      documentType,
      documentId,
      attachmentIndex: attachmentIndex ?? null,
      clientId,
      status: "pending",
      sentVia: via,
      documentName,
    });

    const baseUrl = getSigningBaseUrl(req);
    const signingLink = `${baseUrl}/sign/${token}`;
    const sent: string[] = [];
    const errors: string[] = [];

    // Build the recipient list: primary client email first, then any
    // additional emails the admin entered. Dedupe case-insensitively so
    // typing the client's own email into the "Also send to" field
    // doesn't produce a double-send.
    const recipients: string[] = [];
    const seen = new Set<string>();
    const addRecipient = (raw: string | null | undefined) => {
      if (!raw) return;
      const trimmed = raw.trim();
      if (!trimmed) return;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      recipients.push(trimmed);
    };
    addRecipient(client.email);
    if (Array.isArray(additionalEmails)) {
      for (const extra of additionalEmails) addRecipient(extra);
    }

    // Defense-in-depth: the earlier `if (!client.email)` check already
    // refuses missing emails, but a whitespace-only primary email would
    // slip past that truthy check and get trimmed away here, leaving
    // recipients empty. Without this guard we would 201-success without
    // actually sending anything.
    if (recipients.length === 0) {
      res.status(400).json({ error: "No valid recipient email addresses." });
      return;
    }

    const identity = await getCompanyIdentity(companyId);
    for (const recipient of recipients) {
      try {
        await sendOutlookEmail({
          to: recipient,
          subject: `Signature Required: ${documentName}`,
          html: signingRequestEmail({
            clientFirstName: client.firstName,
            documentName,
            signingLink,
            companyName: identity.name,
          }),
          companyId,
        });
        sent.push(`email (${recipient})`);
      } catch (emailErr) {
        errors.push(
          `Email to ${recipient} failed: ${emailErr instanceof Error ? emailErr.message : String(emailErr)}`,
        );
      }
    }

    if (sent.length === 0 && errors.length > 0) {
      res.status(500).json({ error: errors.join("; ") });
      return;
    }

    res.status(201).json({ success: true, token, sent, errors: errors.length > 0 ? errors : undefined });
  } catch (err) {
    console.error("Signing send error:", err);
    res.status(500).json({ error: err instanceof Error ? err.message : "Failed to send signing request" });
  }
});

signingPrivateRouter.get("/signing-status", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const { documentType, documentId, attachmentIndex } = req.query as {
      documentType?: string;
      documentId?: string;
      attachmentIndex?: string;
    };

    if (!documentType || !documentId) {
      res.status(400).json({ error: "documentType and documentId are required" });
      return;
    }

    const conditions = [
      eq(signingTokensTable.documentType, documentType),
      eq(signingTokensTable.documentId, parseInt(documentId)),
      eq(signingTokensTable.companyId, companyId),
    ];

    if (attachmentIndex !== undefined) {
      conditions.push(eq(signingTokensTable.attachmentIndex, parseInt(attachmentIndex)));
    }

    const [latestToken] = await db
      .select()
      .from(signingTokensTable)
      .where(and(...conditions))
      .orderBy(desc(signingTokensTable.createdAt))
      .limit(1);

    res.json({
      status: latestToken?.status ?? "unsigned",
      sentVia: latestToken?.sentVia,
      createdAt: latestToken?.createdAt,
    });
  } catch (err) {
    console.error("Signing status error:", err);
    res.status(500).json({ error: "Failed to get signing status" });
  }
});
