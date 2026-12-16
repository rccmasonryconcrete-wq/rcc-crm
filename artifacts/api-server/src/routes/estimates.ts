import { Router, type IRouter } from "express";
import multer from "multer";
import { db, estimatesTable, clientsTable, jobsTable, invoicesTable, scheduleTable, type Estimate } from "@workspace/db";
import { eq, sql, like, and, getTableColumns } from "drizzle-orm";
import { z } from "zod";
import { CreateEstimateBody, UpdateEstimateBody, SetEstimateSiteVisitDateBody, SetEstimateReachedOutBody, expectedUpdatedAtZ } from "@workspace/api-zod";
import { validateClientOwnership, validateJobOwnership } from "../lib/tenantGuard";
import { uploadFileToJobFolder, deleteFileFromDrive } from "../lib/googleDrive";
import { readQuotePhotos } from "../lib/quotePhotos";
import { buildStaleRowConflict, parseExpectedUpdatedAt } from "../lib/rowConcurrency";
import { nextEstimateNumber, isEstimateNumberConflict } from "../lib/estimateNumber";
import { validateBody } from "../lib/validateBody";
import { readIdempotencyKey, isIdempotencyKeyConflict } from "../lib/idempotency";
import { paramString } from "../lib/requireString";
import { advanceSignedLead } from "../lib/advanceSignedLead";
import { syncQuotePricingForEstimate } from "../lib/syncQuotePricing";

// PATCH /estimates/:id/photos/:driveFileId — update a single photo's
// caption. The optimistic-concurrency token is validated in the same pass
// via the shared `expectedUpdatedAtZ` schema so handlers can rely on a
// single typed parsed body. (This endpoint is not in the OpenAPI spec yet
// so the schema is composed locally rather than re-used from a generated
// schema.)
const PatchPhotoCaptionBody = z.object({
  caption: z.union([
    z.string().max(200, "caption must be 200 characters or fewer"),
    z.null(),
  ]),
  expectedUpdatedAt: expectedUpdatedAtZ,
});

// PUT /estimates/:id/photos/order — reorder existing photos.
const ReorderPhotosBody = z.object({
  orderedIds: z
    .array(z.string().min(1))
    .min(1, "orderedIds must be a non-empty array of driveFileIds"),
  expectedUpdatedAt: expectedUpdatedAtZ,
});

// POST /estimates/:id/photos/upload — multipart upload. multer parses the
// files; non-file form fields land on req.body as strings, so the only
// schema-validated field is the optimistic-concurrency token.
const UploadPhotosBody = z.object({
  expectedUpdatedAt: expectedUpdatedAtZ,
});

const STALE_QUOTE_PHOTO_MESSAGE =
  "These photos were modified by someone else. Reload to see the latest changes.";

function buildStalePhotoConflict(id: number, companyId: number) {
  return buildStaleRowConflict(estimatesTable, id, companyId, STALE_QUOTE_PHOTO_MESSAGE);
}

const router: IRouter = Router();

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif"];
    cb(null, allowed.includes(file.mimetype));
  },
});

type LineItem = { total: number };

function calcTotals(lineItems: ReadonlyArray<LineItem>, taxRate: number) {
  const subtotal = lineItems.reduce(
    (sum, item) => sum + Number(item.total || 0),
    0,
  );
  const taxAmount = subtotal * taxRate;
  const total = subtotal + taxAmount;
  return { subtotal, taxAmount, total };
}

// Best-effort JSON parse for the quote-data blob stored inside estimate
// `notes`. Returns a mutable object on success, or `null` if the value
// isn't a JSON object — both are valid states (workers may store plain
// text notes for legacy estimates).
type QuoteData = Record<string, unknown> & {
  photos?: unknown;
  photosDriveIds?: unknown;
};

function parseQuoteData(value: unknown): QuoteData | null {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as QuoteData;
    }
  } catch {}
  return null;
}

