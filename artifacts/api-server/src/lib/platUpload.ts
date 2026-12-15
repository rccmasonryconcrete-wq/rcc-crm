import { randomBytes } from "crypto";
import { db, signingTokensTable } from "@workspace/db";

// Category used for customer-uploaded plats of survey in job_documents.
export const PLAT_OF_SURVEY_CATEGORY = "plat-of-survey";

// signing_tokens.document_type value for plat-of-survey upload links. The
// token stays "pending" forever so the customer can upload multiple files
// (front/back photos, a revised PDF, etc.) from the same link.
export const PLAT_UPLOAD_TOKEN_TYPE = "plat_upload";

/**
 * When a just-signed quote is flagged `permitNeeded`, mint a token-gated
 * public upload link where the customer can send us their plat of survey.
 * Returns the absolute URL, or null when the quote doesn't need a permit
 * (or anything fails — this must never break the signing flow, so it is
 * fully self-isolating).
 *
 * Called ONLY from the two live signing paths (public signing link + in-app
 * signature pad), mirroring the signed-quote confirmation email. It is
 * deliberately NOT wired into advanceSignedLead: backfills/sweeps reuse that
 * helper and must never generate customer-facing links for old quotes.
 */
export async function createPlatUploadLinkIfPermitNeeded(opts: {
  companyId: number | null | undefined;
  estimateId: number;
  clientId: number | null | undefined;
  quoteData: Record<string, unknown> | null | undefined;
  baseUrl: string;
}): Promise<string | null> {
  if (opts.quoteData?.permitNeeded !== true) return null;
  if (!opts.companyId || !opts.clientId) return null;
  try {
    const token = randomBytes(32).toString("hex");
    await db.insert(signingTokensTable).values({
      token,
      companyId: opts.companyId,
      documentType: PLAT_UPLOAD_TOKEN_TYPE,
      documentId: opts.estimateId,
      attachmentIndex: null,
      clientId: opts.clientId,
      status: "pending",
      sentVia: "email",
      documentName: "Plat of Survey Upload",
    });
    return `${opts.baseUrl}/plat-upload/${token}`;
  } catch (err) {
    console.error("[PlatUpload] Failed to create plat upload token:", err);
    return null;
  }
}
