import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import PDFDocument from "pdfkit";
import { getCompanyLogo } from "../lib/companyLogo";
import { getCompanyIdentity, type CompanyIdentity } from "../lib/companyIdentity";
import {
  db,
  auditLogTable,
  auditLogEmailSubscriptionsTable,
  auditLogEmailDeliveriesTable,
  leadsTable,
  jobsTable,
  clientsTable,
  estimatesTable,
  invoicesTable,
  materialsTable,
  scheduleTable,
  workersTable,
  notificationsTable,
} from "@workspace/db";
import { and, desc, eq, gte, lte, lt, inArray, ilike, or, sql } from "drizzle-orm";
import { maybeSendReviewRequestEmail } from "./invoices";

const router: IRouter = Router();

function isAdmin(req: Request): boolean {
  const id = req.user?.id ?? "";
  return !!req.user && !id.startsWith("worker:");
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!isAdmin(req)) {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

// Distinct actors that have appeared in this company's audit log. Used
// to populate the "Person" filter dropdown on the admin page so admins
// pick from real options instead of typing a free-form actor id.
router.get("/audit-log/actors", requireAdmin, async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (typeof companyId !== "number") {
      res.status(401).json({ error: "No company context" });
      return;
    }
    const rows = await db.execute(sql`
      SELECT DISTINCT ON (actor_id)
        actor_id, actor_label, actor_role, actor_type
      FROM audit_log
      WHERE company_id = ${companyId} AND actor_id IS NOT NULL
      ORDER BY actor_id, created_at DESC
      LIMIT 500
    `);
    // node-postgres returns either { rows } or an array depending on
    // the driver wrapper; normalize.
    const list = (Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? []) as Array<{
      actor_id: string; actor_label: string | null; actor_role: string | null; actor_type: string;
    }>;
    res.json({
      actors: list.map((r) => ({
        actorId: r.actor_id,
        actorLabel: r.actor_label,
        actorRole: r.actor_role,
        actorType: r.actor_type,
      })),
    });
  } catch (err) {
    console.error("List audit-log actors error:", err);
    res.status(500).json({ error: "Failed to load actors" });
  }
});

// ---------------------------------------------------------------------------
// CSV export
// ---------------------------------------------------------------------------
//
// Streams the matching rows as text/csv using cursor-style pagination so
// even very large result sets don't load fully into memory. Reuses the
// same filter parsing as `GET /audit-log` (date range, actor, entity,
// action, search) so admins get exactly what they currently see.

type AuditFilter = {
  q?: string;
  fromDate?: Date;
  toDate?: Date;
  actorId?: string;
  entities: string[];
  actionMethods?: string[];
};

function parseAuditFilters(req: Request): AuditFilter {
  const q = (req.query["q"] as string | undefined)?.trim();
  const fromStr = req.query["from"] as string | undefined;
  const toStr = req.query["to"] as string | undefined;
  const actorId = (req.query["actorId"] as string | undefined)?.trim();
  const action = (req.query["action"] as string | undefined)?.trim();

  const entityRaw = req.query["entity"];
  const entityCollected: string[] = [];
  if (Array.isArray(entityRaw)) {
    for (const v of entityRaw) {
      if (v != null) entityCollected.push(...String(v).split(",").map((s) => s.trim()).filter(Boolean));
    }
  } else if (entityRaw != null) {
    entityCollected.push(...String(entityRaw).split(",").map((s) => s.trim()).filter(Boolean));
  }

  const out: AuditFilter = { entities: entityCollected };
  if (q) out.q = q;
  if (fromStr) {
    const d = new Date(fromStr);
    if (!isNaN(d.getTime())) out.fromDate = d;
  }
  if (toStr) {
    const d = new Date(toStr);
    if (!isNaN(d.getTime())) out.toDate = d;
  }
  if (actorId) out.actorId = actorId;
  if (action) {
    const methodFor: Record<string, string[]> = {
      create: ["POST"],
      update: ["PUT", "PATCH"],
      delete: ["DELETE"],
    };
    const methods = methodFor[action.toLowerCase()];
    if (methods) out.actionMethods = methods;
  }
  return out;
}

function buildAuditWhere(companyId: number, f: AuditFilter, beforeId?: number) {
  const where = [eq(auditLogTable.companyId, companyId)];
  if (f.fromDate) where.push(gte(auditLogTable.createdAt, f.fromDate));
  if (f.toDate) where.push(lte(auditLogTable.createdAt, f.toDate));
  if (f.actorId) where.push(eq(auditLogTable.actorId, f.actorId));
  if (f.entities.length > 0) where.push(inArray(auditLogTable.entity, f.entities));
  if (f.actionMethods) where.push(inArray(auditLogTable.method, f.actionMethods));
  if (f.q) {
    const like = `%${f.q}%`;
    where.push(or(
      ilike(auditLogTable.summary, like),
      ilike(auditLogTable.actorLabel, like),
      ilike(auditLogTable.path, like),
    )!);
  }
  if (typeof beforeId === "number") where.push(lt(auditLogTable.id, beforeId));
  return and(...where);
}

// CSV-formula-injection guard: cells starting with =, +, -, @, tab, or
// CR are interpreted as formulas by Excel/Sheets/Numbers. Prefix those
// with a single quote so the spreadsheet renders the literal text.
// See https://owasp.org/www-community/attacks/CSV_Injection .
const FORMULA_LEAD = /^[=+\-@\t\r]/;

function csvEscape(value: unknown): string {
  if (value == null) return "";
  let s: string;
  if (value instanceof Date) s = value.toISOString();
  else if (typeof value === "string") s = value;
  else s = String(value);
  if (FORMULA_LEAD.test(s)) s = "'" + s;
  // Always quote — keeps things simple and safe with embedded commas,
  // quotes, and newlines.
  return `"${s.replace(/"/g, '""')}"`;
}

function actionLabel(method: string): string {
  if (method === "POST") return "Create";
  if (method === "PUT" || method === "PATCH") return "Update";
  if (method === "DELETE") return "Delete";
  return method;
}

