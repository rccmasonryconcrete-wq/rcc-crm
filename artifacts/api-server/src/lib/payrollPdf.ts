import PDFDocument from "pdfkit";
import { getCompanyLogo } from "./companyLogo";
import { getCompanyIdentity, identityFooterLine } from "./companyIdentity";

export interface PayrollPdfData {
  companyId: number | null;
  workerName: string;
  workerEmail: string;
  classification: "w2" | "1099";
  payDate: string;
  jobTitle?: string | null;
  jobRccNumber?: string | null;
  hours?: number | null;
  hourlyRate?: number | null;
  gross: number;
  federalPercent: number;
  federalAmount: number;
  statePercent: number;
  stateAmount: number;
  socialSecurityPercent: number;
  socialSecurityAmount: number;
  medicarePercent: number;
  medicareAmount: number;
  totalDeductions: number;
  net: number;
  notes?: string | null;
}

const MAROON = "#5C1A0B";
const MAROON_TINT = "#f3eae6";
const MUTED = "#6b7280";
const TEXT = "#374151";
const DARK = "#111827";
const BORDER = "#e5e7eb";
const BG_LIGHT = "#f9fafb";

const PAGE_MARGIN = 50;

const fmt = (v: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(v);

function formatLongDate(input: string): string {
  if (!input) return "";
  const isoLike = input.length === 10 ? `${input}T12:00:00` : input;
  const d = new Date(isoLike);
  if (isNaN(d.getTime())) return input;
  return d.toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric" });
}

export async function generatePayrollPdf(data: PayrollPdfData): Promise<Buffer> {
  const companyLogo = await getCompanyLogo(data.companyId ?? null);
  const identity = await getCompanyIdentity(data.companyId ?? null);
  const logoBuf: Buffer | null = companyLogo.buffer.length > 0 ? companyLogo.buffer : null;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const doc = new PDFDocument({ size: "LETTER", margin: PAGE_MARGIN });
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const left = PAGE_MARGIN;
    const right = doc.page.width - PAGE_MARGIN;
    const contentW = right - left;

    // Header
    const headerTop = doc.y;
    const logoSize = 56;
    const textX = logoBuf ? left + logoSize + 12 : left;
    const textW = contentW * 0.7 - (logoBuf ? logoSize + 12 : 0);
    if (logoBuf) {
      try { doc.image(logoBuf, left, headerTop, { fit: [logoSize, logoSize] }); } catch { /* */ }
    }
    doc.font("Helvetica-Bold").fontSize(22).fillColor(MAROON)
      .text(identity.name, textX, headerTop, { width: textW });
    const payrollHeaderLines = [identity.address, identity.email].filter(Boolean).join("\n");
    if (payrollHeaderLines) {
      doc.font("Helvetica").fontSize(9).fillColor(MUTED)
        .text(payrollHeaderLines, textX, doc.y + 4, { width: textW });
    }

    doc.font("Helvetica-Bold").fontSize(26).fillColor(MAROON)
      .text("PAYROLL", left, headerTop, { width: contentW, align: "right" });
    doc.font("Helvetica-Bold").fontSize(12).fillColor(DARK)
      .text(data.classification === "w2" ? "W2 Pay Statement" : "1099 Payment",
        left, headerTop + 32, { width: contentW, align: "right" });
    const dateStr = formatLongDate(data.payDate);
    if (dateStr) {
      doc.font("Helvetica").fontSize(10).fillColor(TEXT)
        .text(dateStr, left, headerTop + 52, { width: contentW, align: "right" });
    }

    const headerEndY = headerTop + 90;
    doc.moveTo(left, headerEndY).lineTo(right, headerEndY)
      .strokeColor(BORDER).lineWidth(1).stroke();
    doc.y = headerEndY + 18;

    // Worker block
    doc.font("Helvetica-Bold").fontSize(8).fillColor(MUTED)
      .text("PAID TO", left, doc.y, { characterSpacing: 1 });
    doc.font("Helvetica-Bold").fontSize(13).fillColor(DARK)
      .text(data.workerName || "—", left, doc.y + 4);
    doc.font("Helvetica").fontSize(10).fillColor(TEXT)
      .text(data.workerEmail || "", left, doc.y + 2);

    if (data.jobTitle) {
      doc.y = doc.y + 12;
      doc.font("Helvetica-Bold").fontSize(8).fillColor(MUTED)
        .text("FOR JOB", left, doc.y, { characterSpacing: 1 });
      const jobLabel = data.jobRccNumber ? `RCC# ${data.jobRccNumber} — ${data.jobTitle}` : data.jobTitle;
      doc.font("Helvetica").fontSize(11).fillColor(DARK)
        .text(jobLabel, left, doc.y + 4);
    }

    doc.y = doc.y + 24;

    // Earnings & Deductions table
    const sectionHeading = (label: string) => {
      doc.font("Helvetica-Bold").fontSize(13).fillColor(DARK)
        .text(label.toUpperCase(), left, doc.y, { width: contentW, characterSpacing: 1 });
      const yLine = doc.y + 4;
      doc.moveTo(left, yLine).lineTo(right, yLine).strokeColor(MAROON).lineWidth(2).stroke();
      doc.y = yLine + 12;
    };

    sectionHeading("Earnings");

    const labelX = left + 12;
    const valX = right - 12;
    const rowH = 22;

    const earnRow = (label: string, val: string) => {
      doc.font("Helvetica").fontSize(10).fillColor(TEXT)
        .text(label, labelX, doc.y + 6, { width: contentW * 0.6 });
      doc.font("Helvetica-Bold").fontSize(10).fillColor(DARK)
        .text(val, left, doc.y - doc.heightOfString(label) - 6, { width: contentW - 24, align: "right" });
      doc.y = doc.y + rowH;
      doc.strokeColor(BORDER).lineWidth(0.5).moveTo(left, doc.y).lineTo(right, doc.y).stroke();
    };

    if (data.classification === "w2" && data.hours != null && data.hourlyRate != null) {
      earnRow(`Hours worked × rate`, `${data.hours.toFixed(2)} hrs × ${fmt(data.hourlyRate)}`);
    }
    doc.font("Helvetica-Bold").fontSize(11).fillColor(DARK)
      .text("Gross Pay", labelX, doc.y + 6, { width: contentW * 0.6 });
    doc.font("Helvetica-Bold").fontSize(12).fillColor(DARK)
      .text(fmt(data.gross), left, doc.y - 14, { width: contentW - 24, align: "right" });
    doc.y = doc.y + rowH + 4;

    // Deductions (W2 only)
    if (data.classification === "w2") {
      sectionHeading("Deductions");
      const dedRow = (label: string, pct: number, amount: number) => {
        doc.font("Helvetica").fontSize(10).fillColor(TEXT)
          .text(`${label} (${pct.toFixed(2)}%)`, labelX, doc.y + 6, { width: contentW * 0.6 });
        doc.font("Helvetica").fontSize(10).fillColor("#dc2626")
          .text(`(${fmt(amount)})`, left, doc.y - 12, { width: contentW - 24, align: "right" });
        doc.y = doc.y + rowH;
        doc.strokeColor(BORDER).lineWidth(0.5).moveTo(left, doc.y).lineTo(right, doc.y).stroke();
      };
      dedRow("Federal Withholding", data.federalPercent, data.federalAmount);
      dedRow("IL State Tax", data.statePercent, data.stateAmount);
      dedRow("Social Security", data.socialSecurityPercent, data.socialSecurityAmount);
      dedRow("Medicare", data.medicarePercent, data.medicareAmount);

      doc.font("Helvetica-Bold").fontSize(11).fillColor(DARK)
        .text("Total Deductions", labelX, doc.y + 6, { width: contentW * 0.6 });
      doc.font("Helvetica-Bold").fontSize(11).fillColor("#dc2626")
        .text(`(${fmt(data.totalDeductions)})`, left, doc.y - 14, { width: contentW - 24, align: "right" });
      doc.y = doc.y + rowH + 4;
    } else {
      doc.font("Helvetica").fontSize(9).fillColor(MUTED)
        .text("1099 contractors are paid gross. The contractor is responsible for their own federal and state taxes.",
          left, doc.y, { width: contentW });
      doc.y = doc.y + 18;
    }

    // Net pay banner
    doc.y = doc.y + 12;
    const netBoxH = 64;
    doc.save();
    doc.roundedRect(left, doc.y, contentW, netBoxH, 10).fill(MAROON_TINT);
    doc.restore();
    doc.font("Helvetica-Bold").fontSize(10).fillColor(MAROON)
      .text("NET PAY", left, doc.y + 12, { width: contentW, align: "center", characterSpacing: 1 });
    doc.font("Helvetica-Bold").fontSize(26).fillColor(MAROON)
      .text(fmt(data.net), left, doc.y + 4, { width: contentW, align: "center" });
    doc.y = doc.y + netBoxH + 18;

    // Notes
    if (data.notes && data.notes.trim()) {
      const padding = 14;
      const noteH = doc.heightOfString(data.notes, { width: contentW - padding * 2 }) + padding * 2;
      doc.save();
      doc.rect(left, doc.y, contentW, noteH).fill(BG_LIGHT);
      doc.restore();
      doc.font("Helvetica").fontSize(10).fillColor(TEXT)
        .text(data.notes, left + padding, doc.y + padding, { width: contentW - padding * 2, lineGap: 3 });
      doc.y = doc.y + noteH + 12;
    }

    // Footer. Sits inside the bottom margin, so zero the margin and disable
    // lineBreak while drawing — otherwise pdfkit treats the write as an
    // overflow and auto-appends a blank page.
    doc.page.margins.bottom = 0;
    doc.font("Helvetica").fontSize(8).fillColor(MUTED)
      .text(`${identityFooterLine(identity)} — Generated by RCC CRM`,
        left, doc.page.height - 28, { width: contentW, align: "center", lineBreak: false });

    doc.end();
  });
}