// Keep the calendar in sync with a draft's site-visit date. There is at most
// one `site_visit` schedule row per estimate (enforced by a partial unique
// index), linked back via `estimateId`. Setting a date upserts that single
// row; clearing it (null) removes the row so a cancelled visit drops off the
// calendar. The entry carries the draft's client so it shows under the right
// customer, and a `site_visit` type so the frontend renders it distinctly.
async function syncSiteVisitEntry(args: {
  estimateId: number;
  companyId: number;
  clientId: number;
  estimateNumber: string;
  title: string | null;
  siteVisitDate: string | null;
  siteVisitTime: string | null;
  siteVisitCrew: string | null;
}): Promise<void> {
  const { estimateId, companyId, clientId, estimateNumber, title, siteVisitDate, siteVisitTime, siteVisitCrew } = args;
  const entryTitle = `Site Visit: ${title?.trim() || `#${estimateNumber}`}`;

  const [existing] = await db
    .select({ id: scheduleTable.id })
    .from(scheduleTable)
    .where(and(
      eq(scheduleTable.companyId, companyId),
      eq(scheduleTable.estimateId, estimateId),
      eq(scheduleTable.type, "site_visit"),
    ));

  if (!siteVisitDate) {
    if (existing) {
      await db.delete(scheduleTable).where(and(
        eq(scheduleTable.id, existing.id),
        eq(scheduleTable.companyId, companyId),
      ));
    }
    return;
  }

  if (existing) {
    await db.update(scheduleTable).set({
      date: siteVisitDate,
      startTime: siteVisitTime,
      crew: siteVisitCrew,
      title: entryTitle,
      clientId,
      updatedAt: new Date(),
    }).where(and(
      eq(scheduleTable.id, existing.id),
      eq(scheduleTable.companyId, companyId),
    ));
  } else {
    await db.insert(scheduleTable).values({
      companyId,
      estimateId,
      clientId,
      title: entryTitle,
      date: siteVisitDate,
      startTime: siteVisitTime,
      crew: siteVisitCrew,
      type: "site_visit",
    });
  }
}

// Drop the linked `site_visit` calendar entry for an estimate. Used when a
// draft is deleted or converted out of draft status: the walk-through entry is
// a drafts-only concept, so the row would otherwise be orphaned on the
// calendar. Idempotent — a no-op when no entry exists.
async function removeSiteVisitEntry(estimateId: number, companyId: number): Promise<void> {
  await db.delete(scheduleTable).where(and(
    eq(scheduleTable.companyId, companyId),
    eq(scheduleTable.estimateId, estimateId),
    eq(scheduleTable.type, "site_visit"),
  ));
}

router.get("/estimates", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const { status, clientId } = req.query as { status?: string; clientId?: string };
    let query = db
      .select({
        ...getTableColumns(estimatesTable),
        clientName: sql<string>`${clientsTable.firstName} || ' ' || ${clientsTable.lastName}`.as("client_name"),
        clientEmail: clientsTable.email,
        clientPhone: clientsTable.phone,
        clientAddress: clientsTable.address,
        jobTitle: jobsTable.title,
      })
      .from(estimatesTable)
      .leftJoin(clientsTable, and(eq(estimatesTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)))
      .leftJoin(jobsTable, and(eq(estimatesTable.jobId, jobsTable.id), eq(jobsTable.companyId, companyId)))
      .where(eq(estimatesTable.companyId, companyId))
      .$dynamic();

    // NOTE: drizzle's .where() REPLACES the previous condition, so every
    // filter must be combined with the companyId scope in a single and().
    let clientIdNum: number | undefined;
    if (clientId) {
      clientIdNum = parseInt(clientId, 10);
      if (isNaN(clientIdNum)) { res.status(400).json({ error: "Invalid clientId" }); return; }
    }
    if (status || clientIdNum !== undefined) {
      query = query.where(and(
        eq(estimatesTable.companyId, companyId),
        status ? eq(estimatesTable.status, status) : undefined,
        clientIdNum !== undefined ? eq(estimatesTable.clientId, clientIdNum) : undefined,
      ));
    }

    const estimates = await query.orderBy(estimatesTable.createdAt);
    res.json(estimates.map(formatEstimate));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch estimates" });
  }
});

