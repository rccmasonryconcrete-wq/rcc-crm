import type { Response } from "express";
import { ObjectStorageService, ObjectNotFoundError } from "./objectStorage";

// Content types we can safely render inline in the browser. Limited to
// PDFs and common raster image formats — NOT SVG, since SVGs can carry
// active script content and rendering one inline would expose any
// future viewer (admin or worker) to XSS in the calling tenant's
// session. Anything outside this set is forced to
// `application/octet-stream` with `Content-Disposition: attachment` so
// the browser can never sniff its way into executing it.
const INLINE_SAFE_CONTENT_TYPES = new Set<string>([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
]);

function sanitizeFilename(name: string | null | undefined, fallback: string): string {
  const safe = (name ?? "").replace(/[\r\n"\\]/g, "").trim();
  return safe || fallback;
}

// Stream a company insurance document to the response. Inspects the
// stored object's metadata to decide whether the file is safe to render
// inline (PDF/raster image) or should be force-downloaded as an opaque
// blob. The client never gets to influence this — we read it from the
// object-storage metadata that was set at upload time.
//
// Writes the full HTTP response itself: 404 JSON when the doc is not
// on file, otherwise headers + a piped read stream. Callers should NOT
// touch the response after awaiting this function.
export async function streamCompanyInsuranceDoc(
  res: Response,
  params: {
    objectPath: string | null | undefined;
    fileName: string | null | undefined;
    // When true, always emit `Content-Disposition: attachment` regardless
    // of whether the stored content type is one we'd normally render
    // inline. Used by the worker portal's "Download" action so a worker
    // can save a copy locally to hand off on site.
    forceDownload?: boolean;
  },
): Promise<void> {
  const { objectPath, fileName, forceDownload } = params;
  if (!objectPath) {
    res.status(404).json({ error: "Document not on file" });
    return;
  }

  try {
    const svc = new ObjectStorageService();
    const file = await svc.getObjectEntityFile(objectPath);
    const [metadata] = await file.getMetadata();
    const storedContentType = typeof metadata.contentType === "string" ? metadata.contentType : "";
    const headers = resolveInsuranceDocHeaders(storedContentType, fileName, { forceDownload });
    res.setHeader("Content-Type", headers.contentType);
    res.setHeader("Content-Disposition", headers.contentDisposition);
    // Always prevent the browser from sniffing past our declared type.
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, max-age=3600");
    if (metadata.size) res.setHeader("Content-Length", String(metadata.size));

    const nodeStream = file.createReadStream();
    nodeStream.on("error", (err) => {
      console.error("Insurance doc stream error:", err);
      // Headers are already set/sent by the time bytes flow, so all we can
      // do mid-stream is end the response.
      if (!res.headersSent) res.status(500).json({ error: "Failed to load document" });
      else res.end();
    });
    nodeStream.pipe(res);
  } catch (err) {
    if (err instanceof ObjectNotFoundError) {
      // The company has a path on file, but the object isn't in the bucket
      // the server is currently configured for. Log the resolved location +
      // env so a bucket/dir mismatch (or a deleted object) is diagnosable
      // instead of surfacing as an opaque 404.
      console.error(
        "Insurance document not found in object storage:",
        JSON.stringify({
          objectPath,
          resolvedPath: err.resolvedPath ?? null,
          privateObjectDir: process.env.PRIVATE_OBJECT_DIR ?? null,
          defaultBucket: process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID ?? null,
        }),
      );
      if (!res.headersSent) sendInsuranceDocNotFound(res);
      return;
    }
    console.error("Error serving company insurance document:", err);
    if (!res.headersSent) res.status(500).json({ error: "Failed to load document" });
  }
}

// When a document is on file but its underlying object can't be found,
// respond with a clear, accurate message rather than a bare 404. Browser
// tabs (which open the View/Download link directly) get a small HTML page;
// API clients get JSON. Both carry the same human-readable reason.
function sendInsuranceDocNotFound(res: Response): void {
  const message =
    "This insurance document is no longer available in storage. " +
    "It may have been removed — please re-upload it from Settings.";
  res.status(404);
  res.setHeader("Cache-Control", "no-store");
  const accept = typeof res.req?.headers?.accept === "string" ? res.req.headers.accept : "";
  if (accept.includes("text/html")) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
        `<meta name="viewport" content="width=device-width, initial-scale=1">` +
        `<title>Document unavailable</title></head>` +
        `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1f2937">` +
        `<h1 style="font-size:1.25rem">Document unavailable</h1>` +
        `<p style="line-height:1.5">${message}</p>` +
        `</body></html>`,
    );
    return;
  }
  res.json({ error: message });
}

// Pure helper exported for unit testing — given a stored content type,
// returns the response headers we'll emit. Keeps the inline-vs-attachment
// rules covered by a fast unit test that doesn't need to mock object
// storage.
export function resolveInsuranceDocHeaders(
  storedContentType: string,
  fileName: string | null | undefined,
  options?: { forceDownload?: boolean },
): { contentType: string; contentDisposition: string } {
  const lowerCt = (storedContentType || "").toLowerCase();
  const safeName = sanitizeFilename(fileName, "insurance-document");
  const inlineSafe = INLINE_SAFE_CONTENT_TYPES.has(lowerCt);
  if (inlineSafe && !options?.forceDownload) {
    return {
      contentType: storedContentType,
      contentDisposition: `inline; filename="${safeName}"`,
    };
  }
  // Force-download keeps the real content type so the saved file opens
  // normally on the worker's device; unsafe types still get coerced to
  // octet-stream so the browser can never sniff into executing them.
  return {
    contentType: inlineSafe ? storedContentType : "application/octet-stream",
    contentDisposition: `attachment; filename="${safeName}"`,
  };
}

export const INLINE_SAFE_INSURANCE_CONTENT_TYPES = INLINE_SAFE_CONTENT_TYPES;