router.get("/audit-log.csv", requireAdmin, async (req, res) => {
  const companyId = req.user?.companyId;
  if (typeof companyId !== "number") {
    res.status(401).json({ error: "No company context" });
    return;
  }

  try {
    const filters = parseAuditFilters(req);

    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="audit-log-${stamp}.csv"`);
    res.setHeader("Cache-Control", "no-store");

    // BOM helps Excel open UTF-8 CSVs correctly.
    res.write("\uFEFF");
    res.write([
      "When", "Who", "Role", "Action", "Method",
      "Target", "Path", "Status", "IP", "Summary",
    ].map(csvEscape).join(",") + "\r\n");

    const BATCH = 500;
    let cursorId: number | undefined;

    while (true) {
      const rows = await db
        .select()
        .from(auditLogTable)
        .where(buildAuditWhere(companyId, filters, cursorId))
        .orderBy(desc(auditLogTable.createdAt), desc(auditLogTable.id))
        .limit(BATCH);

      if (rows.length === 0) break;

      for (const r of rows) {
        const target = r.entityId
          ? `${r.entity ?? ""}#${r.entityId}`
          : (r.entity ?? "");
        const line = [
          r.createdAt.toISOString(),
          r.actorLabel ?? "",
          r.actorRole ?? r.actorType ?? "",
          actionLabel(r.method),
          r.method,
          target,
          r.path,
          r.statusCode,
          r.ipAddress ?? "",
          r.summary,
        ].map(csvEscape).join(",") + "\r\n";

        // Respect backpressure when the socket buffer fills up.
        if (!res.write(line)) {
          await new Promise<void>((resolve) => res.once("drain", () => resolve()));
        }
      }

      if (rows.length < BATCH) break;
      cursorId = rows[rows.length - 1]!.id;
    }

    res.end();
  } catch (err) {
    console.error("Export audit log CSV error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to export audit log" });
    } else {
      // Headers already sent; best we can do is end the stream so the
      // client doesn't hang. The partial CSV will be obvious to the user.
      res.end();
    }
  }
});

// ---------------------------------------------------------------------------
// PDF export
// ---------------------------------------------------------------------------
//
// Renders the same filtered rows as the CSV export into a paginated,
// printable PDF (landscape Letter). Unlike the CSV streamer, PDFs can't
// be cleanly streamed row-by-row across pages without a second pass for
// page numbers, so we cap the result set at a sane upper bound and
// return a clear 413 if the filter is too broad.
//
// Columns shown: When · Who · Role · Action · Target · Path · Status · Summary.

const PDF_ROW_CAP = 3000;

function pdfActorRoleLabel(row: { actorRole: string | null; actorType: string }): string {
  if (row.actorRole) return row.actorRole;
  return row.actorType;
}