router.post("/estimates", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const body = validateBody(req, res, CreateEstimateBody);
    if (!body) return;
    if (body.clientId) {
      if (!(await validateClientOwnership(body.clientId, companyId))) return void res.status(400).json({ error: "Client not found" });
    }
    if (body.jobId) {
      if (!(await validateJobOwnership(body.jobId, companyId))) return void res.status(400).json({ error: "Job not found" });
    }

    // When the caller supplies an `Idempotency-Key` header and a row with
    // that key already exists for this tenant, return it so a retried
    // POST doesn't allocate a new RCC number and create another quote.
    // The partial unique index on (company_id, idempotency_key) is the
    // DB-level safety net if two concurrent retries race the pre-check.
    const idempotencyKey = readIdempotencyKey(req);
    if (idempotencyKey) {
      const [existing] = await db.select().from(estimatesTable).where(and(
        eq(estimatesTable.companyId, companyId),
        eq(estimatesTable.idempotencyKey, idempotencyKey),
      ));
      if (existing) {
        return void res.status(200).json(formatEstimate({ ...existing, clientName: null, jobTitle: null }));
      }
    }

    const lineItems = body.lineItems || [];
    const taxRate = Number(body.taxRate || 0);
    const { subtotal, taxAmount, total } = calcTotals(lineItems, taxRate);

    // Allocate the estimate number atomically. If the unique constraint
    // catches a duplicate (a race that slipped past the counter), retry
    // once with a freshly allocated number before giving up.
    let estimate: typeof estimatesTable.$inferSelect | undefined;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      const estimateNumber = await nextEstimateNumber(companyId);
      try {
        const inserted = await db.insert(estimatesTable).values({
          ...body,
          companyId,
          estimateNumber,
          lineItems,
          taxRate: String(taxRate),
          subtotal: String(subtotal),
          taxAmount: String(taxAmount),
          total: String(total),
          idempotencyKey: idempotencyKey ?? null,
        }).returning();
        estimate = inserted[0];
        break;
      } catch (err) {
        // A concurrent retry won the idempotency-key race; return the
        // winner's row instead of erroring out.
        if (idempotencyKey && isIdempotencyKeyConflict(err)) {
          const [existing] = await db.select().from(estimatesTable).where(and(
            eq(estimatesTable.companyId, companyId),
            eq(estimatesTable.idempotencyKey, idempotencyKey),
          ));
          if (existing) {
            return void res.status(200).json(formatEstimate({ ...existing, clientName: null, jobTitle: null }));
          }
        }
        if (isEstimateNumberConflict(err)) {
          lastErr = err;
          continue;
        }
        throw err;
      }
    }
    if (!estimate) {
      console.error("Failed to allocate unique estimate_number after retry:", lastErr);
      return void res.status(409).json({ error: "Estimate number conflict, please retry" });
    }
    res.status(201).json(formatEstimate({ ...estimate, clientName: null, jobTitle: null }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create estimate" });
  }
});

router.get("/estimates/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid estimate id" }); return; }
    const [estimate] = await db
      .select({
        ...getTableColumns(estimatesTable),
        clientName: sql<string>`${clientsTable.firstName} || ' ' || ${clientsTable.lastName}`.as("client_name"),
        clientEmail: clientsTable.email,
        clientPhone: clientsTable.phone,
        clientAddress: clientsTable.address,
        jobTitle: jobsTable.title,
      })
      .from(estimatesTable)
      .leftJoin(clientsTable, and(eq(estimatesTable.clientId, clientsTable.id), eq(clientsTable.companyId, companyId)))
      .leftJoin(jobsTable, and(eq(estimatesTable.jobId, jobsTable.id), eq(jobsTable.companyId, companyId)))
      .where(and(eq(estimatesTable.id, id), eq(estimatesTable.companyId, companyId)));
    if (!estimate) return void res.status(404).json({ error: "Estimate not found" });
    res.json(formatEstimate(estimate));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch estimate" });
  }
});

