import { Router, type IRouter } from "express";
import { db, leadContractsTable } from "@workspace/db";
import { eq, desc, and } from "drizzle-orm";
import { ObjectStorageService } from "../lib/objectStorage";
import { Readable } from "stream";

const router: IRouter = Router();
const objectStorageService = new ObjectStorageService();

const ALLOWED_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);
const MAX_SIZE = 25 * 1024 * 1024;

router.get("/leads/:leadId/contracts", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const leadId = parseInt(req.params.leadId, 10);
    const contracts = await db
      .select()
      .from(leadContractsTable)
      .where(and(eq(leadContractsTable.leadId, leadId), eq(leadContractsTable.companyId, companyId)))
      .orderBy(desc(leadContractsTable.createdAt));
    res.json(contracts);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch contracts" });
  }
});

router.post("/leads/:leadId/contracts/upload-url", async (req, res) => {
  try {
    const { contentType, size, fileName } = req.body as { contentType?: string; size?: number; fileName?: string };
    if (!contentType || !fileName) {
      res.status(400).json({ error: "contentType and fileName are required" });
      return;
    }
    if (!ALLOWED_TYPES.has(contentType)) {
      res.status(415).json({ error: "Only PDF, image, and Word documents are allowed" });
      return;
    }
    if (size !== undefined && size > MAX_SIZE) {
      res.status(413).json({ error: "File too large (max 25 MB)" });
      return;
    }
    const uploadURL = await objectStorageService.getObjectEntityUploadURL();
    const objectPath = objectStorageService.normalizeObjectEntityPath(uploadURL);
    res.json({ uploadURL, objectPath });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to generate upload URL" });
  }
});

router.post("/leads/:leadId/contracts", async (req, res) => {
  try {
    const leadId = parseInt(req.params.leadId, 10);
    const { objectPath, fileName, fileSize, contentType } = req.body;
    if (!objectPath || !fileName) {
      res.status(400).json({ error: "objectPath and fileName are required" });
      return;
    }
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const [contract] = await db.insert(leadContractsTable).values({
      leadId,
      companyId,
      objectPath,
      fileName,
      fileSize: fileSize || null,
      contentType: contentType || null,
    }).returning();
    res.status(201).json(contract);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to save contract" });
  }
});

router.get("/leads/contracts/:id/download", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id, 10);
    const [contract] = await db.select().from(leadContractsTable).where(and(eq(leadContractsTable.id, id), eq(leadContractsTable.companyId, companyId)));
    if (!contract) {
      res.status(404).json({ error: "Contract not found" });
      return;
    }
    const objectFile = await objectStorageService.getObjectEntityFile(contract.objectPath);
    const response = await objectStorageService.downloadObject(objectFile);
    res.status(response.status);
    if (contract.contentType) res.setHeader("Content-Type", contract.contentType);
    res.setHeader("Content-Disposition", `inline; filename="${contract.fileName}"`);
    response.headers.forEach((value, key) => {
      if (key !== "content-type" && key !== "content-disposition") res.setHeader(key, value);
    });
    if (response.body) {
      const nodeStream = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
      nodeStream.pipe(res);
    } else {
      res.end();
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to download contract" });
  }
});

router.delete("/leads/contracts/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id, 10);
    await db.delete(leadContractsTable).where(and(eq(leadContractsTable.id, id), eq(leadContractsTable.companyId, companyId)));
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete contract" });
  }
});

export default router;