function formatPdfWhen(d: Date): string {
  // Compact, sortable, locale-stable; same shape as the CSV.
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`
  );
}

// Loads up to PDF_ROW_CAP+1 audit log rows for the given filters using the
// same cursor pattern as the CSV exporter. Returns `overflow: true` when the
// caller should reject (or narrow) the request rather than render a PDF.
async function loadAuditRowsForPdf(
  companyId: number,
  filters: AuditFilter,
): Promise<{ rows: Array<typeof auditLogTable.$inferSelect>; overflow: boolean }> {
  const rows: Array<typeof auditLogTable.$inferSelect> = [];
  const BATCH = 500;
  let cursorId: number | undefined;
  let overflow = false;
  while (rows.length <= PDF_ROW_CAP) {
    const batch = await db
      .select()
      .from(auditLogTable)
      .where(buildAuditWhere(companyId, filters, cursorId))
      .orderBy(desc(auditLogTable.createdAt), desc(auditLogTable.id))
      .limit(BATCH);
    if (batch.length === 0) break;
    for (const r of batch) {
      if (rows.length >= PDF_ROW_CAP) { overflow = true; break; }
      rows.push(r);
    }
    if (overflow) break;
    if (batch.length < BATCH) break;
    cursorId = batch[batch.length - 1]!.id;
  }
  return { rows, overflow };
}

// Renders the given audit-log rows into a paginated landscape Letter PDF and
// pipes it into `out`. The `out` parameter is anything PDFKit can pipe into:
// the express Response (for the HTTP export) or a writable buffer collector
// (for the scheduled email job).
function renderAuditPdf(
  out: NodeJS.WritableStream,
  rows: Array<typeof auditLogTable.$inferSelect>,
  filters: AuditFilter,
  logoBuf: Buffer | null,
  identity: CompanyIdentity,
): void {
  const doc = new PDFDocument({
    size: "LETTER",
    layout: "landscape",
    margin: 36,
    bufferPages: true,
    info: { Title: "Audit Log", Author: identity.name },
  });
  doc.pipe(out);

  const pageLeft = 36;
  const pageRight = doc.page.width - 36;
  const pageTop = 36;
  const pageBottom = doc.page.height - 48;
  const contentW = pageRight - pageLeft;

  // Brand palette mirrors invoicePdf.ts / quotePdf.ts.
  const MAROON = "#5C1A0B";
  const MUTED = "#6b7280";
  const TEXT = "#374151";
  const DARK = "#111827";
  const BORDER = "#e5e7eb";

  // Column widths tuned for landscape Letter (720pt of usable width).
  // When · Who · Role · Action · Target · Path · Status · Summary.
  const cols: Array<{ key: string; label: string; width: number; align?: "left" | "right" }> = [
    { key: "when",    label: "When",    width: 95 },
    { key: "who",     label: "Who",     width: 80 },
    { key: "role",    label: "Role",    width: 55 },
    { key: "action",  label: "Action",  width: 50 },
    { key: "target",  label: "Target",  width: 90 },
    { key: "path",    label: "Path",    width: 130 },
    { key: "status",  label: "Status",  width: 40, align: "right" },
    { key: "summary", label: "Summary", width: contentW - (95 + 80 + 55 + 50 + 90 + 130 + 40) },
  ];

  const filterSummaryLines: string[] = [];
  if (filters.fromDate) filterSummaryLines.push(`From: ${filters.fromDate.toISOString()}`);
  if (filters.toDate) filterSummaryLines.push(`To: ${filters.toDate.toISOString()}`);
  if (filters.actorId) filterSummaryLines.push(`Person: ${filters.actorId}`);
  if (filters.entities.length > 0) filterSummaryLines.push(`Sections: ${filters.entities.join(", ")}`);
  if (filters.actionMethods) filterSummaryLines.push(`Action: ${filters.actionMethods.join("/")}`);
  if (filters.q) filterSummaryLines.push(`Search: ${filters.q}`);

  // Full brand header — logo + name + contact block on the left,
  // "AUDIT LOG" label on the right. Drawn on page 1 only.
  const drawBrandBlock = () => {
    const brandTop = pageTop;
    const logoSize = 56;
    const textX = logoBuf ? pageLeft + logoSize + 12 : pageLeft;
    if (logoBuf) {
      try {
        doc.image(logoBuf, pageLeft, brandTop, { fit: [logoSize, logoSize] });
      } catch {
        // ignore: header still renders without the image
      }
    }
    doc.font("Helvetica-Bold").fontSize(18).fillColor(MAROON)
      .text(identity.name, textX, brandTop, { width: contentW * 0.6 });
    let yLeft = doc.y + 3;
    doc.font("Helvetica").fontSize(8).fillColor(MUTED);
    // Same contact block as the invoice/quote headers, condensed onto
    // fewer lines: phones · email/website · address.
    const contactRows = [
      identity.phone ?? "",
      [identity.email, identity.website].filter(Boolean).join(" · "),
      identity.address ?? "",
    ].filter((l) => !!l);
    for (const line of contactRows) {
      doc.text(line, textX, yLeft, { width: contentW * 0.6 });
      yLeft = doc.y + 1;
    }
    doc.font("Helvetica-Bold").fontSize(24).fillColor(MAROON)
      .text("AUDIT LOG", pageLeft, brandTop, { width: contentW, align: "right", characterSpacing: 1 });
    doc.font("Helvetica").fontSize(9).fillColor(MUTED)
      .text(`Generated ${new Date().toISOString()}`, pageLeft, brandTop + 30,
        { width: contentW, align: "right" });
    doc.text(`${rows.length} ${rows.length === 1 ? "row" : "rows"}`,
      pageLeft, brandTop + 44, { width: contentW, align: "right" });
    const brandEndY = Math.max(yLeft, brandTop + logoSize, brandTop + 60) + 6;
    doc.moveTo(pageLeft, brandEndY).lineTo(pageRight, brandEndY)
      .strokeColor(MAROON).lineWidth(1.5).stroke();
    doc.y = brandEndY + 8;
    if (filterSummaryLines.length > 0) {
      doc.font("Helvetica").fontSize(9).fillColor(TEXT)
        .text(`Filters — ${filterSummaryLines.join(" · ")}`, pageLeft, doc.y, { width: contentW });
      doc.y = doc.y + 4;
    }
  };

  // Compact strip for continuation pages: small logo + name + rule.
  const drawBrandStrip = () => {
    const stripLogo = 18;
    const textX = logoBuf ? pageLeft + stripLogo + 8 : pageLeft;
    if (logoBuf) {
      try {
        doc.image(logoBuf, pageLeft, pageTop - 2, { fit: [stripLogo, stripLogo] });
      } catch {
        // ignore: strip still renders without the image
      }
    }
    doc.font("Helvetica-Bold").fontSize(11).fillColor(MAROON)
      .text(identity.name, textX, pageTop + 2, { width: contentW * 0.7 });
    doc.font("Helvetica").fontSize(9).fillColor(MUTED)
      .text("Audit Log (cont.)", pageLeft, pageTop + 2, { width: contentW, align: "right" });
    const stripY = pageTop + 18;
    doc.moveTo(pageLeft, stripY).lineTo(pageRight, stripY)
      .strokeColor(MAROON).lineWidth(1).stroke();
    doc.y = stripY + 6;
  };

  const drawColumnHeader = () => {
    const headerY = doc.y;
    doc.font("Helvetica-Bold").fontSize(8).fillColor(MAROON);
    let x = pageLeft;
    for (const c of cols) {
      doc.text(c.label.toUpperCase(), x + 3, headerY + 3, {
        width: c.width - 6,
        align: c.align ?? "left",
        characterSpacing: 1,
      });
      x += c.width;
    }
    const headerBottom = headerY + 16;
    doc.moveTo(pageLeft, headerBottom).lineTo(pageRight, headerBottom)
      .strokeColor(BORDER).lineWidth(0.75).stroke();
    doc.y = headerBottom + 2;
  };

  let isFirstPage = true;
  const drawHeader = () => {
    if (isFirstPage) {
      drawBrandBlock();
      isFirstPage = false;
    } else {
      drawBrandStrip();
    }
    drawColumnHeader();
  };

  drawHeader();

  const drawRow = (r: typeof auditLogTable.$inferSelect) => {
    const target = r.entityId ? `${r.entity ?? ""}#${r.entityId}` : (r.entity ?? "");
    const action = actionLabel(r.method);
    const cells: Record<string, string> = {
      when: formatPdfWhen(r.createdAt),
      who: r.actorLabel ?? "—",
      role: pdfActorRoleLabel(r),
      action,
      target,
      path: r.path,
      status: String(r.statusCode),
      summary: r.summary,
    };

    // Pre-measure cell heights so the row stays vertically aligned
    // and we can decide whether the row fits on the current page.
    doc.font("Helvetica").fontSize(8).fillColor(DARK);
    let maxH = 0;
    for (const c of cols) {
      const h = doc.heightOfString(cells[c.key] ?? "", {
        width: c.width - 6,
        align: c.align ?? "left",
      });
      if (h > maxH) maxH = h;
    }
    const rowH = Math.max(maxH + 6, 16);

    if (doc.y + rowH > pageBottom) {
      doc.addPage();
      drawHeader();
    }

    const rowTop = doc.y;
    let x = pageLeft;
    for (const c of cols) {
      doc.text(cells[c.key] ?? "", x + 3, rowTop + 3, {
        width: c.width - 6,
        align: c.align ?? "left",
      });
      x += c.width;
    }
    doc.y = rowTop + rowH;
    doc.moveTo(pageLeft, doc.y).lineTo(pageRight, doc.y)
      .strokeColor(BORDER).lineWidth(0.5).stroke();
  };

  if (rows.length === 0) {
    doc.font("Helvetica-Oblique").fontSize(10).fillColor(MUTED)
      .text("No activity matches these filters.", pageLeft, doc.y + 12, { width: contentW });
  } else {
    for (const r of rows) drawRow(r);
  }

  // Footer with page numbers.
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    doc.font("Helvetica").fontSize(8).fillColor(MUTED).text(
      `Page ${i + 1} of ${range.count}`,
      pageLeft,
      doc.page.height - 30,
      { width: contentW, align: "right" },
    );
  }

  doc.end();
}

// Renders the audit-log PDF into an in-memory Buffer. Used by the scheduled
// email job to attach the file to the outgoing email.
export async function renderAuditPdfToBuffer(
  rows: Array<typeof auditLogTable.$inferSelect>,
  filters: AuditFilter,
  logoBuf: Buffer | null,
  identity: CompanyIdentity,
): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sink: NodeJS.WritableStream = new (require("stream").PassThrough)();
    sink.on("data", (c: Buffer) => chunks.push(c));
    sink.on("end", () => resolve(Buffer.concat(chunks)));
    sink.on("error", reject);
    try {
      renderAuditPdf(sink, rows, filters, logoBuf, identity);
    } catch (err) {
      reject(err);
    }
  });
}

// Resolve the company's uploaded logo (or the bundled default) into a
// Buffer suitable for embedding in the PDF header.
async function resolveLogoBufferForCompany(companyId: number | null | undefined): Promise<Buffer | null> {
  const logo = await getCompanyLogo(companyId ?? null);
  return logo.buffer.length > 0 ? logo.buffer : null;
}

// Convenience: load + render. Returns null on overflow so callers (the
// scheduled email job) can log a clear message instead of attaching nothing.
export async function buildAuditLogPdfForCompany(
  companyId: number,
  filters: AuditFilter,
): Promise<{ buffer: Buffer; rowCount: number } | { overflow: true }> {
  const { rows, overflow } = await loadAuditRowsForPdf(companyId, filters);
  if (overflow) return { overflow: true };
  const logoBuf = await resolveLogoBufferForCompany(companyId);
  const identity = await getCompanyIdentity(companyId);
  const buffer = await renderAuditPdfToBuffer(rows, filters, logoBuf, identity);
  return { buffer, rowCount: rows.length };
}