router.put("/estimates/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid estimate id" }); return; }
    // Validate the full PUT body — including the optimistic-concurrency
    // token — in one pass via the generated `UpdateEstimateBody`. The
    // schema accepts `expectedUpdatedAt` as an ISO-8601 string (the wire
    // shape) and produces a real `Date` for the handler to use.
    const parsed = validateBody(req, res, UpdateEstimateBody);
    if (!parsed) return;
    const { expectedUpdatedAt: expectedDate, ...body } = parsed;
    if (body.clientId) {
      if (!(await validateClientOwnership(body.clientId, companyId))) return void res.status(400).json({ error: "Client not found" });
    }
    if (body.jobId) {
      if (!(await validateJobOwnership(body.jobId, companyId))) return void res.status(400).json({ error: "Job not found" });
    }
    const lineItems = body.lineItems;
    const taxRate = Number(body.taxRate || 0);
    const { subtotal, taxAmount, total } = calcTotals(lineItems, taxRate);

    // The frontend stores rich quote data (photos, etc.) inside the JSON
    // string of `notes`. When the user only edits scalar fields, the
    // payload they send back may have an `incoming` notes object that has
    // dropped the photo arrays — merge them back from the persisted row
    // so an unrelated edit doesn't silently nuke uploaded photos.
    let mergedNotes = body.notes ?? null;
    // Tracks the client signature transitioning from absent → present in
    // this PUT. Only a newly-added *client* signature advances the linked
    // lead (matching the public signing-link flow) — unrelated edits, a
    // cleared signature, and the contractor signature must never trigger it.
    let clientSignatureNewlyAdded = false;
    if (typeof mergedNotes === "string" && mergedNotes.length > 0) {
      const [current] = await db
        .select({ notes: estimatesTable.notes })
        .from(estimatesTable)
        .where(and(eq(estimatesTable.id, id), eq(estimatesTable.companyId, companyId)));
      if (current) {
        const incoming = parseQuoteData(mergedNotes);
        const existing = parseQuoteData(current.notes);
        const hadClientSig =
          !!existing &&
          typeof existing.clientSignature === "string" &&
          existing.clientSignature.length > 0;
        const hasClientSig =
          !!incoming &&
          typeof incoming.clientSignature === "string" &&
          incoming.clientSignature.length > 0;
        clientSignatureNewlyAdded = !hadClientSig && hasClientSig;
        if (incoming && existing) {
          if (Array.isArray(existing.photos) && !Array.isArray(incoming.photos)) {
            incoming.photos = existing.photos;
          }
          if (Array.isArray(existing.photosDriveIds) && !Array.isArray(incoming.photosDriveIds)) {
            incoming.photosDriveIds = existing.photosDriveIds;
          }
          mergedNotes = JSON.stringify(incoming);
        }
      }
    }

    const [estimate] = await db.update(estimatesTable).set({
      ...body,
      notes: mergedNotes,
      lineItems,
      taxRate: String(taxRate),
      subtotal: String(subtotal),
      taxAmount: String(taxAmount),
      total: String(total),
      updatedAt: new Date(),
    }).where(and(
      eq(estimatesTable.id, id),
      eq(estimatesTable.companyId, companyId),
      sql`date_trunc('milliseconds', ${estimatesTable.updatedAt}) = ${expectedDate}`,
    )).returning();

    if (!estimate) {
      const stale = await buildStaleRowConflict(
        estimatesTable,
        id,
        companyId,
        "This quote was modified by someone else. Reload to see the latest changes.",
      );
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Estimate not found" });
    }

    // Converting a draft out of draft status drops its drafts-only walk-through
    // entry from the calendar so no orphaned site visit remains. Idempotent for
    // estimates that never had one.
    if (estimate.status !== "draft") {
      await removeSiteVisitEntry(id, companyId);
    }

    // Keep pipeline pricing in sync with the edited quote: the Scheduled
    // Leads / RTP cards show the lead's estimatedValue and the RTP deposit
    // math reads the job's totalValue, both snapshotted at creation time.
    // Precise rcc-number matching only; isolated so a sync failure can never
    // break the quote save.
    try {
      await syncQuotePricingForEstimate({
        companyId,
        estimateNumber: estimate.estimateNumber,
        total: estimate.total,
      });
    } catch (syncErr) {
      console.error(`[Estimates] Failed to sync pipeline pricing for estimate ${id}:`, syncErr);
    }

    // A client signature was just added in-app (View Quote signature pad).
    // Advance the linked "new" lead to "scheduled" exactly like the public
    // signing-link flow. The helper is idempotent and self-isolating, so a
    // lead failure can never break the save.
    if (clientSignatureNewlyAdded) {
      let signClient:
        | { email: string | null; phone: string | null; firstName: string | null; lastName: string | null }
        | null = null;
      if (estimate.clientId) {
        const [c] = await db
          .select({
            email: clientsTable.email,
            phone: clientsTable.phone,
            firstName: clientsTable.firstName,
            lastName: clientsTable.lastName,
          })
          .from(clientsTable)
          .where(and(eq(clientsTable.id, estimate.clientId), eq(clientsTable.companyId, companyId)));
        signClient = c ?? null;
      }
      await advanceSignedLead(
        {
          id: estimate.id,
          companyId,
          estimateNumber: estimate.estimateNumber,
          clientId: estimate.clientId,
        },
        signClient,
        db,
      );
      // NOTE: no customer email is sent at signing time. The office holds
      // the thank-you until the 25% deposit payment link is entered on the
      // RTP checklist, which sends one combined email — including the
      // plat-of-survey upload link for permit-flagged quotes (see
      // routes/rtp.ts).
    }

    res.json(formatEstimate({ ...estimate, clientName: null, jobTitle: null }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update estimate" });
  }
});

router.delete("/estimates/:id", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid estimate id" }); return; }
    await db.update(invoicesTable).set({ estimateId: null }).where(and(eq(invoicesTable.estimateId, id), eq(invoicesTable.companyId, companyId)));
    // Drop the linked site-visit calendar entry first so deleting the draft
    // never leaves an orphaned walk-through on the schedule.
    await removeSiteVisitEntry(id, companyId);
    await db.delete(estimatesTable).where(and(eq(estimatesTable.id, id), eq(estimatesTable.companyId, companyId)));
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete estimate" });
  }
});

