import PDFDocument from "pdfkit";
import { INVOICE_PAYMENT_TERMS_EN } from "@workspace/customer-terms";
import { getCompanyLogo } from "./companyLogo";
import { getCompanyIdentity, identityContactLines, identityFooterLine } from "./companyIdentity";

interface LineItem {
  description: string;
  quantity?: number;
  unit?: string;
  unitPrice?: number;
  total?: number;
  price?: number;
}

interface PaymentMilestone {
  label: string;
  percent?: number;
  amount?: number | string;
  paid?: boolean;
  paidAt?: string;
}

export interface InvoicePdfData {
  companyId?: number | null;
  invoiceNumber: string;
  date: string;
  clientName: string;
  clientEmail?: string;
  clientPhone?: string;
  clientAddress?: string;
  projectManagerName?: string;
  projectManagerPhone?: string;
  scopeOfWork?: string;
  lineItems: LineItem[];
  subtotal: number;
  taxRate: number;
  taxAmount: number;
  total: number;
  amountPaid: number;
  balance: number;
  paymentMilestones?: PaymentMilestone[];
  additionalNotes?: string;
}

const fmt = (v: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(v);

const MAROON = "#5C1A0B";
const MAROON_TINT = "#f3eae6";
const MUTED = "#6b7280";
const TEXT = "#374151";
const DARK = "#111827";
const BORDER = "#e5e7eb";
const BG_LIGHT = "#f9fafb";
const PAID_GREEN = "#15803d";

const PAGE_MARGIN = 50;
const FOOTER_RESERVE = 36;

function formatLongDate(input: string): string {
  if (!input) return "";
  const isoLike = input.length === 10 ? `${input}T12:00:00` : input;
  const d = new Date(isoLike);
  if (isNaN(d.getTime())) return input;
  return d.toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric" });
}

export async function generateInvoicePdf(data: InvoicePdfData): Promise<Buffer> {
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

    const para = (text: string, opts?: { size?: number; color?: string; lineGap?: number; bold?: boolean }) => {
      const size = opts?.size ?? 10;
      const color = opts?.color ?? TEXT;
      doc.font(opts?.bold ? "Helvetica-Bold" : "Helvetica").fontSize(size).fillColor(color);
      doc.text(text, left, doc.y, { width: contentW, lineGap: opts?.lineGap ?? 3, align: "left" });
    };

    // ====================================================================
    // PAGE 1 — Header, INVOICE title, Bill To, Scope, Pricing, Totals
    // ====================================================================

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
    const afterTitleY = doc.y + 6;
    doc.font("Helvetica").fontSize(9).fillColor(MUTED);
    const headerLines = identityContactLines(identity);
    let yLeft = afterTitleY;
    for (const line of headerLines) {
      doc.text(line, textX, yLeft, { width: textW });
      yLeft = doc.y + 1;
    }

    // Right-side: big "INVOICE" + invoice number
    doc.font("Helvetica-Bold").fontSize(28).fillColor(MAROON)
      .text("INVOICE", left, headerTop, { width: contentW, align: "right" });
    doc.font("Helvetica-Bold").fontSize(13).fillColor(DARK)
      .text(`Invoice #${data.invoiceNumber}`, left, headerTop + 36, { width: contentW, align: "right" });
    const dateStr = formatLongDate(data.date);
    if (dateStr) {
      doc.font("Helvetica").fontSize(10).fillColor(TEXT)
        .text(dateStr, left, headerTop + 56, { width: contentW, align: "right" });
    }

    const headerEndY = Math.max(yLeft, headerTop + 100) + 10;
    doc.moveTo(left, headerEndY).lineTo(right, headerEndY)
      .strokeColor(BORDER).lineWidth(1).stroke();
    doc.y = headerEndY + 18;

    // Bill To
    const billTopY = doc.y;
    doc.font("Helvetica-Bold").fontSize(8).fillColor(MUTED)
      .text("BILL TO", left, billTopY, { width: contentW / 2, characterSpacing: 1 });
    let billY = doc.y + 4;
    doc.font("Helvetica-Bold").fontSize(12).fillColor(DARK)
      .text(data.clientName || "—", left, billY, { width: contentW / 2 });
    billY = doc.y + 2;
    doc.font("Helvetica").fontSize(10).fillColor(TEXT);
    if (data.clientEmail) { doc.text(data.clientEmail, left, billY, { width: contentW / 2 }); billY = doc.y + 1; }
    if (data.clientPhone) { doc.text(data.clientPhone, left, billY, { width: contentW / 2 }); billY = doc.y + 1; }
    if (data.clientAddress) { doc.text(data.clientAddress, left, billY, { width: contentW / 2 }); billY = doc.y + 1; }

    // Right-side amount-due summary card
    const dueBoxW = 200;
    const dueBoxX = right - dueBoxW;
    const dueBoxY = billTopY;
    const dueBoxH = 70;
    doc.save();
    doc.roundedRect(dueBoxX, dueBoxY, dueBoxW, dueBoxH, 10).fill(MAROON_TINT);
    doc.restore();
    const isPaid = data.balance <= 0.005;
    doc.font("Helvetica-Bold").fontSize(9).fillColor(MAROON)
      .text(isPaid ? "PAID IN FULL" : "AMOUNT DUE", dueBoxX, dueBoxY + 12, { width: dueBoxW, align: "center", characterSpacing: 1 });
    doc.font("Helvetica-Bold").fontSize(22).fillColor(isPaid ? PAID_GREEN : MAROON)
      .text(fmt(isPaid ? data.total : data.balance), dueBoxX, dueBoxY + 28, { width: dueBoxW, align: "center" });

    doc.y = Math.max(billY, dueBoxY + dueBoxH) + 18;

    // Scope of work (brief)
    if (data.scopeOfWork && data.scopeOfWork.trim()) {
      sectionHeading("Project");
      para(data.scopeOfWork, { lineGap: 4 });
      doc.y = doc.y + 12;
    }

    // Pricing table — Description / Qty / Price / Amount
    sectionHeading("Charges");

    const qtyColW = 50;
    const priceColW = 80;
    const amountColW = 90;
    const descColW = contentW - qtyColW - priceColW - amountColW;
    const qtyX = left + descColW;
    const priceX = qtyX + qtyColW;
    const amountX = priceX + priceColW;
    const items = data.lineItems || [];
    const tableTop = doc.y;
    let ty = tableTop;

    // Header row
    doc.save();
    doc.rect(left, ty, contentW, 24).fill(BG_LIGHT);
    doc.restore();
    doc.font("Helvetica-Bold").fontSize(9).fillColor(MUTED);
    doc.text("DESCRIPTION", left + 12, ty + 8, { width: descColW - 24, characterSpacing: 1 });
    doc.text("QTY", qtyX, ty + 8, { width: qtyColW, align: "right", characterSpacing: 1 });
    doc.text("PRICE", priceX, ty + 8, { width: priceColW - 8, align: "right", characterSpacing: 1 });
    doc.text("AMOUNT", amountX, ty + 8, { width: amountColW - 12, align: "right", characterSpacing: 1 });
    ty += 24;
    doc.strokeColor(BORDER).lineWidth(0.5).moveTo(left, ty).lineTo(right, ty).stroke();

    for (const item of items) {
      const desc = item.description || "—";
      const qty = Number(item.quantity ?? 0);
      const unitPrice = Number(item.unitPrice ?? item.price ?? 0);
      const explicitTotal = item.total != null ? Number(item.total) : null;
      const amount = explicitTotal != null
        ? explicitTotal
        : (qty > 0 && unitPrice > 0 ? qty * unitPrice : unitPrice);
      const descH = doc.heightOfString(desc, { width: descColW - 24 });
      const rowH = Math.max(descH + 14, 26);

      if (ty + rowH > pageBottom()) {
        doc.addPage();
        doc.y = PAGE_MARGIN;
        sectionHeading("Charges (cont.)");
        ty = doc.y;
      }

      doc.font("Helvetica").fontSize(10).fillColor(DARK)
        .text(desc, left + 12, ty + 7, { width: descColW - 24 });
      doc.text(qty > 0 ? String(qty) : "—", qtyX, ty + 7, { width: qtyColW, align: "right" });
      doc.text(unitPrice > 0 ? fmt(unitPrice) : "—", priceX, ty + 7, { width: priceColW - 8, align: "right" });
      doc.text(fmt(amount), amountX, ty + 7, { width: amountColW - 12, align: "right" });
      ty += rowH;
      doc.strokeColor(BORDER).lineWidth(0.5).moveTo(left, ty).lineTo(right, ty).stroke();
    }

    // Totals block (right-aligned ladder)
    const totalsLines: { label: string; value: number; bold?: boolean; color?: string }[] = [
      { label: "Subtotal", value: data.subtotal },
    ];
    if (data.taxAmount > 0 || data.taxRate > 0) {
      totalsLines.push({ label: `Tax (${data.taxRate.toFixed(2)}%)`, value: data.taxAmount });
    }
    totalsLines.push({ label: "Total", value: data.total, bold: true });
    if (data.amountPaid > 0) {
      totalsLines.push({ label: "Paid To Date", value: -data.amountPaid, color: PAID_GREEN });
    }
    totalsLines.push({
      label: isPaid ? "Balance" : "Amount Due",
      value: isPaid ? 0 : data.balance,
      bold: true,
      color: isPaid ? PAID_GREEN : MAROON,
    });

    const totalsRowH = 22;
    const totalsBlockH = totalsLines.length * totalsRowH + 14;
    if (ty + totalsBlockH > pageBottom()) {
      doc.addPage();
      doc.y = PAGE_MARGIN;
      ty = doc.y;
    }

    const totalsTop = ty + 8;
    const totalsLabelX = left + descColW - 110;
    const totalsValueX = left + descColW;
    let tly = totalsTop;
    for (const row of totalsLines) {
      doc.font(row.bold ? "Helvetica-Bold" : "Helvetica").fontSize(row.bold ? 12 : 10)
        .fillColor(row.color ?? DARK)
        .text(row.label, totalsLabelX, tly, { width: 110, align: "right" });
      doc.text(fmt(row.value), totalsValueX, tly, { width: priceColW - 12, align: "right" });
      tly += totalsRowH;
    }
    doc.y = tly + 16;

    // ====================================================================
    // PAGE 2 — Payment milestones, terms, thank-you
    // ====================================================================
    doc.addPage();
    doc.y = PAGE_MARGIN;

    const milestones = (data.paymentMilestones ?? []).filter((m) => m && m.label);
    if (milestones.length > 0) {
      sectionHeading("Payment Schedule");
      const msTop = doc.y;
      let my = msTop;
      const msRowH = 28;
      for (let i = 0; i < milestones.length; i++) {
        const m = milestones[i];
        const amount = Number(m.amount ?? 0);
        const paid = !!m.paid;
        doc.font("Helvetica").fontSize(11).fillColor(DARK)
          .text(m.label, left + 14, my + 8, { width: contentW * 0.55 });
        doc.font("Helvetica-Bold").fontSize(10).fillColor(paid ? PAID_GREEN : MUTED)
          .text(paid ? "PAID" : "DUE", left + contentW * 0.6, my + 9, { width: 60 });
        doc.font("Helvetica-Bold").fontSize(11).fillColor(DARK)
          .text(amount > 0 ? fmt(amount) : (m.percent != null ? `${m.percent}%` : "—"),
            left, my + 8, { width: contentW - 14, align: "right" });
        my += msRowH;
        if (i < milestones.length - 1) {
          doc.strokeColor(BORDER).lineWidth(0.5).moveTo(left + 8, my).lineTo(right - 8, my).stroke();
        }
      }
      doc.strokeColor(BORDER).lineWidth(1).rect(left, msTop, contentW, my - msTop).stroke();
      doc.y = my + 22;
    }

    // Additional notes
    if (data.additionalNotes && data.additionalNotes.trim()) {
      ensureSpace(60);
      const padding = 14;
      const noteH = doc.heightOfString(data.additionalNotes, { width: contentW - padding * 2 }) + padding * 2;
      doc.save();
      doc.rect(left, doc.y, contentW, noteH).fill(BG_LIGHT);
      doc.restore();
      doc.font("Helvetica").fontSize(10).fillColor(TEXT)
        .text(data.additionalNotes, left + padding, doc.y + padding, { width: contentW - padding * 2, lineGap: 3 });
      doc.y = doc.y + noteH + 18;
    }

    // Payment instructions
    sectionHeading("How To Pay");
    for (const p of INVOICE_PAYMENT_TERMS_EN) {
      ensureSpace(24);
      doc.font("Helvetica").fontSize(9).fillColor(MUTED)
        .text(p, left, doc.y, { width: contentW, lineGap: 3 });
      doc.y = doc.y + 6;
    }

    // Project manager contact
    if (data.projectManagerName) {
      doc.y = doc.y + 8;
      ensureSpace(24);
      doc.font("Helvetica-Bold").fontSize(10).fillColor(DARK)
        .text("QUESTIONS? ", left, doc.y, { continued: true });
      const contactLine = `${data.projectManagerName}${data.projectManagerPhone ? ` — ${data.projectManagerPhone}` : ""}`;
      doc.font("Helvetica").fillColor(TEXT).text(contactLine);
    }

    // Thank-you box
    doc.y = doc.y + 28;
    ensureSpace(120);
    const tyPadding = 22;
    const tyHeading = "Thank you for your business.";
    const tyMsg = "We truly appreciate the opportunity to serve you. If you have any questions about this invoice, please reach out to your project manager or reply to this email.";
    const tyMsgH = doc.heightOfString(tyMsg, { width: contentW - tyPadding * 2, lineGap: 4 });
    const tyBoxTop = doc.y;
    const tyBoxH = tyPadding + 24 + tyMsgH + tyPadding;
    doc.save();
    doc.roundedRect(left, tyBoxTop, contentW, tyBoxH, 12).fill(MAROON_TINT);
    doc.restore();
    doc.font("Helvetica-Bold").fontSize(14).fillColor(MAROON)
      .text(tyHeading, left, tyBoxTop + tyPadding, { width: contentW, align: "center" });
    doc.font("Helvetica").fontSize(10).fillColor(TEXT)
      .text(tyMsg, left + tyPadding, tyBoxTop + tyPadding + 24, { width: contentW - tyPadding * 2, align: "center", lineGap: 4 });

    // Footer on every page. The footer sits inside the bottom margin, so the
    // margin must be zeroed while drawing (and lineBreak disabled) — otherwise
    // pdfkit treats the write as an overflow and auto-appends a blank page
    // per footer.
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