router.get("/audit-log.pdf", requireAdmin, async (req, res) => {
  const companyId = req.user?.companyId;
  if (typeof companyId !== "number") {
    res.status(401).json({ error: "No company context" });
    return;
  }

  try {
    const filters = parseAuditFilters(req);
    const { rows, overflow } = await loadAuditRowsForPdf(companyId, filters);

    if (overflow) {
      res.status(413).json({
        error: `Too many rows to export to PDF (limit ${PDF_ROW_CAP}). Narrow the filters (date range, person, section, or action) and try again.`,
      });
      return;
    }

    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="audit-log-${stamp}.pdf"`);
    res.setHeader("Cache-Control", "no-store");
    const logoBuf = await resolveLogoBufferForCompany(companyId);
    const identity = await getCompanyIdentity(companyId);
    renderAuditPdf(res, rows, filters, logoBuf, identity);
  } catch (err) {
    console.error("Export audit log PDF error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to export audit log" });
    } else {
      res.end();
    }
  }
});

router.get("/audit-log", requireAdmin, async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (typeof companyId !== "number") {
      res.status(401).json({ error: "No company context" });
      return;
    }

    const q = (req.query["q"] as string | undefined)?.trim();
    const fromStr = req.query["from"] as string | undefined;
    const toStr = req.query["to"] as string | undefined;
    const actorId = (req.query["actorId"] as string | undefined)?.trim();
    const action = (req.query["action"] as string | undefined)?.trim();
    const cursorStr = req.query["cursor"] as string | undefined;
    const limitRaw = Number(req.query["limit"] ?? 50);
    const limit = Math.max(1, Math.min(200, Number.isFinite(limitRaw) ? limitRaw : 50));

    // Accept entity as either repeated `?entity=leads&entity=jobs` or
    // a single comma-separated `?entity=leads,jobs` (which is what the
    // generated orval client emits when serializing string[] params).
    const entityRaw = req.query["entity"];
    const entityCollected: string[] = [];
    if (Array.isArray(entityRaw)) {
      for (const v of entityRaw) {
        if (v != null) entityCollected.push(...String(v).split(",").map((s) => s.trim()).filter(Boolean));
      }
    } else if (entityRaw != null) {
      entityCollected.push(...String(entityRaw).split(",").map((s) => s.trim()).filter(Boolean));
    }
    const entities = entityCollected;

    const where = [eq(auditLogTable.companyId, companyId)];
    if (fromStr) {
      const d = new Date(fromStr);
      if (!isNaN(d.getTime())) where.push(gte(auditLogTable.createdAt, d));
    }
    if (toStr) {
      const d = new Date(toStr);
      if (!isNaN(d.getTime())) where.push(lte(auditLogTable.createdAt, d));
    }
    if (actorId) where.push(eq(auditLogTable.actorId, actorId));
    if (entities.length > 0) where.push(inArray(auditLogTable.entity, entities));
    if (action) {
      const m = action.toLowerCase();
      const methodFor: Record<string, string[]> = {
        create: ["POST"],
        update: ["PUT", "PATCH"],
        delete: ["DELETE"],
      };
      const methods = methodFor[m];
      if (methods) where.push(inArray(auditLogTable.method, methods));
    }
    if (q) {
      const like = `%${q}%`;
      where.push(or(
        ilike(auditLogTable.summary, like),
        ilike(auditLogTable.actorLabel, like),
        ilike(auditLogTable.path, like),
      )!);
    }
    if (cursorStr) {
      const cid = Number(cursorStr);
      if (Number.isFinite(cid)) where.push(lt(auditLogTable.id, cid));
    }

    const rows = await db
      .select()
      .from(auditLogTable)
      .where(and(...where))
      .orderBy(desc(auditLogTable.createdAt), desc(auditLogTable.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? String(slice[slice.length - 1]!.id) : null;

    res.json({
      rows: slice.map((r) => ({
        id: r.id,
        actorType: r.actorType,
        actorId: r.actorId,
        actorLabel: r.actorLabel,
        actorRole: r.actorRole,
        method: r.method,
        path: r.path,
        entity: r.entity,
        entityId: r.entityId,
        summary: r.summary,
        changes: r.changes,
        statusCode: r.statusCode,
        ipAddress: r.ipAddress,
        userAgent: r.userAgent,
        createdAt: r.createdAt.toISOString(),
      })),
      nextCursor,
    });
  } catch (err) {
    console.error("List audit log error:", err);
    res.status(500).json({ error: "Failed to load audit log" });
  }
});

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------
//
// Two undo modes are supported, both admin-only and scoped to the
// caller's company:
//
//   1. Undo a CREATE  → DELETE the row by id.
//   2. Undo an UPDATE → restore the previous column values from the
//      pre-handler snapshot recorded in `changes.before`.
//
// Undoing a DELETE (re-inserting a removed row) is intentionally NOT
// supported. Re-creating rows with their original primary keys, foreign
// key children, and downstream references (drive folders, PDFs, file
// blobs, schedule entries) is unsafe to do automatically — admins
// should restore from backup instead. The frontend hides the Undo
// button for DELETE rows and the API returns 422 if asked.
//
// After a successful undo we manually insert a new audit row recording
// the undo action — the regular middleware doesn't see this code path
// because the mutation is done internally, not via a separate HTTP
// request.

// Columns we never want to copy back from a snapshot.
//
// `id` is the immutable primary key. `companyId` is fixed per row.
// `createdAt` reflects the original insert and shouldn't be moved.
// `updatedAt` will be re-set by the undo write itself.
// `reviewEmailSentAt` is a one-time email dedup stamp, not user data — restoring
// an old snapshot must never clear it (that could re-send the review email).
const UNRESTORABLE_KEYS = new Set(["id", "companyId", "createdAt", "updatedAt", "reviewEmailSentAt"]);

type Snapshot = Record<string, unknown>;

function cleanSnapshot(snapshot: Snapshot): Snapshot {
  const out: Snapshot = {};
  for (const [k, v] of Object.entries(snapshot)) {
    if (UNRESTORABLE_KEYS.has(k)) continue;
    out[k] = v;
  }
  // Always bump updatedAt to "now" so timestamps reflect the undo
  // having just happened.
  out["updatedAt"] = new Date();
  return out;
}

// Per-entity undo. Each function does its own typed drizzle call —
// no `any` / table reflection.
async function undoUpdate(entity: string, id: number, companyId: number, before: Snapshot): Promise<boolean> {
  const data = cleanSnapshot(before);
  switch (entity) {
    case "leads":
      await db.update(leadsTable).set(data as Partial<typeof leadsTable.$inferInsert>)
        .where(and(eq(leadsTable.id, id), eq(leadsTable.companyId, companyId)));
      return true;
    case "jobs":
      await db.update(jobsTable).set(data as Partial<typeof jobsTable.$inferInsert>)
        .where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
      return true;
    case "clients":
      await db.update(clientsTable).set(data as Partial<typeof clientsTable.$inferInsert>)
        .where(and(eq(clientsTable.id, id), eq(clientsTable.companyId, companyId)));
      return true;
    case "estimates":
      await db.update(estimatesTable).set(data as Partial<typeof estimatesTable.$inferInsert>)
        .where(and(eq(estimatesTable.id, id), eq(estimatesTable.companyId, companyId)));
      return true;
    case "invoices": {
      const [restored] = await db.update(invoicesTable).set(data as Partial<typeof invoicesTable.$inferInsert>)
        .where(and(eq(invoicesTable.id, id), eq(invoicesTable.companyId, companyId)))
        .returning();
      // Undo can flip an invoice back to "paid" — run the same one-time
      // Google-review email hook as the regular paid transitions.
      if (restored) await maybeSendReviewRequestEmail(restored, companyId);
      return true;
    }
    case "materials":
      await db.update(materialsTable).set(data as Partial<typeof materialsTable.$inferInsert>)
        .where(and(eq(materialsTable.id, id), eq(materialsTable.companyId, companyId)));
      return true;
    case "schedule":
      await db.update(scheduleTable).set(data as Partial<typeof scheduleTable.$inferInsert>)
        .where(and(eq(scheduleTable.id, id), eq(scheduleTable.companyId, companyId)));
      return true;
    case "workers":
      await db.update(workersTable).set(data as Partial<typeof workersTable.$inferInsert>)
        .where(and(eq(workersTable.id, id), eq(workersTable.companyId, companyId)));
      return true;
    case "notifications":
      await db.update(notificationsTable).set(data as Partial<typeof notificationsTable.$inferInsert>)
        .where(and(eq(notificationsTable.id, id), eq(notificationsTable.companyId, companyId)));
      return true;
    default:
      return false;
  }
}

async function undoCreate(entity: string, id: number, companyId: number): Promise<boolean> {
  switch (entity) {
    case "leads":
      await db.delete(leadsTable).where(and(eq(leadsTable.id, id), eq(leadsTable.companyId, companyId)));
      return true;
    case "jobs":
      await db.delete(jobsTable).where(and(eq(jobsTable.id, id), eq(jobsTable.companyId, companyId)));
      return true;
    case "clients":
      await db.delete(clientsTable).where(and(eq(clientsTable.id, id), eq(clientsTable.companyId, companyId)));
      return true;
    case "estimates":
      await db.delete(estimatesTable).where(and(eq(estimatesTable.id, id), eq(estimatesTable.companyId, companyId)));
      return true;
    case "invoices":
      await db.delete(invoicesTable).where(and(eq(invoicesTable.id, id), eq(invoicesTable.companyId, companyId)));
      return true;
    case "materials":
      await db.delete(materialsTable).where(and(eq(materialsTable.id, id), eq(materialsTable.companyId, companyId)));
      return true;
    case "schedule":
      await db.delete(scheduleTable).where(and(eq(scheduleTable.id, id), eq(scheduleTable.companyId, companyId)));
      return true;
    case "workers":
      await db.delete(workersTable).where(and(eq(workersTable.id, id), eq(workersTable.companyId, companyId)));
      return true;
    case "notifications":
      await db.delete(notificationsTable).where(and(eq(notificationsTable.id, id), eq(notificationsTable.companyId, companyId)));
      return true;
    default:
      return false;
  }
}

router.post("/audit-log/:id/undo", requireAdmin, async (req, res) => {
  const auditIdRaw = Number(req.params["id"]);
  if (!Number.isFinite(auditIdRaw)) {
    res.status(400).json({ error: "Invalid audit id" });
    return;
  }
  const auditId = Math.floor(auditIdRaw);
  const companyId = req.user?.companyId;
  if (typeof companyId !== "number") {
    res.status(401).json({ error: "No company context" });
    return;
  }

  try {
    const [row] = await db
      .select()
      .from(auditLogTable)
      .where(and(eq(auditLogTable.id, auditId), eq(auditLogTable.companyId, companyId)))
      .limit(1);
    if (!row) {
      res.status(404).json({ error: "Audit entry not found" });
      return;
    }

    const entity = row.entity;
    const entityIdStr = row.entityId;
    if (!entity || !entityIdStr) {
      res.status(422).json({ error: "This action can't be undone (no entity recorded)." });
      return;
    }
    const entityId = Number(entityIdStr);
    if (!Number.isFinite(entityId)) {
      res.status(422).json({ error: "This action can't be undone (non-numeric entity id)." });
      return;
    }

    const method = row.method;

    if (method === "DELETE") {
      res.status(422).json({
        error: "Deletes can't be auto-undone. Restore from a database backup if needed.",
      });
      return;
    }

    let didUndo = false;
    let undoSummary = "";

    if (method === "POST") {
      didUndo = await undoCreate(entity, entityId, companyId);
      undoSummary = `Undid create of ${entity} ${entityIdStr}`;
    } else if (method === "PUT" || method === "PATCH") {
      const changes = row.changes as { before?: unknown } | null;
      const before = changes && typeof changes === "object" && "before" in changes
        ? (changes.before as Snapshot | null)
        : null;
      if (!before || typeof before !== "object") {
        res.status(422).json({ error: "Original values weren't recorded for this update — can't undo." });
        return;
      }
      didUndo = await undoUpdate(entity, entityId, companyId, before);
      undoSummary = `Undid update of ${entity} ${entityIdStr}`;
    } else {
      res.status(422).json({ error: `Cannot undo ${method} actions.` });
      return;
    }

    if (!didUndo) {
      res.status(422).json({ error: `Undo isn't supported for ${entity}.` });
      return;
    }

    // Record the undo itself as a new audit row. We don't go through
    // the normal middleware here because we issued the writes
    // internally rather than as a separate HTTP request.
    const actorLabelParts: string[] = [];
    if (req.user?.firstName) actorLabelParts.push(req.user.firstName);
    if (req.user?.lastName) actorLabelParts.push(req.user.lastName);
    const actorLabel = actorLabelParts.join(" ").trim() || req.user?.email || "Admin";
    await db.insert(auditLogTable).values({
      companyId,
      actorType: "admin",
      actorId: req.user?.id ?? null,
      actorLabel,
      actorRole: "admin",
      method: method === "POST" ? "DELETE" : "PUT",
      path: `/api/${entity}/${entityIdStr}`,
      entity,
      entityId: entityIdStr,
      summary: undoSummary,
      changes: { undoOf: auditId } as object,
      statusCode: 200,
      ipAddress: req.ip ?? null,
      userAgent: (req.headers["user-agent"] as string | undefined) ?? null,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error("Undo audit-log entry error:", err);
    res.status(500).json({ error: "Failed to undo this action. It may conflict with newer changes." });
  }
});

// ---------------------------------------------------------------------------
// Email subscriptions
// ---------------------------------------------------------------------------
//
// Admins can opt in to a recurring (weekly / monthly) email containing the
// audit-log PDF for the last 7 / 30 days. The actual sending is done by a
// daily cron in `scheduler.ts` which calls `sendDueAuditLogEmails()` below.

export type AuditEmailFrequency = "weekly" | "monthly";

function isFrequency(v: unknown): v is AuditEmailFrequency {
  return v === "weekly" || v === "monthly";
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Whitelisted entity sections an admin can target. Mirrors the filter UI on
// the audit-log page; anything else is rejected with a 400.
const ALLOWED_ENTITIES = new Set([
  "leads", "jobs", "estimates", "invoices", "clients", "workers",
  "schedule", "materials", "expenses", "photos", "documents",
  "notifications", "bookkeeping",
]);
const ALLOWED_ACTIONS = new Set(["create", "update", "delete"]);

const SUBJECT_PREFIX_MAX = 80;
const BODY_NOTE_MAX = 2000;

type CustomFields = {
  dayOfWeek: number | null;
  dayOfMonth: number | null;
  entities: string[] | null;
  actions: string[] | null;
  subjectPrefix: string | null;
  bodyNote: string | null;
};

// Pulls the customization fields out of a request body, validating each.
// Returns either the parsed updates (with `undefined` for keys the caller
// didn't touch) or an error string the route should 400 with. Used by both
// POST (create) and PATCH (update) so the validation rules stay consistent.
function parseCustomFields(
  body: Record<string, unknown>,
): { partial: Partial<CustomFields> } | { error: string } {
  const out: Partial<CustomFields> = {};

  if ("dayOfWeek" in body) {
    const v = body["dayOfWeek"];
    if (v === null) out.dayOfWeek = null;
    else if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 6) out.dayOfWeek = v;
    else return { error: "dayOfWeek must be an integer 0–6 or null" };
  }
  if ("dayOfMonth" in body) {
    const v = body["dayOfMonth"];
    if (v === null) out.dayOfMonth = null;
    else if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 31) out.dayOfMonth = v;
    else return { error: "dayOfMonth must be an integer 1–31 or null" };
  }
  if ("entities" in body) {
    const v = body["entities"];
    if (v === null) out.entities = null;
    else if (Array.isArray(v)) {
      const cleaned: string[] = [];
      for (const item of v) {
        if (typeof item !== "string") return { error: "entities must be an array of strings" };
        if (!ALLOWED_ENTITIES.has(item)) return { error: `Unknown entity '${item}'` };
        if (!cleaned.includes(item)) cleaned.push(item);
      }
      out.entities = cleaned.length === 0 ? null : cleaned;
    } else return { error: "entities must be an array or null" };
  }
  if ("actions" in body) {
    const v = body["actions"];
    if (v === null) out.actions = null;
    else if (Array.isArray(v)) {
      const cleaned: string[] = [];
      for (const item of v) {
        if (typeof item !== "string") return { error: "actions must be an array of strings" };
        if (!ALLOWED_ACTIONS.has(item)) return { error: `Unknown action '${item}'` };
        if (!cleaned.includes(item)) cleaned.push(item);
      }
      out.actions = cleaned.length === 0 ? null : cleaned;
    } else return { error: "actions must be an array or null" };
  }
  if ("subjectPrefix" in body) {
    const v = body["subjectPrefix"];
    if (v === null) out.subjectPrefix = null;
    else if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed.length > SUBJECT_PREFIX_MAX) return { error: `subjectPrefix must be ≤ ${SUBJECT_PREFIX_MAX} characters` };
      out.subjectPrefix = trimmed.length === 0 ? null : trimmed;
    } else return { error: "subjectPrefix must be a string or null" };
  }
  if ("bodyNote" in body) {
    const v = body["bodyNote"];
    if (v === null) out.bodyNote = null;
    else if (typeof v === "string") {
      if (v.length > BODY_NOTE_MAX) return { error: `bodyNote must be ≤ ${BODY_NOTE_MAX} characters` };
      const trimmed = v.trim();
      out.bodyNote = trimmed.length === 0 ? null : trimmed;
    } else return { error: "bodyNote must be a string or null" };
  }

  return { partial: out };
}