// PUT /estimates/:id/site-visit — set or clear a draft's site-visit date and
// keep the linked `site_visit` calendar entry in sync. Kept separate from the
// full PUT /estimates/:id so a draft card can book a walk-through without
// re-sending (and risking clobbering) the whole estimate payload. Site visits
// are a drafts-only concept, so non-draft estimates are rejected.
router.put("/estimates/:id/site-visit", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid estimate id" }); return; }

    const body = validateBody(req, res, SetEstimateSiteVisitDateBody);
    if (!body) return;
    const raw = typeof body.siteVisitDate === "string" ? body.siteVisitDate.trim() : "";
    const siteVisitDate = raw.length > 0 ? raw : null;

    // Time and crew only mean anything alongside a date. When the date is
    // cleared we drop them too so a re-booked visit doesn't inherit stale
    // values from a cancelled one.
    const timeRaw = typeof body.siteVisitTime === "string" ? body.siteVisitTime.trim() : "";
    const crewRaw = typeof body.siteVisitCrew === "string" ? body.siteVisitCrew.trim() : "";
    const siteVisitTime = siteVisitDate && timeRaw.length > 0 ? timeRaw : null;
    const siteVisitCrew = siteVisitDate && crewRaw.length > 0 ? crewRaw : null;

    const [estimate] = await db
      .select()
      .from(estimatesTable)
      .where(and(eq(estimatesTable.id, id), eq(estimatesTable.companyId, companyId)));
    if (!estimate) return void res.status(404).json({ error: "Estimate not found" });
    if (estimate.status !== "draft") {
      return void res.status(400).json({ error: "Site-visit dates can only be set on drafts" });
    }

    const [updated] = await db
      .update(estimatesTable)
      .set({ siteVisitDate, siteVisitTime, siteVisitCrew, updatedAt: new Date() })
      .where(and(eq(estimatesTable.id, id), eq(estimatesTable.companyId, companyId)))
      .returning();

    await syncSiteVisitEntry({
      estimateId: id,
      companyId,
      clientId: estimate.clientId,
      estimateNumber: estimate.estimateNumber,
      title: estimate.title,
      siteVisitDate,
      siteVisitTime,
      siteVisitCrew,
    });

    res.json(formatEstimate({ ...updated, clientName: null, jobTitle: null }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to set site-visit date" });
  }
});

// PUT /estimates/:id/reached-out — toggle the purely-visual "reached out"
// reminder flag stored inside the draft's JSON `notes` blob. Merge-safe:
// only the `_reachedOut` key changes, every other notes flag/field is
// preserved. Triggers no other workflow — no emails, no stage changes,
// no notifications.
router.put("/estimates/:id/reached-out", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid estimate id" }); return; }

    const body = validateBody(req, res, SetEstimateReachedOutBody);
    if (!body) return;
    const reachedOut = body.reachedOut === true;

    const [estimate] = await db
      .select({
        notes: estimatesTable.notes,
        siteVisitDate: estimatesTable.siteVisitDate,
      })
      .from(estimatesTable)
      .where(and(eq(estimatesTable.id, id), eq(estimatesTable.companyId, companyId)));
    if (!estimate) return void res.status(404).json({ error: "Estimate not found" });

    if (reachedOut && !estimate.siteVisitDate?.trim()) {
      return void res.status(409).json({
        error: "Schedule a site visit before marking this draft as reached out",
        code: "site_visit_required",
      });
    }

    // Merge into the existing notes JSON. Legacy plain-text notes (or
    // empty notes) become a fresh JSON object — parseQuoteData returns
    // null for anything that isn't a JSON object.
    const quoteData: QuoteData = parseQuoteData(estimate.notes) ?? {};
    if (reachedOut) {
      quoteData._reachedOut = true;
    } else {
      delete quoteData._reachedOut;
    }

    await db
      .update(estimatesTable)
      .set({ notes: JSON.stringify(quoteData), updatedAt: new Date() })
      .where(and(eq(estimatesTable.id, id), eq(estimatesTable.companyId, companyId)));

    res.json({ reachedOut });
  } catch (err) {
    console.error("Set reached-out flag error:", err);
    res.status(500).json({ error: "Failed to update reached-out flag" });
  }
});

router.get("/estimates/:id/photos", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid estimate id" }); return; }
    const [estimate] = await db
      .select({ notes: estimatesTable.notes })
      .from(estimatesTable)
      .where(and(eq(estimatesTable.id, id), eq(estimatesTable.companyId, companyId)));
    if (!estimate) return void res.status(404).json({ error: "Estimate not found" });
    res.json(readQuotePhotos(estimate.notes));
  } catch (err) {
    console.error("List quote photos error:", err);
    res.status(500).json({ error: "Failed to list photos" });
  }
});

