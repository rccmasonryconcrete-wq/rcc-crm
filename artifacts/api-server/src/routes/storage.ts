import { Router, type IRouter, type Request, type Response } from "express";
import { Readable } from "stream";
import { ObjectStorageService, ObjectNotFoundError } from "../lib/objectStorage";
import { ObjectPermission } from "../lib/objectAcl";
import { db, clientsTable, invoicesTable } from "@workspace/db";
import { eq, sql, and } from "drizzle-orm";

const ALLOWED_UPLOAD_MIME_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
]);

const MAX_UPLOAD_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB

interface UploadUrlBody {
  name: string;
  invoiceId?: number;
  size?: number;
  contentType?: string;
}

function parseUploadUrlBody(data: unknown): { success: true; data: UploadUrlBody } | { success: false } {
  if (
    !data ||
    typeof data !== "object" ||
    !("name" in data) ||
    typeof (data as Record<string, unknown>).name !== "string"
  ) {
    return { success: false };
  }
  const d = data as Record<string, unknown>;
  return {
    success: true,
    data: {
      name: d.name as string,
      invoiceId: typeof d.invoiceId === "number" ? d.invoiceId : undefined,
      size: typeof d.size === "number" ? d.size : undefined,
      contentType: typeof d.contentType === "string" ? d.contentType : undefined,
    },
  };
}

const router: IRouter = Router();
const objectStorageService = new ObjectStorageService();

/**
 * POST /storage/uploads/request-url
 *
 * Request a presigned URL for file upload.
 * Object-level constraint: when an invoiceId is supplied, the invoice must exist
 * before a presigned URL is issued. This prevents URLs being generated for
 * nonexistent invoices. Uploads during new-invoice creation (pre-ID) are allowed
 * without an invoiceId — this is consistent with the prototype's unauthenticated
 * admin surface, where all /api routes are open.
 */
router.post("/storage/uploads/request-url", async (req: Request, res: Response) => {
  const parsed = parseUploadUrlBody(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Missing or invalid required fields" });
    return;
  }

  const { name, invoiceId, size, contentType } = parsed.data;

  if (contentType && !ALLOWED_UPLOAD_MIME_TYPES.has(contentType)) {
    res.status(415).json({ error: "Unsupported file type" });
    return;
  }

  if (size !== undefined && size > MAX_UPLOAD_SIZE_BYTES) {
    res.status(413).json({ error: "File too large (max 25 MB)" });
    return;
  }

  try {
    const companyId = req.user?.companyId;
    if (!companyId) {
      res.status(401).json({ error: "No company context" });
      return;
    }

    if (invoiceId !== undefined) {
      const [invoice] = await db
        .select({ id: invoicesTable.id })
        .from(invoicesTable)
        .where(and(eq(invoicesTable.id, invoiceId), eq(invoicesTable.companyId, companyId)));

      if (!invoice) {
        res.status(404).json({ error: "Invoice not found" });
        return;
      }
    }

    const uploadURL = await objectStorageService.getObjectEntityUploadURL();
    const objectPath = objectStorageService.normalizeObjectEntityPath(uploadURL);

    res.json({ uploadURL, objectPath, metadata: { name, size, contentType } });
  } catch (error) {
    console.error("Error generating upload URL:", error);
    res.status(500).json({ error: "Failed to generate upload URL" });
  }
});

/**
 * GET /storage/public-objects/*
 *
 * Serve public assets from PUBLIC_OBJECT_SEARCH_PATHS.
 * These are unconditionally public — no authentication or ACL checks.
 * IMPORTANT: Always provide this endpoint when object storage is set up.
 */
router.get("/storage/public-objects/*filePath", async (req: Request, res: Response) => {
  try {
    const raw = req.params.filePath;
    const filePath = Array.isArray(raw) ? raw.join("/") : raw;
    const file = await objectStorageService.searchPublicObject(filePath);
    if (!file) {
      res.status(404).json({ error: "File not found" });
      return;
    }

    const response = await objectStorageService.downloadObject(file);

    res.status(response.status);
    response.headers.forEach((value, key) => res.setHeader(key, value));

    if (response.body) {
      const nodeStream = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
      nodeStream.pipe(res);
    } else {
      res.end();
    }
  } catch (error) {
    console.error("Error serving public object:", error);
    res.status(500).json({ error: "Failed to serve public object" });
  }
});

/**
 * GET /storage/objects/*
 *
 * Serve object entities from PRIVATE_OBJECT_DIR.
 * These are served from a separate path from /public-objects and can optionally
 * be protected with authentication or ACL checks based on the use case.
 */
router.get("/storage/objects/*path", async (req: Request, res: Response) => {
  try {
    const raw = req.params.path;
    const wildcardPath = Array.isArray(raw) ? raw.join("/") : raw;
    const objectPath = `/objects/${wildcardPath}`;
    const objectFile = await objectStorageService.getObjectEntityFile(objectPath);

    // Access control: require a valid portalToken that owns this attachment.
    // The token must belong to a client whose invoice contains this specific objectPath.
    // Unauthenticated requests are rejected — admin attachment views use presigned upload
    // URLs and do not need to download files through this endpoint.
    const { portalToken } = req.query as { portalToken?: string };
    if (!portalToken) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const rows = await db.execute(sql`
      SELECT 1
      FROM ${invoicesTable} i
      JOIN ${clientsTable} c ON c.id = i.client_id
      WHERE c.portal_token = ${portalToken}
        AND i.attachments @> jsonb_build_array(jsonb_build_object('objectPath', ${objectPath}::text))
      LIMIT 1
    `);
    if (!rows.rows || rows.rows.length === 0) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const response = await objectStorageService.downloadObject(objectFile);

    res.status(response.status);
    response.headers.forEach((value, key) => res.setHeader(key, value));

    if (response.body) {
      const nodeStream = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
      nodeStream.pipe(res);
    } else {
      res.end();
    }
  } catch (error) {
    console.error("Error serving object:", error);
    if (error instanceof ObjectNotFoundError) {
      res.status(404).json({ error: "Object not found" });
      return;
    }
    res.status(500).json({ error: "Failed to serve object" });
  }
});

export default router;
