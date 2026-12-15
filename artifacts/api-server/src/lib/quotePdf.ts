import PDFDocument from "pdfkit";
import sharp from "sharp";
import {
  formatCustomerTerm,
  snapshotCustomerTerms,
  type CustomerTermsSnapshot,
} from "@workspace/customer-terms";
import { getCompanyLogo } from "./companyLogo";
import { getCompanyIdentity, identityContactLines, identityFooterLine } from "./companyIdentity";

export interface QuotePdfPhoto {
  buffer: Buffer;
  fileName?: string;
  mimeType?: string;
}

interface LineItem {
  description: string;
  quantity?: number;
  unit?: string;
  unitPrice?: number;
  total?: number;
  price?: number;
}

export interface QuotePdfData {
  customerTerms?: CustomerTermsSnapshot | null;
  companyId?: number | null;
  estimateNumber: string;
  date: string;
  clientName: string;
  clientEmail?: string;
  clientPhone?: string;
  clientAddress?: string;
  projectManagerName?: string;
  projectManagerPhone?: string;
  permitNeeded?: boolean;
  governmentContract?: boolean;
  solicitationNumber?: string;
  commercial?: boolean;
  scopeOfWork?: string;
  lineItems: LineItem[];
  subtotal: number;
  taxRate: number;
  taxAmount: number;
  total: number;
  depositScheduling?: number;
  depositCommencement?: number;
  depositCompletion?: number;
  additionalNotes?: string;
  clientSignature?: string;
  contractorSignature?: string;
  clientSignedAt?: string;
  contractorSignedAt?: string;
  photos?: QuotePdfPhoto[];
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

const PAGE_MARGIN = 50;
const FOOTER_RESERVE = 36;

function dataUrlToBuffer(dataUrl: string | undefined): Buffer | null {
  if (!dataUrl) return null;
  const m = dataUrl.match(/^data:image\/[a-zA-Z+]+;base64,(.+)$/);
  if (!m) return null;
  try {
    return Buffer.from(m[1], "base64");
  } catch {
    return null;
  }
}

function formatLongDate(input: string): string {
  if (!input) return "";
  // Accept "YYYY-MM-DD" or full ISO
  const isoLike = input.length === 10 ? `${input}T12:00:00` : input;
  const d = new Date(isoLike);
  if (isNaN(d.getTime())) return input;
  return d.toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric" });
}

function formatSignedAt(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit",
  });
}

async function normalizePhotos(photos: QuotePdfPhoto[] | undefined): Promise<Buffer[]> {
  if (!photos || photos.length === 0) return [];
  const out: Buffer[] = [];
  for (const photo of photos) {
    try {
      // Normalize all images to JPEG (PDFKit only supports JPEG/PNG natively).
      // Resize to a sane max so PDF stays small and embedding is fast.
      const jpeg = await sharp(photo.buffer, { failOn: "none" })
        .rotate()
        .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 80, mozjpeg: true })
        .toBuffer();
      out.push(jpeg);
    } catch (err) {
      console.warn(`[Quote PDF] Skipping unreadable photo${photo.fileName ? ` ${photo.fileName}` : ""}:`, err);
    }
  }
  return out;
}