router.post("/estimates/:id/photos/upload", photoUpload.array("photos", 10), async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(paramString(req.params.id, "id"), 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid estimate id" }); return; }

    const parsedBody = validateBody(req, res, UploadPhotosBody);
    if (!parsedBody) return;
    const expectedDate = parsedBody.expectedUpdatedAt;

    // Load the row at the expected version so partial Drive uploads are
    // skipped if we can already see a stale write before doing any work.
    const [estimate] = await db
      .select()
      .from(estimatesTable)
      .where(and(
        eq(estimatesTable.id, id),
        eq(estimatesTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${estimatesTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!estimate) {
      const stale = await buildStalePhotoConflict(id, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Estimate not found" });
    }

    const files = (req.files as Express.Multer.File[]) || [];
    if (files.length === 0) return void res.status(400).json({ error: "No files uploaded" });

    const quoteData: QuoteData = parseQuoteData(estimate.notes) ?? {};
    if (!quoteData._quoteData) quoteData._quoteData = true;

    const folderRccNumber = estimate.estimateNumber;
    const folderTitle = estimate.title || `Quote ${estimate.estimateNumber}`;

    const existing = Array.isArray(quoteData.photos) ? quoteData.photos.filter((p: any) => p && typeof p.driveFileId === "string") : [];
    const added: any[] = [];
    // Track which input slot produced each successful upload so callers can
    // reconcile e.g. user-supplied captions even when some files fail.
    const addedInputIndices: number[] = [];

    for (let inputIndex = 0; inputIndex < files.length; inputIndex += 1) {
      const file = files[inputIndex];
      try {
        const { driveFileId } = await uploadFileToJobFolder(companyId, folderRccNumber, folderTitle, file.buffer, file.originalname, file.mimetype);
        added.push({
          driveFileId,
          fileName: file.originalname,
          mimeType: file.mimetype,
          uploadedAt: new Date().toISOString(),
          source: "admin",
        });
        addedInputIndices.push(inputIndex);
      } catch (uploadErr) {
        console.error("Quote photo upload to Drive failed:", uploadErr);
      }
    }

    if (added.length === 0) return void res.status(500).json({ error: "Failed to upload photos" });

    quoteData.photos = [...existing, ...added];

    const newUpdatedAt = new Date();
    const updated = await db
      .update(estimatesTable)
      .set({ notes: JSON.stringify(quoteData), updatedAt: newUpdatedAt })
      .where(and(
        eq(estimatesTable.id, id),
        eq(estimatesTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${estimatesTable.updatedAt}) = ${expectedDate}`,
      ))
      .returning({ updatedAt: estimatesTable.updatedAt });

    if (updated.length === 0) {
      // Lost the race after Drive upload — try to clean up the orphan files
      // before reporting the conflict so we don't leave dangling uploads.
      for (const p of added) {
        try {
          await deleteFileFromDrive(p.driveFileId);
        } catch (cleanupErr) {
          console.warn("Failed to clean up orphaned Drive upload after conflict:", cleanupErr);
        }
      }
      const stale = await buildStalePhotoConflict(id, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Estimate not found" });
    }

    const addedWithIndex = added.map((p, i) => ({ ...p, inputIndex: addedInputIndices[i] }));
    res.status(201).json({
      added: addedWithIndex,
      photos: readQuotePhotos(JSON.stringify(quoteData)),
      updatedAt: updated[0].updatedAt.toISOString(),
    });
  } catch (err) {
    console.error("Upload quote photos error:", err);
    res.status(500).json({ error: "Failed to upload photos" });
  }
});

router.patch("/estimates/:id/photos/:driveFileId", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid estimate id" }); return; }
    const driveFileId = req.params.driveFileId;
    if (!driveFileId) return void res.status(400).json({ error: "driveFileId required" });

    const parsed = validateBody(req, res, PatchPhotoCaptionBody);
    if (!parsed) return;
    const trimmed = typeof parsed.caption === "string" ? parsed.caption.trim() : "";
    const nextCaption = trimmed.length > 0 ? trimmed : undefined;
    const expectedDate = parsed.expectedUpdatedAt;

    const [estimate] = await db
      .select()
      .from(estimatesTable)
      .where(and(
        eq(estimatesTable.id, id),
        eq(estimatesTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${estimatesTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!estimate) {
      const stale = await buildStalePhotoConflict(id, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Estimate not found" });
    }

    const quoteData: QuoteData = parseQuoteData(estimate.notes) ?? {};
    const photos = Array.isArray(quoteData.photos) ? (quoteData.photos as Array<Record<string, unknown>>) : null;
    if (!photos || !photos.some((p) => p?.driveFileId === driveFileId)) {
      return void res.status(404).json({ error: "Photo not found on this quote" });
    }

    quoteData.photos = photos.map((p) => {
      if (!p || p.driveFileId !== driveFileId) return p;
      const next: Record<string, unknown> = { ...p };
      if (nextCaption === undefined) delete next.caption;
      else next.caption = nextCaption;
      return next;
    });
    if (!quoteData._quoteData) quoteData._quoteData = true;

    const updated = await db
      .update(estimatesTable)
      .set({ notes: JSON.stringify(quoteData), updatedAt: new Date() })
      .where(and(
        eq(estimatesTable.id, id),
        eq(estimatesTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${estimatesTable.updatedAt}) = ${expectedDate}`,
      ))
      .returning({ updatedAt: estimatesTable.updatedAt });

    if (updated.length === 0) {
      const stale = await buildStalePhotoConflict(id, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Estimate not found" });
    }

    res.json({
      photos: readQuotePhotos(JSON.stringify(quoteData)),
      updatedAt: updated[0].updatedAt.toISOString(),
    });
  } catch (err) {
    console.error("Update quote photo caption error:", err);
    res.status(500).json({ error: "Failed to update photo" });
  }
});

router.put("/estimates/:id/photos/order", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid estimate id" }); return; }
    const parsed = validateBody(req, res, ReorderPhotosBody);
    if (!parsed) return;
    const orderedIds = parsed.orderedIds;
    const expectedDate = parsed.expectedUpdatedAt;

    const [estimate] = await db
      .select()
      .from(estimatesTable)
      .where(and(
        eq(estimatesTable.id, id),
        eq(estimatesTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${estimatesTable.updatedAt}) = ${expectedDate}`,
      ));
    if (!estimate) {
      const stale = await buildStalePhotoConflict(id, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Estimate not found" });
    }

    const quoteData: QuoteData = parseQuoteData(estimate.notes) ?? {};
    type StoredPhoto = Record<string, unknown> & { driveFileId: string };
    const existing: StoredPhoto[] = Array.isArray(quoteData.photos)
      ? (quoteData.photos as Array<Record<string, unknown>>).filter(
          (p): p is StoredPhoto => !!p && typeof p.driveFileId === "string",
        )
      : [];
    const byId = new Map<string, StoredPhoto>(existing.map((p) => [p.driveFileId, p]));

    const seen = new Set<string>();
    const reordered: StoredPhoto[] = [];
    for (const fid of orderedIds) {
      if (seen.has(fid)) continue;
      const photo = byId.get(fid);
      if (!photo) continue;
      reordered.push(photo);
      seen.add(fid);
    }
    if (reordered.length === 0) {
      return void res.status(400).json({ error: "No matching photos to reorder" });
    }
    for (const p of existing) {
      if (!seen.has(p.driveFileId)) reordered.push(p);
    }

    quoteData.photos = reordered;
    if (!quoteData._quoteData) quoteData._quoteData = true;

    const updated = await db
      .update(estimatesTable)
      .set({ notes: JSON.stringify(quoteData), updatedAt: new Date() })
      .where(and(
        eq(estimatesTable.id, id),
        eq(estimatesTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${estimatesTable.updatedAt}) = ${expectedDate}`,
      ))
      .returning({ updatedAt: estimatesTable.updatedAt });

    if (updated.length === 0) {
      const stale = await buildStalePhotoConflict(id, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Estimate not found" });
    }

    res.json({
      photos: readQuotePhotos(JSON.stringify(quoteData)),
      updatedAt: updated[0].updatedAt.toISOString(),
    });
  } catch (err) {
    console.error("Reorder quote photos error:", err);
    res.status(500).json({ error: "Failed to reorder photos" });
  }
});

router.delete("/estimates/:id/photos/:driveFileId", async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return void res.status(401).json({ error: "No company context" });

    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) { res.status(400).json({ error: "Invalid estimate id" }); return; }
    const driveFileId = req.params.driveFileId;
    if (!driveFileId) return void res.status(400).json({ error: "driveFileId required" });

    // Accept expectedUpdatedAt from query string (DELETE bodies are awkward)
    // or body for clients that send it that way.
    const expectedRaw =
      (req.query?.expectedUpdatedAt as unknown) ??
      (req.body as Record<string, unknown> | undefined)?.expectedUpdatedAt;
    const expected = parseExpectedUpdatedAt(expectedRaw);
    if (!expected.ok) return void res.status(expected.status).json({ error: expected.error });

    const [estimate] = await db
      .select()
      .from(estimatesTable)
      .where(and(
        eq(estimatesTable.id, id),
        eq(estimatesTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${estimatesTable.updatedAt}) = ${expected.date}`,
      ));
    if (!estimate) {
      const stale = await buildStalePhotoConflict(id, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Estimate not found" });
    }

    let quoteData: any = {};
    try {
      const parsed = typeof estimate.notes === "string" ? JSON.parse(estimate.notes) : null;
      if (parsed && typeof parsed === "object") quoteData = parsed;
    } catch {}

    const before = readQuotePhotos(estimate.notes);
    if (!before.some((p) => p.driveFileId === driveFileId)) {
      return void res.status(404).json({ error: "Photo not found on this quote" });
    }

    quoteData.photos = Array.isArray(quoteData.photos)
      ? quoteData.photos.filter((p: any) => p?.driveFileId !== driveFileId)
      : [];
    quoteData.photosDriveIds = Array.isArray(quoteData.photosDriveIds)
      ? quoteData.photosDriveIds.filter((s: any) => typeof s === "string" && s !== driveFileId)
      : [];
    if (!quoteData._quoteData) quoteData._quoteData = true;

    const updated = await db
      .update(estimatesTable)
      .set({ notes: JSON.stringify(quoteData), updatedAt: new Date() })
      .where(and(
        eq(estimatesTable.id, id),
        eq(estimatesTable.companyId, companyId),
        sql`date_trunc('milliseconds', ${estimatesTable.updatedAt}) = ${expected.date}`,
      ))
      .returning({ updatedAt: estimatesTable.updatedAt });

    if (updated.length === 0) {
      const stale = await buildStalePhotoConflict(id, companyId);
      if (stale) return void res.status(409).json(stale);
      return void res.status(404).json({ error: "Estimate not found" });
    }

    try {
      await deleteFileFromDrive(driveFileId);
    } catch (driveErr) {
      console.warn("Failed to delete photo from Drive (continuing):", driveErr);
    }

    res.json({
      photos: readQuotePhotos(JSON.stringify(quoteData)),
      updatedAt: updated[0].updatedAt.toISOString(),
    });
  } catch (err) {
    console.error("Delete quote photo error:", err);
    res.status(500).json({ error: "Failed to delete photo" });
  }
});

type FormatEstimateInput = Estimate & {
  clientName: string | null;
  jobTitle: string | null;
};

function formatEstimate(e: FormatEstimateInput) {
  return {
    ...e,
    subtotal: Number(e.subtotal),
    taxRate: Number(e.taxRate),
    taxAmount: Number(e.taxAmount),
    total: Number(e.total),
    lineItems: Array.isArray(e.lineItems) ? e.lineItems : [],
    createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : e.createdAt,
    updatedAt: e.updatedAt instanceof Date ? e.updatedAt.toISOString() : e.updatedAt,
  };
}

export async function backfillCustomerRequestDrafts() {
  try {
    const drafts = await db
      .select({
        id: estimatesTable.id,
        notes: estimatesTable.notes,
        clientId: estimatesTable.clientId,
        clientFirstName: clientsTable.firstName,
        clientLastName: clientsTable.lastName,
        clientEmail: clientsTable.email,
        clientPhone: clientsTable.phone,
        clientAddress: clientsTable.address,
      })
      .from(estimatesTable)
      .leftJoin(clientsTable, eq(estimatesTable.clientId, clientsTable.id))
      .where(and(
        like(estimatesTable.notes, '%"_customerRequest":true%'),
        eq(estimatesTable.status, "draft")
      ));

    let updated = 0;
    for (const draft of drafts) {
      if (!draft.notes) continue;
      let parsed: any;
      try {
        parsed = JSON.parse(draft.notes);
      } catch {
        continue;
      }
      if (!parsed._customerRequest) continue;

      const clientName = `${draft.clientFirstName || ""} ${draft.clientLastName || ""}`.trim();
      let changed = false;

      if (!parsed.clientName && clientName) {
        parsed.clientName = clientName;
        changed = true;
      }
      if (!parsed.clientEmail && draft.clientEmail) {
        parsed.clientEmail = draft.clientEmail;
        changed = true;
      }
      if (!parsed.clientPhone && draft.clientPhone) {
        parsed.clientPhone = draft.clientPhone;
        changed = true;
      }
      if (!parsed.clientAddress && draft.clientAddress) {
        parsed.clientAddress = draft.clientAddress;
        changed = true;
      }
      if (!parsed.scopeOfWork && parsed.description) {
        parsed.scopeOfWork = parsed.description;
        changed = true;
      }

      if (changed) {
        await db
          .update(estimatesTable)
          .set({ notes: JSON.stringify(parsed) })
          .where(eq(estimatesTable.id, draft.id));
        updated++;
      }
    }

    if (updated > 0) {
      console.log(`[Backfill] Updated ${updated} customer request draft(s) with client info`);
    }
  } catch (err) {
    console.error("[Backfill] Error backfilling customer request drafts:", err);
  }
}

export default router;