// Shapes a DB row into the JSON envelope the API contract returns.
function serializeSubscription(r: typeof auditLogEmailSubscriptionsTable.$inferSelect) {
  return {
    id: r.id,
    email: r.email,
    frequency: r.frequency,
    enabled: r.enabled,
    dayOfWeek: r.dayOfWeek ?? null,
    dayOfMonth: r.dayOfMonth ?? null,
    entities: r.entities ?? null,
    actions: r.actions ?? null,
    subjectPrefix: r.subjectPrefix ?? null,
    bodyNote: r.bodyNote ?? null,
    lastSentAt: r.lastSentAt ? r.lastSentAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
  };
}

router.get("/audit-log/email-subscriptions", requireAdmin, async (req, res) => {
  const companyId = req.user?.companyId;
  if (typeof companyId !== "number") {
    res.status(401).json({ error: "No company context" });
    return;
  }
  try {
    const rows = await db
      .select()
      .from(auditLogEmailSubscriptionsTable)
      .where(eq(auditLogEmailSubscriptionsTable.companyId, companyId))
      .orderBy(desc(auditLogEmailSubscriptionsTable.id));
    res.json({
      subscriptions: rows.map(serializeSubscription),
    });
  } catch (err) {
    console.error("List audit-log email subscriptions error:", err);
    res.status(500).json({ error: "Failed to load subscriptions" });
  }
});