export async function generateQuotePdf(data: QuotePdfData): Promise<Buffer> {
  const normalizedPhotos = await normalizePhotos(data.photos);
  const logo = await getCompanyLogo(data.companyId ?? null);
  const logoBuf: Buffer | null = logo.buffer.length > 0 ? logo.buffer : null;
  const identity = await getCompanyIdentity(data.companyId ?? null);
  const terms = data.customerTerms ?? snapshotCustomerTerms(identity.shortName);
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

    // Helpers ----------------------------------------------------------------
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
    // PAGE 1 — Header, Bill To, Scope of Work, Contacts
    // ====================================================================

    // Header (logo + company on left, RCC# on right)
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

    // Right-aligned RCC #
    doc.font("Helvetica-Bold").fontSize(16).fillColor(MAROON)
      .text(`RCC #${data.estimateNumber}`, left, headerTop, { width: contentW, align: "right" });

    // Divider under header
    const headerEndY = Math.max(yLeft, headerTop + 90) + 10;
    doc.moveTo(left, headerEndY).lineTo(right, headerEndY)
      .strokeColor(BORDER).lineWidth(1).stroke();
    doc.y = headerEndY + 18;

    // Bill To + Date row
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

    const dateStr = formatLongDate(data.date);
    let rightY = billTopY;
    if (dateStr) {
      doc.font("Helvetica").fontSize(10).fillColor(TEXT)
        .text(dateStr, left, billTopY, { width: contentW, align: "right" });
      rightY = doc.y;
    }

    // Government contracts carry a solicitation number — important
    // procurement info, shown prominently under the quote date.
    const solicitation = (data.solicitationNumber || "").trim();
    if (data.governmentContract && solicitation) {
      doc.font("Helvetica-Bold").fontSize(8).fillColor(MUTED)
        .text("GOVERNMENT CONTRACT", left, rightY + 8, { width: contentW, align: "right", characterSpacing: 1 });
      doc.font("Helvetica-Bold").fontSize(11).fillColor(DARK)
        .text(`Solicitation No. ${solicitation}`, left, doc.y + 2, { width: contentW, align: "right" });
      rightY = doc.y;
    }

    doc.y = Math.max(billY, rightY, billTopY + 50) + 16;

    // Scope of Work
    sectionHeading("Scope of Work");
    if (data.scopeOfWork && data.scopeOfWork.trim()) {
      para(data.scopeOfWork, { lineGap: 4 });
    } else {
      para("—", { color: MUTED });
    }
    doc.y = doc.y + 12;

    // Contacts
    if (data.projectManagerName) {
      ensureSpace(20);
      doc.font("Helvetica-Bold").fontSize(10).fillColor(DARK)
        .text("CONTACTS: ", left, doc.y, { continued: true });
      const contactLine = `${data.projectManagerName}${data.projectManagerPhone ? `, ${data.projectManagerPhone}` : ""}`;
      doc.font("Helvetica").fillColor(TEXT).text(contactLine);
    }

    // ====================================================================
    // PROJECT PHOTOS — 2-up grid, paginated
    // ====================================================================
    if (normalizedPhotos.length > 0) {
      doc.addPage();
      doc.y = PAGE_MARGIN;
      sectionHeading("Project Photos");

      const gap = 16;
      const cellW = (contentW - gap) / 2;
      const cellH = 230; // ~3.2 inches per row of photos
      let cursorY = doc.y;
      let col = 0;

      for (const buf of normalizedPhotos) {
        // If the next cell would overflow, move to a new page (and start a new row).
        if (cursorY + cellH > pageBottom()) {
          doc.addPage();
          doc.y = PAGE_MARGIN;
          sectionHeading("Project Photos (cont.)");
          cursorY = doc.y;
          col = 0;
        }
        const x = col === 0 ? left : left + cellW + gap;
        // Light border around each photo cell
        doc.save();
        doc.roundedRect(x, cursorY, cellW, cellH, 6).strokeColor(BORDER).lineWidth(0.5).stroke();
        doc.restore();
        try {
          doc.image(buf, x + 4, cursorY + 4, {
            fit: [cellW - 8, cellH - 8],
            align: "center",
            valign: "center",
          });
        } catch (err) {
          console.warn("[Quote PDF] Failed to embed photo:", err);
        }
        if (col === 0) {
          col = 1;
        } else {
          col = 0;
          cursorY += cellH + gap;
        }
      }
      // Advance doc.y past the last (possibly half-filled) row
      if (col === 1) cursorY += cellH + gap;
      doc.y = cursorY;
    }

    // ====================================================================
    // PAGE 2 — Pricing, Deposits, Notes, Payment Policy
    // ====================================================================
    doc.addPage();
    doc.y = PAGE_MARGIN;

    sectionHeading("Pricing");

    const priceColW = 110;
    const descColW = contentW - priceColW;
    const items = data.lineItems || [];
    // Table
    const tableTop = doc.y;
    let ty = tableTop;
    doc.strokeColor(BORDER).lineWidth(1).rect(left, ty, contentW, 0); // placeholder
    for (const item of items) {
      const desc = item.description || "—";
      const price = Number(item.total ?? item.unitPrice ?? item.price ?? 0);
      const descH = doc.heightOfString(desc, { width: descColW - 24 });
      const rowH = Math.max(descH + 14, 26);

      if (ty + rowH > pageBottom()) {
        doc.addPage();
        doc.y = PAGE_MARGIN;
        sectionHeading("Pricing (cont.)");
        ty = doc.y;
      }

      doc.font("Helvetica").fontSize(10).fillColor(DARK)
        .text(desc, left + 12, ty + 7, { width: descColW - 24 });
      doc.text(fmt(price), left + descColW, ty + 7, { width: priceColW - 12, align: "right" });
      ty += rowH;
      doc.strokeColor(BORDER).lineWidth(0.5).moveTo(left, ty).lineTo(right, ty).stroke();
    }
    // Total row
    const totalH = 30;
    if (ty + totalH > pageBottom()) {
      doc.addPage();
      doc.y = PAGE_MARGIN;
      ty = doc.y;
    }
    doc.save();
    doc.rect(left, ty, contentW, totalH).fill(BG_LIGHT);
    doc.restore();
    doc.font("Helvetica-Bold").fontSize(13).fillColor(DARK)
      .text("Total", left + 12, ty + 9, { width: descColW - 24 });
    doc.text(fmt(data.total), left + descColW, ty + 9, { width: priceColW - 12, align: "right" });
    ty += totalH;
    // Outer border around full table
    doc.strokeColor(BORDER).lineWidth(1).rect(left, tableTop, contentW, ty - tableTop).stroke();
    doc.y = ty + 24;

    // Deposits (matching on-screen Scheduling/Commencement Of Work/Completion list)
    sectionHeading("Deposits");
    const sched = data.depositScheduling ?? 25;
    const start = data.depositCommencement ?? 50;
    const comp = data.depositCompletion ?? 25;
    const depositRows: { label: string; pct: number }[] = [
      { label: "Scheduling", pct: sched },
      { label: "Commencement Of Work", pct: start },
      { label: "Completion", pct: comp },
    ];
    const depTop = doc.y;
    let dy = depTop;
    const rowH = 30;
    for (let i = 0; i < depositRows.length; i++) {
      const r = depositRows[i];
      doc.font("Helvetica").fontSize(11).fillColor(DARK)
        .text(r.label, left + 14, dy + 9, { width: contentW - 120 });
      doc.font("Helvetica-Bold").fontSize(11).fillColor(DARK)
        .text(`${r.pct}%`, left, dy + 9, { width: contentW - 14, align: "right" });
      dy += rowH;
      if (i < depositRows.length - 1) {
        doc.strokeColor(BORDER).lineWidth(0.5).moveTo(left + 8, dy).lineTo(right - 8, dy).stroke();
      }
    }
    doc.strokeColor(BORDER).lineWidth(1).rect(left, depTop, contentW, dy - depTop).stroke();
    doc.y = dy + 20;

    // Additional notes (gray box)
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

    // The deposit table is authoritative; omit the three fixed default-schedule
    // paragraphs so custom percentages never contradict the saved quote.
    for (const p of terms.payment.slice(3)) {
      ensureSpace(24);
      doc.font("Helvetica").fontSize(9).fillColor(MUTED)
        .text(p, left, doc.y, { width: contentW, lineGap: 3 });
      doc.y = doc.y + 6;
    }

    // ====================================================================
    // PAGE 3 — Terms & Conditions, Waterproof, Damages
    // ====================================================================
    doc.addPage();
    doc.y = PAGE_MARGIN;

    sectionHeading("Terms & Conditions");
    for (const term of terms.legal) {
      ensureSpace(40);
      doc.font("Helvetica").fontSize(10).fillColor(TEXT)
        .text(formatCustomerTerm(term, terms.companyName), left, doc.y, {
          width: contentW,
          lineGap: 5,
          align: "justify",
        });
      doc.y = doc.y + 10;
    }

    doc.y = doc.y + 6;
    sectionHeading("Waterproof Sealing");
    para(formatCustomerTerm(terms.waterproofing, terms.companyName), {
      size: 9,
      color: MUTED,
      lineGap: 4,
    });

    doc.y = doc.y + 10;
    sectionHeading("Damages & Liability");
    para(formatCustomerTerm(terms.damages, terms.companyName), {
      size: 9,
      color: MUTED,
      lineGap: 4,
    });

    // ====================================================================
    // PAGE 4 — Message To Our Clients + Signatures
    // ====================================================================
    doc.addPage();
    doc.y = PAGE_MARGIN;

    // Message box (maroon-tinted)
    const msgPadding = 20;
    const headingH = 24;
    const msgText = identity.isRcc
      ? "Thank you for choosing RCC for your Masonry-Concrete-Asphalt needs. We are committed to delivering high quality reliable solutions that meet requirements and exceed your expectations."
      : `Thank you for choosing ${identity.name} for your masonry and concrete needs. We are committed to delivering high quality reliable solutions that meet requirements and exceed your expectations.`;
    const msgTextH = doc.heightOfString(msgText, { width: contentW - msgPadding * 2, lineGap: 4 });
    const msgBoxTop = doc.y;
    const msgBoxH = msgPadding + headingH + msgTextH + msgPadding;
    doc.save();
    doc.roundedRect(left, msgBoxTop, contentW, msgBoxH, 12).fill(MAROON_TINT);
    doc.restore();
    doc.font("Helvetica-Bold").fontSize(13).fillColor(MAROON)
      .text("Message To Our Clients", left, msgBoxTop + msgPadding, { width: contentW, align: "center" });
    doc.font("Helvetica").fontSize(10).fillColor(TEXT)
      .text(msgText, left + msgPadding, msgBoxTop + msgPadding + headingH, {
        width: contentW - msgPadding * 2, lineGap: 4, align: "center",
      });

    const sigSectionTop = msgBoxTop + msgBoxH + 40;
    doc.y = sigSectionTop;

    // Signature blocks (two columns)
    const sigGap = 24;
    const sigW = (contentW - sigGap) / 2;
    const sigBoxH = 110;
    const sigImgH = 70;

    const drawSigBlock = (x: number, label: string, sig: string | undefined, signedAt: string | undefined) => {
      doc.font("Helvetica-Bold").fontSize(10).fillColor(DARK)
        .text(label, x, sigSectionTop, { width: sigW });
      const boxY = sigSectionTop + 18;
      doc.save();
      doc.roundedRect(x, boxY, sigW, sigBoxH, 8).strokeColor(BORDER).lineWidth(1).stroke();
      doc.restore();

      const sigBuf = dataUrlToBuffer(sig);
      if (sigBuf) {
        try {
          doc.image(sigBuf, x + 12, boxY + 10, { fit: [sigW - 24, sigImgH], align: "center", valign: "center" });
        } catch {
          // ignore decode errors
        }
      } else if (sig && sig.trim()) {
        // Legacy typed signature stored as a raw name string (not a data URL).
        doc.font("Helvetica-Oblique").fontSize(22).fillColor(DARK)
          .text(sig.trim(), x + 12, boxY + sigImgH / 2 - 6, { width: sigW - 24, align: "center" });
      } else {
        doc.font("Helvetica-Oblique").fontSize(9).fillColor(MUTED)
          .text("(Awaiting signature)", x, boxY + sigImgH / 2 + 8, { width: sigW, align: "center" });
      }
      // Baseline line
      doc.strokeColor(BORDER).lineWidth(0.5)
        .moveTo(x + 16, boxY + sigBoxH - 22).lineTo(x + sigW - 16, boxY + sigBoxH - 22).stroke();
      doc.font("Helvetica").fontSize(8).fillColor(MUTED)
        .text(label.replace(/'s.*$/, ""), x + 16, boxY + sigBoxH - 18, { width: sigW - 32 });

      if (signedAt) {
        const stamp = formatSignedAt(signedAt);
        if (stamp) {
          doc.font("Helvetica").fontSize(8).fillColor(MUTED)
            .text(`Signed: ${stamp}`, x, boxY + sigBoxH + 6, { width: sigW });
        }
      }
    };

    drawSigBlock(left, "Client's Signature", data.clientSignature, data.clientSignedAt);
    drawSigBlock(left + sigW + sigGap, "Contractor's Signature", data.contractorSignature, data.contractorSignedAt);

    // ====================================================================
    // PAGE 5 — Review CTA, Partners, Thank You
    // ====================================================================
    doc.addPage();
    doc.y = PAGE_MARGIN;

    if (identity.website) {
      doc.font("Helvetica").fontSize(10).fillColor(TEXT)
        .text(
          `Check out our website to see our current and previous project gallery. We offer a variety of services to our clients and in addition to being on the ${identity.shortName} team, we offer free maintenance to all previous clients.`,
          left, doc.y, { width: contentW, align: "center", lineGap: 4 }
        );
      doc.y = doc.y + 10;
      doc.font("Helvetica").fontSize(10).fillColor(MUTED)
        .text("Our Website — ", left, doc.y, { width: contentW, align: "center", continued: true });
      doc.fillColor(MAROON).font("Helvetica-Bold").text(identity.website);
      doc.y = doc.y + 14;
    }

    // Five stars
    doc.font("Helvetica").fontSize(22).fillColor("#F5B301")
      .text("★ ★ ★ ★ ★", left, doc.y, { width: contentW, align: "center" });
    doc.y = doc.y + 18;

    doc.font("Helvetica-Bold").fontSize(15).fillColor(DARK)
      .text("Like Our Work?", left, doc.y, { width: contentW, align: "center" });
    doc.y = doc.y + 6;
    doc.font("Helvetica").fontSize(10).fillColor(TEXT)
      .text("Leave us a review and receive a special thank-you discount!", left, doc.y, { width: contentW, align: "center" });
    doc.y = doc.y + 16;

    // Discount box (centered, max width)
    const discBoxW = Math.min(360, contentW);
    const discBoxX = left + (contentW - discBoxW) / 2;
    const discBoxY = doc.y;
    const discBoxH = 110;
    doc.save();
    doc.roundedRect(discBoxX, discBoxY, discBoxW, discBoxH, 12).fill(BG_LIGHT);
    doc.restore();
    doc.font("Helvetica-Bold").fontSize(10).fillColor(MAROON)
      .text("HOW TO CLAIM YOUR DISCOUNT", discBoxX, discBoxY + 14, { width: discBoxW, align: "center", characterSpacing: 1 });
    doc.font("Helvetica").fontSize(10).fillColor(TEXT);
    const steps = [
      "1.  Leave us a review on Google",
      `2.  Show your review to your ${identity.shortName} crew member`,
      "3.  Receive $50.00 off your current project — done!",
    ];
    let sy = discBoxY + 38;
    for (const s of steps) {
      doc.text(s, discBoxX + 32, sy, { width: discBoxW - 32 });
      sy = doc.y + 4;
    }
    doc.y = discBoxY + discBoxH + 26;

    // Partner companies — an RCC-specific referral network; other
    // companies have no partner block.
    if (identity.isRcc) {
      doc.font("Helvetica-Bold").fontSize(13).fillColor(DARK)
        .text("Our Partner Companies", left, doc.y, { width: contentW, align: "center" });
      doc.y = doc.y + 4;
      doc.font("Helvetica").fontSize(9).fillColor(MUTED)
        .text("Mention you're an RCC client to receive a discount.", left, doc.y, { width: contentW, align: "center" });
      doc.y = doc.y + 16;

      type Partner = { name: string; lines: string[]; phone: string };
      const partners: Partner[] = [
        { name: "UNO Cleaners", lines: ["Pick Up & Drop Off • Dry Cleaning", "28932 Lakemoor, IL"], phone: "224-426-7843" },
        { name: "Lakemoor Plumbing", lines: ["Plumbing & HVAC"], phone: "847-309-0951" },
        { name: "Mag Handyman Services", lines: ["Handyman Services"], phone: "224-542-8203" },
      ];
      const pGap = 14;
      const pW = (contentW - pGap * 2) / 3;
      const pH = 100;
      const pTop = doc.y;
      partners.forEach((p, i) => {
        const x = left + i * (pW + pGap);
        doc.save();
        doc.roundedRect(x, pTop, pW, pH, 10).fill(BG_LIGHT);
        doc.restore();
        doc.font("Helvetica-Bold").fontSize(10).fillColor(DARK)
          .text(p.name, x + 8, pTop + 14, { width: pW - 16, align: "center" });
        let ly = doc.y + 6;
        doc.font("Helvetica").fontSize(8).fillColor(MUTED);
        for (const line of p.lines) {
          doc.text(line, x + 8, ly, { width: pW - 16, align: "center" });
          ly = doc.y + 1;
        }
        ly += 4;
        doc.font("Helvetica-Bold").fontSize(9).fillColor(TEXT)
          .text(p.phone, x + 8, ly, { width: pW - 16, align: "center" });
      });
      doc.y = pTop + pH + 30;
    } else {
      doc.y = doc.y + 10;
    }

    // Thank you
    doc.font("Helvetica-Bold").fontSize(16).fillColor(MAROON)
      .text(`Thank you for choosing ${identity.shortName}.`, left, doc.y, { width: contentW, align: "center" });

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
