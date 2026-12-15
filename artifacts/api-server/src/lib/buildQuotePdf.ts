import { downloadFileFromDrive } from "./googleDrive";
import { runInWorker } from "./runInWorker";
import { readQuotePhotos } from "./quotePhotos";
import { type QuotePdfPhoto, type QuotePdfData } from "./quotePdf";
import type { CustomerTermsSnapshot } from "@workspace/customer-terms";

// The minimal estimate shape needed to render a customer-facing quote PDF.
// Both signing paths (public link + in-app pad) already load the full
// estimate row, so they can pass it straight through.
export interface QuotePdfEstimate {
  customerTerms?: unknown;
  id: number;
  companyId: number | null;
  estimateNumber: string | null;
  notes: string | null;
  lineItems: unknown;
  subtotal: unknown;
  taxRate: unknown;
  taxAmount: unknown;
  total: unknown;
  createdAt: Date | null;
}

function parseQuoteData(notes: string | null): Record<string, any> {
  if (!notes) return {};
  try {
    const parsed = JSON.parse(notes);
    if (parsed && parsed._quoteData) return parsed;
  } catch {}
  return {};
}

/**
 * Render the signed quote as a PDF buffer, embedding any project photos
 * attached to the quote. Mirrors the assembly used when the signed quote is
 * archived to Drive so the customer's emailed copy matches what staff see.
 *
 * Best-effort: returns `null` if generation fails (e.g. a worker or Drive
 * error) so the caller can still send the confirmation email without an
 * attachment rather than failing the signing flow.
 */
export async function buildSignedQuotePdf(
  estimate: QuotePdfEstimate,
  clientNameFallback?: string | null,
): Promise<{ buffer: Buffer; fileName: string } | null> {
  try {
    const quoteData = parseQuoteData(estimate.notes);

    // Fetch attached project photos so the emailed copy embeds them too.
    const photoMeta = readQuotePhotos(estimate.notes);
    const photos: QuotePdfPhoto[] = [];
    for (const meta of photoMeta) {
      try {
        const { stream } = await downloadFileFromDrive(meta.driveFileId);
        const reader = stream.getReader();
        const parts: Uint8Array[] = [];
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) parts.push(value);
        }
        photos.push({
          buffer: Buffer.concat(parts),
          fileName: meta.fileName,
          mimeType: meta.mimeType,
        });
      } catch (err) {
        console.warn(
          `[buildSignedQuotePdf] Could not download photo ${meta.driveFileId} for embedding:`,
          err,
        );
      }
    }

    const pdfBytes = await runInWorker<Uint8Array, QuotePdfData>("quotePdfWorker", {
      customerTerms: estimate.customerTerms as CustomerTermsSnapshot | null,
      companyId: estimate.companyId ?? null,
      estimateNumber: estimate.estimateNumber ?? String(estimate.id),
      date:
        quoteData.date ||
        (estimate.createdAt ? estimate.createdAt.toISOString() : new Date().toISOString()),
      clientName: quoteData.clientName || clientNameFallback || "",
      clientEmail: quoteData.clientEmail,
      clientPhone: quoteData.clientPhone,
      clientAddress: quoteData.clientAddress,
      projectManagerName: quoteData.projectManagerName,
      projectManagerPhone: quoteData.projectManagerPhone,
      permitNeeded: !!quoteData.permitNeeded,
      governmentContract: !!quoteData.governmentContract,
      solicitationNumber: typeof quoteData.solicitationNumber === "string" ? quoteData.solicitationNumber : "",
      commercial: !!quoteData.commercial,
      scopeOfWork: quoteData.scopeOfWork || "",
      lineItems: (estimate.lineItems as any[]) || [],
      subtotal: Number(estimate.subtotal ?? 0),
      taxRate: Number(estimate.taxRate ?? 0),
      taxAmount: Number(estimate.taxAmount ?? 0),
      total: Number(estimate.total ?? 0),
      depositScheduling: quoteData.deposits?.scheduling,
      depositCommencement: quoteData.deposits?.commencement,
      depositCompletion: quoteData.deposits?.completion,
      additionalNotes: quoteData.additionalNotes || "",
      clientSignature: quoteData.clientSignature,
      contractorSignature: quoteData.contractorSignature,
      clientSignedAt: quoteData.clientSignedAt,
      contractorSignedAt: quoteData.contractorSignedAt,
      photos,
    });

    const buffer = Buffer.from(pdfBytes.buffer, pdfBytes.byteOffset, pdfBytes.byteLength);
    const fileName = `RCC_Quote_${estimate.estimateNumber || estimate.id}.pdf`;
    return { buffer, fileName };
  } catch (err) {
    console.error("[buildSignedQuotePdf] Failed to render quote PDF:", err);
    return null;
  }
}
