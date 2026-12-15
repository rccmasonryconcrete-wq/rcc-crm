import PDFDocument from "pdfkit";
import { getCompanyLogo } from "./companyLogo";
import { getCompanyIdentity, identityContactLines, identityFooterLine } from "./companyIdentity";

// Per-job "Work Order" PDF: a one-page internal/sub-facing sheet with the
// scope of work, the subcontractor payout, the job address, the scheduled
// date, and RCC's company info. Mirrors the visual language of the quote
// PDF (see quotePdf.ts) but is intentionally lightweight — no line items,
// no client pricing, no signatures.
export interface WorkOrderPdfData {
  companyId?: number | null;
  rccNumber: string | null;
  jobTitle: string;
  clientName?: string | null;
  address?: string | null;
  scheduledDate?: string | null; // "YYYY-MM-DD" or ISO
  scopeOfWork?: string | null;
  subcontractorName?: string | null;
  subPayout?: number | null;
  generatedAt?: string; // ISO — defaults to now
}

const fmt = (v: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(v);

const MAROON = "#5C1A0B";
const MUTED = "#6b7280";
const TEXT = "#374151";
const DARK = "#111827";
const BORDER = "#e5e7eb";
const BG_LIGHT = "#f9fafb";

const PAGE_MARGIN = 50;
const FOOTER_RESERVE = 36;

function formatLongDate(input: string): string {
  if (!input) return "";
  const isoLike = input.length === 10 ? `${input}T12:00:00` : input;
  const d = new Date(isoLike);
  if (isNaN(d.getTime())) return input;
  return d.toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric" });
}

export async function generateWorkOrderPdf(data: WorkOrderPdfData): Promise<Buffer> {
  const logo = await getCompanyLogo(data.companyId ?? null);
  const identity = await getCompanyIdentity(data.companyId ?? null);
  const logoBuf: Buffer | null = logo.buffer.length > 0 ? logo.buffer : null;

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const doc = new PDFDocument({ size: "LETTER", margin: PAGE_MARGIN, bufferPages: true });

    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const left = PAGE_MARGIN;
    const right = doc.page.width - PAGE_MARGIN;
    const contentW = right - left;
    const pageBottom = () => doc.page.height - PAGE_MARGIN - FOOTER_RESERVE;

    const ensureSpace = (needed: number) => {
      if (doc.y + needed > pageBottom()) {
        doc.addPage();
        doc.y = PAGE_MARGIN;
      }
    };

    const sectionHeading = (label: string) => {
      ensureSpace(36);
      doc.font("Helvetica-Bold").fontSize(13).fillColor(DARK)
        .text(label.toUpperCase(), left, doc.y, { width: contentW, characterSpacing: 1 });
      const yLine = doc.y + 4;
      doc.moveTo(left, yLine).lineTo(right, yLine).strokeColor(MAROON).lineWidth(2).stroke();
      doc.y = yLine + 12;
    };

    // Header: logo + company info on the left, "SUB SPEC SHEET" + RCC# right.
    const headerTop = doc.y;
    const logoSize = 56;
    const textX = logoBuf ? left + logoSize + 12 : left;
    const textW = contentW * 0.7 - (logoBuf ? logoSize + 12 : 0);
    if (logoBuf) {
      try {
        doc.image(logoBuf, left, headerTop, { fit: [logoSize, logoSize] });
      } catch {
        // ignore decode errors
      }
    }
    doc.font("Helvetica-Bold").fontSize(22).fillColor(MAROON)
      .text(identity.name, textX, headerTop, { width: textW });
    let yLeft = doc.y + 6;
    doc.font("Helvetica").fontSize(9).fillColor(MUTED);
    for (const line of identityContactLines(identity)) {
      doc.text(line, textX, yLeft, { width: textW });
      yLeft = doc.y + 1;
    }

    doc.font("Helvetica-Bold").fontSize(16).fillColor(DARK)
      .text("SUB SPEC SHEET", left, headerTop, { width: contentW, align: "right" });
    if (data.rccNumber) {
      doc.font("Helvetica-Bold").fontSize(12).fillColor(MAROON)
        .text(`RCC #${data.rccNumber}`, left, doc.y + 4, { width: contentW, align: "right" });
    }

    const headerEndY = Math.max(yLeft, headerTop + 90) + 10;
    doc.moveTo(left, headerEndY).lineTo(right, headerEndY)
      .strokeColor(BORDER).lineWidth(1).stroke();
    doc.y = headerEndY + 18;

    // Job details block
    sectionHeading("Job Details");
    const detail = (label: string, value: string | null | undefined) => {
      ensureSpace(18);
      const y = doc.y;
      doc.font("Helvetica-Bold").fontSize(10).fillColor(MUTED)
        .text(label.toUpperCase(), left, y, { width: 150, characterSpacing: 0.5 });
      doc.font("Helvetica").fontSize(10).fillColor(value ? TEXT : MUTED)
        .text(value || "—", left + 160, y, { width: contentW - 160 });
      doc.y = doc.y + 6;
    };
    detail("Job", data.jobTitle);
    detail("Client", data.clientName);
    detail("Address", data.address);
    detail(
      "Date scheduled",
      data.scheduledDate ? formatLongDate(data.scheduledDate) : "Not scheduled yet",
    );
    doc.y = doc.y + 8;

    // Scope of work
    sectionHeading("Scope of Work");
    if (data.scopeOfWork && data.scopeOfWork.trim()) {
      doc.font("Helvetica").fontSize(10).fillColor(TEXT)
        .text(data.scopeOfWork, left, doc.y, { width: contentW, lineGap: 4, align: "left" });
    } else {
      doc.font("Helvetica").fontSize(10).fillColor(MUTED)
        .text("—", left, doc.y, { width: contentW });
    }
    doc.y = doc.y + 16;

    // Subcontractor payout — highlighted box.
    sectionHeading("Subcontractor Payout");
    ensureSpace(70);
    const boxTop = doc.y;
    const boxH = data.subcontractorName ? 64 : 48;
    doc.roundedRect(left, boxTop, contentW, boxH, 6).fillColor(BG_LIGHT).fill();
    doc.roundedRect(left, boxTop, contentW, boxH, 6).strokeColor(BORDER).lineWidth(1).stroke();
    let boxY = boxTop + 12;
    if (data.subcontractorName) {
      doc.font("Helvetica").fontSize(10).fillColor(TEXT)
        .text(`Assigned to: ${data.subcontractorName}`, left + 14, boxY, { width: contentW - 28 });
      boxY = doc.y + 4;
    }
    doc.font("Helvetica-Bold").fontSize(16)
      .fillColor(data.subPayout != null ? MAROON : MUTED)
      .text(
        data.subPayout != null ? fmt(data.subPayout) : "Not set",
        left + 14,
        boxY,
        { width: contentW - 28 },
      );
    doc.y = boxTop + boxH + 16;

    doc.font("Helvetica").fontSize(8).fillColor(MUTED)
      .text(
        `Generated ${formatLongDate(data.generatedAt || new Date().toISOString())}`,
        left,
        doc.y,
        { width: contentW },
      );

    // Footer on every page. The footer sits inside the bottom margin, so the
    // margin must be zeroed while drawing (and lineBreak disabled) — otherwise
    // pdfkit treats the write as an overflow and auto-appends a blank page.
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const prevBottomMargin = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.font("Helvetica").fontSize(8).fillColor(MUTED)
        .text(identityFooterLine(identity), left, doc.page.height - 28, { width: contentW, align: "center", lineBreak: false });
      doc.page.margins.bottom = prevBottomMargin;
    }

    doc.end();
  });
}