router.post("/audit-log/email-subscriptions", requireAdmin, async (req, res) => {
  const companyId = req.user?.companyId;
  if (typeof companyId !== "number") {
    res.status(401).json({ error: "No company context" });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const email = typeof body["email"] === "string" ? (body["email"] as string).trim() : "";
  const frequency = body["frequency"];
  if (!EMAIL_RE.test(email)) {
    res.status(400).json({ error: "Valid email address is required" });
    return;
  }
  if (!isFrequency(frequency)) {
    res.status(400).json({ error: "frequency must be 'weekly' or 'monthly'" });
    return;
  }
  const parsed = parseCustomFields(body);
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  try {
    const [row] = await db
      .insert(auditLogEmailSubscriptionsTable)
      .values({
        companyId,
        email,
        frequency,
        enabled: true,
        dayOfWeek: parsed.partial.dayOfWeek ?? null,
        dayOfMonth: parsed.partial.dayOfMonth ?? null,
        entities: parsed.partial.entities ?? null,
        actions: parsed.partial.actions ?? null,
        subjectPrefix: parsed.partial.subjectPrefix ?? null,
        bodyNote: parsed.partial.bodyNote ?? null,
      })
      .returning();
    res.status(201).json({ subscription: serializeSubscription(row!) });
  } catch (err) {
    console.error("Create audit-log email subscription error:", err);
    res.status(500).json({ error: "Failed to create subscription" });
  }
});

// Last ~10 delivery attempts for a single subscription. Used by the admin
// page to surface success / failure history alongside the subscription row.
router.get("/audit-log/email-subscriptions/:id/deliveries", requireAdmin, async (req, res) => {
  const companyId = req.user?.companyId;
  if (typeof companyId !== "number") {
    res.status(401).json({ error: "No company context" });
    return;
  }
  const id = Number(req.params["id"]);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: "Invalid subscription id" });
    return;
  }
  try {
    // Confirm the subscription belongs to the caller's company before
    // returning rows — prevents cross-tenant peeking via id guessing.
    const [sub] = await db
      .select({ id: auditLogEmailSubscriptionsTable.id })
      .from(auditLogEmailSubscriptionsTable)
      .where(and(
        eq(auditLogEmailSubscriptionsTable.id, id),
        eq(auditLogEmailSubscriptionsTable.companyId, companyId),
      ))
      .limit(1);
    if (!sub) {
      res.status(404).json({ error: "Subscription not found" });
      return;
    }
    const rows = await db
      .select()
      .from(auditLogEmailDeliveriesTable)
      .where(eq(auditLogEmailDeliveriesTable.subscriptionId, id))
      .orderBy(desc(auditLogEmailDeliveriesTable.attemptedAt), desc(auditLogEmailDeliveriesTable.id))
      .limit(10);
    res.json({
      deliveries: rows.map((r) => ({
        id: r.id,
        subscriptionId: r.subscriptionId,
        attemptedAt: r.attemptedAt.toISOString(),
        status: r.status,
        error: r.error,
        rowCount: r.rowCount,
        windowStart: r.windowStart ? r.windowStart.toISOString() : null,
        windowEnd: r.windowEnd ? r.windowEnd.toISOString() : null,
        resendMessageId: r.resendMessageId,
      })),
    });
  } catch (err) {
    console.error("List audit-log email deliveries error:", err);
    res.status(500).json({ error: "Failed to load delivery history" });
  }
});

router.patch("/audit-log/email-subscriptions/:id", requireAdmin, async (req, res) => {
  const companyId = req.user?.companyId;
  if (typeof companyId !== "number") {
    res.status(401).json({ error: "No company context" });
    return;
  }
  const id = Number(req.params["id"]);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: "Invalid subscription id" });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const update: {
    enabled?: boolean;
    frequency?: AuditEmailFrequency;
    dayOfWeek?: number | null;
    dayOfMonth?: number | null;
    entities?: string[] | null;
    actions?: string[] | null;
    subjectPrefix?: string | null;
    bodyNote?: string | null;
    updatedAt: Date;
  } = {
    updatedAt: new Date(),
  };
  if (typeof body["enabled"] === "boolean") update.enabled = body["enabled"];
  if (body["frequency"] !== undefined) {
    if (!isFrequency(body["frequency"])) {
      res.status(400).json({ error: "frequency must be 'weekly' or 'monthly'" });
      return;
    }
    update.frequency = body["frequency"] as AuditEmailFrequency;
  }
  const parsed = parseCustomFields(body);
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  // Copy only keys actually present so the PATCH stays sparse.
  if ("dayOfWeek" in parsed.partial) update.dayOfWeek = parsed.partial.dayOfWeek ?? null;
  if ("dayOfMonth" in parsed.partial) update.dayOfMonth = parsed.partial.dayOfMonth ?? null;
  if ("entities" in parsed.partial) update.entities = parsed.partial.entities ?? null;
  if ("actions" in parsed.partial) update.actions = parsed.partial.actions ?? null;
  if ("subjectPrefix" in parsed.partial) update.subjectPrefix = parsed.partial.subjectPrefix ?? null;
  if ("bodyNote" in parsed.partial) update.bodyNote = parsed.partial.bodyNote ?? null;
  try {
    const [row] = await db
      .update(auditLogEmailSubscriptionsTable)
      .set(update)
      .where(and(
        eq(auditLogEmailSubscriptionsTable.id, id),
        eq(auditLogEmailSubscriptionsTable.companyId, companyId),
      ))
      .returning();
    if (!row) {
      res.status(404).json({ error: "Subscription not found" });
      return;
    }
    res.json({ subscription: serializeSubscription(row) });
  } catch (err) {
    console.error("Update audit-log email subscription error:", err);
    res.status(500).json({ error: "Failed to update subscription" });
  }
});

router.delete("/audit-log/email-subscriptions/:id", requireAdmin, async (req, res) => {
  const companyId = req.user?.companyId;
  if (typeof companyId !== "number") {
    res.status(401).json({ error: "No company context" });
    return;
  }
  const id = Number(req.params["id"]);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: "Invalid subscription id" });
    return;
  }
  try {
    const result = await db
      .delete(auditLogEmailSubscriptionsTable)
      .where(and(
        eq(auditLogEmailSubscriptionsTable.id, id),
        eq(auditLogEmailSubscriptionsTable.companyId, companyId),
      ))
      .returning({ id: auditLogEmailSubscriptionsTable.id });
    if (result.length === 0) {
      res.status(404).json({ error: "Subscription not found" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("Delete audit-log email subscription error:", err);
    res.status(500).json({ error: "Failed to delete subscription" });
  }
});

// ---------------------------------------------------------------------------
// Scheduled email job
// ---------------------------------------------------------------------------

// Avoid sending twice on the same calendar day (the cron runs daily).
function sentToday(sub: typeof auditLogEmailSubscriptionsTable.$inferSelect, now: Date): boolean {
  if (!sub.lastSentAt) return false;
  return (
    sub.lastSentAt.getUTCFullYear() === now.getUTCFullYear() &&
    sub.lastSentAt.getUTCMonth() === now.getUTCMonth() &&
    sub.lastSentAt.getUTCDate() === now.getUTCDate()
  );
}

export function isSubscriptionDue(
  sub: typeof auditLogEmailSubscriptionsTable.$inferSelect,
  now: Date,
): boolean {
  if (!sub.enabled) return false;
  if (sentToday(sub, now)) return false;

  if (sub.frequency === "weekly") {
    if (sub.dayOfWeek != null) {
      // Only fire on the chosen weekday. The "no-double-send" guard above
      // keeps the daily cron from firing twice if it retries.
      return now.getUTCDay() === sub.dayOfWeek;
    }
    if (!sub.lastSentAt) return true;
    const elapsedMs = now.getTime() - sub.lastSentAt.getTime();
    return elapsedMs >= 6 * 24 * 60 * 60 * 1000;
  }

  if (sub.frequency === "monthly") {
    if (sub.dayOfMonth != null) {
      // Clamp to the last day of months that don't have day 31 (or day 29/30 in Feb)
      // so a "31st of the month" subscription still fires every month.
      const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
      const target = Math.min(sub.dayOfMonth, last);
      return now.getUTCDate() === target;
    }
    if (!sub.lastSentAt) return true;
    const elapsedMs = now.getTime() - sub.lastSentAt.getTime();
    return elapsedMs >= 29 * 24 * 60 * 60 * 1000;
  }

  return false;
}

// Build the audit-log filter for a given subscription. Uses the rolling
// 7/30-day window matching the frequency and overlays any optional entity
// or action filters from the subscription.
function filtersForSubscription(
  sub: typeof auditLogEmailSubscriptionsTable.$inferSelect,
  now: Date,
): AuditFilter {
  const days = sub.frequency === "monthly" ? 30 : 7;
  const fromDate = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const filter: AuditFilter = {
    entities: sub.entities ?? [],
    fromDate,
    toDate: now,
  };
  const methodFor: Record<string, string[]> = {
    create: ["POST"],
    update: ["PUT", "PATCH"],
    delete: ["DELETE"],
  };
  const methods: string[] = [];
  for (const a of sub.actions ?? []) {
    for (const m of methodFor[a] ?? []) {
      if (!methods.includes(m)) methods.push(m);
    }
  }
  if (methods.length > 0) filter.actionMethods = methods;
  return filter;
}

// Public for the scheduler. Sends one email per due subscription. Errors are
// logged per-subscription so a single failure can't take down the rest of the
// batch.
export async function sendDueAuditLogEmails(now: Date = new Date()): Promise<{
  considered: number;
  sent: number;
  failed: number;
}> {
  const all = await db.select().from(auditLogEmailSubscriptionsTable);
  const due = all.filter((s) => isSubscriptionDue(s, now));
  if (due.length === 0) return { considered: all.length, sent: 0, failed: 0 };

  // Lazy-load the Outlook sender so the scheduler still boots if the
  // integration isn't configured (e.g. local dev). Send failures are
  // recorded per subscription in the loop below.
  const { sendOutlookEmail } = await import("../lib/outlookClient");

  // Record one delivery row per attempt. We swallow logging errors so a
  // hiccup writing to `audit_log_email_deliveries` can't take down the
  // surrounding email batch — the worst case is a missing history row.
  async function recordDelivery(row: {
    subscriptionId: number;
    status: "success" | "failed";
    error?: string | null;
    rowCount?: number | null;
    windowStart?: Date | null;
    windowEnd?: Date | null;
    resendMessageId?: string | null;
  }) {
    try {
      await db.insert(auditLogEmailDeliveriesTable).values({
        subscriptionId: row.subscriptionId,
        attemptedAt: now,
        status: row.status,
        error: row.error ?? null,
        rowCount: row.rowCount ?? null,
        windowStart: row.windowStart ?? null,
        windowEnd: row.windowEnd ?? null,
        resendMessageId: row.resendMessageId ?? null,
      });
    } catch (logErr) {
      console.error(`[AuditLogEmail] Failed to record delivery for subscription #${row.subscriptionId}:`, logErr);
    }
  }

  let sent = 0;
  let failed = 0;
  for (const sub of due) {
    const filters = filtersForSubscription(sub, now);
    try {
      const result = await buildAuditLogPdfForCompany(sub.companyId, filters);
      if ("overflow" in result) {
        const msg = `Too many rows for ${sub.frequency} window (limit ${PDF_ROW_CAP})`;
        console.warn(`[AuditLogEmail] Skipping subscription #${sub.id} (company ${sub.companyId}): ${msg}`);
        await recordDelivery({
          subscriptionId: sub.id,
          status: "failed",
          error: msg,
          windowStart: filters.fromDate ?? null,
          windowEnd: filters.toDate ?? null,
        });
        failed++;
        continue;
      }
      const stamp = now.toISOString().slice(0, 10);
      const periodLabel = sub.frequency === "monthly" ? "Monthly" : "Weekly";
      const windowLabel = sub.frequency === "monthly" ? "last 30 days" : "last 7 days";
      const baseSubject = `${periodLabel} audit log — ${stamp}`;
      const subject = sub.subjectPrefix
        ? `${sub.subjectPrefix} ${baseSubject}`
        : baseSubject;
      const filterParts: string[] = [];
      if (sub.entities && sub.entities.length > 0) filterParts.push(`sections: ${sub.entities.join(", ")}`);
      if (sub.actions && sub.actions.length > 0) filterParts.push(`actions: ${sub.actions.join(", ")}`);
      const filterLine = filterParts.length > 0 ? `\nFilters — ${filterParts.join(" · ")}\n` : "";
      const noteLine = sub.bodyNote ? `\n${sub.bodyNote}\n` : "";
      const text =
        `Attached is your ${periodLabel.toLowerCase()} audit log PDF covering the ${windowLabel} ` +
        `(${result.rowCount} ${result.rowCount === 1 ? "entry" : "entries"}).` +
        filterLine +
        noteLine +
        `\nYou can change or cancel this subscription from the Audit Log page in the CRM.`;
      // sendOutlookEmail resolves the company's configured contact email
      // into Reply-To and its display name automatically via companyId.
      const htmlBody = text
        .split("\n")
        .map((line) =>
          line
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;"),
        )
        .join("<br/>");
      await sendOutlookEmail({
        to: sub.email,
        subject,
        html: `<div style="font-family: Arial, Helvetica, sans-serif; color: #1a1a1a; line-height: 1.6;">${htmlBody}</div>`,
        companyId: sub.companyId ?? null,
        attachments: [{
          name: `audit-log-${stamp}.pdf`,
          contentBytes: result.buffer.toString("base64"),
          contentType: "application/pdf",
        }],
      });
      await db
        .update(auditLogEmailSubscriptionsTable)
        .set({ lastSentAt: now, updatedAt: now })
        .where(eq(auditLogEmailSubscriptionsTable.id, sub.id));
      await recordDelivery({
        subscriptionId: sub.id,
        status: "success",
        rowCount: result.rowCount,
        windowStart: filters.fromDate ?? null,
        windowEnd: filters.toDate ?? null,
        resendMessageId: null,
      });
      sent++;
    } catch (err) {
      console.error(`[AuditLogEmail] Failed to send subscription #${sub.id}:`, err);
      await recordDelivery({
        subscriptionId: sub.id,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        windowStart: filters.fromDate ?? null,
        windowEnd: filters.toDate ?? null,
      });
      failed++;
    }
  }
  return { considered: due.length, sent, failed };
}

export default router;
