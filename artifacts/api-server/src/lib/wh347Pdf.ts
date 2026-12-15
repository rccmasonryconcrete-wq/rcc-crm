import PDFDocument from "pdfkit";
import type { Wh347Report, Wh347Row } from "./certifiedPayroll";

// WH-347 certified payroll PDF: page 1 is the landscape report grid in the
// federal form's column layout (name, classification, day-by-day O/S hours,
// total, rate, gross this project / all projects, itemized deductions, net);
// page 2 is the WH-348 Statement of Compliance with the fringe 4(a)/4(b)/4(c)
// section pre-filled from company settings, ready for signature.

export interface Wh347PdfData {
  contractorName: string;
  contractorAddress: string;
  payrollNumber: number;
  projectName: string;
  contractNumber: string;
  awardingAgency: string;
  projectLocation: string;
  report: Wh347Report;
  warnings: { code: string; workerName: string; detail?: string }[];
  fringe: {
    paidToFunds: boolean;
    paidInCash: boolean;
    exceptions: string;
    remarks: string;
  };
  signerName?: string;
  signerTitle?: string;
}

const BORDER = "#9ca3af";
const DARK = "#111827";
const MUTED = "#6b7280";
const HEADER_BG = "#f3f4f6";

const money = (v: number) =>
  new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);

const hrs = (v: number) => (v === 0 ? "" : v % 1 === 0 ? String(v) : v.toFixed(2).replace(/0$/, ""));

function dayDates(weekEnding: string): string[] {
  // Column dates Sunday..Saturday, weekEnding is the Saturday.
  const out: string[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(`${weekEnding}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - i);
    out.push(`${d.getUTCMonth() + 1}/${d.getUTCDate()}`);
  }
  return out;
}

function formatLongDate(input: string): string {
  const d = new Date(`${input}T12:00:00`);
  if (isNaN(d.getTime())) return input;
  return d.toLocaleDateString("en-US", { day: "numeric", month: "long", year: "numeric" });
}

export async function generateWh347Pdf(data: Wh347PdfData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const doc = new PDFDocument({ size: "LETTER", layout: "landscape", margin: 28, bufferPages: true });
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    drawReportPage(doc, data);
    doc.addPage({ size: "LETTER", layout: "portrait", margin: 50 });
    drawCompliancePage(doc, data);

    // Footers last, once the true page count is known (long worker lists
    // overflow onto extra report pages).
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const isLast = i === range.start + range.count - 1;
      drawFooter(
        doc,
        `WH-347 Certified Payroll${isLast ? " — Statement of Compliance (WH-348 language)" : ""} — page ${i + 1} of ${range.count}`,
      );
    }

    doc.end();
  });
}

const DAY_LABELS = ["S", "M", "T", "W", "T", "F", "S"];

// Column widths for the 756pt-wide landscape content area.
// Column widths for the WH-347 grid. Exported for the layout regression
// test. The sum MUST fit the landscape Letter content width: 792pt page
// − 2×28pt margins = 736pt. Current total: 720pt.
export const COLS = {
  name: 96,
  classification: 64,
  ot: 12, // the O/S marker column
  day: 22, // x7
  totalHours: 28,
  rate: 44,
  gross: 62, // stacked this-project / all-projects
  ded: 36, // x5 (fed, ss, medicare, state, other)
  totalDed: 38,
  net: 42,
};
export const WH347_TABLE_WIDTH =
  COLS.name + COLS.classification + COLS.ot + COLS.day * 7 + COLS.totalHours +
  COLS.rate + COLS.gross + COLS.ded * 5 + COLS.totalDed + COLS.net;
// Landscape Letter content width with the 28pt margins used below.
export const WH347_CONTENT_WIDTH = 792 - 28 * 2;

function drawReportPage(doc: PDFKit.PDFDocument, data: Wh347PdfData) {
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const contentW = right - left;

  doc.font("Helvetica-Bold").fontSize(13).fillColor(DARK)
    .text("U.S. Department of Labor — PAYROLL (WH-347)", left, doc.y, { width: contentW, align: "center" });
  doc.font("Helvetica").fontSize(7.5).fillColor(MUTED)
    .text("For Contractor's Optional Use — Davis-Bacon Certified Payroll", left, doc.y + 2, { width: contentW, align: "center" });
  doc.y += 8;

  // Header identity block: two bordered rows of labeled fields.
  const field = (label: string, value: string, x: number, w: number, y: number, h: number) => {
    doc.rect(x, y, w, h).strokeColor(BORDER).lineWidth(0.5).stroke();
    doc.font("Helvetica").fontSize(5.5).fillColor(MUTED).text(label.toUpperCase(), x + 3, y + 2, { width: w - 6, lineBreak: false });
    doc.font("Helvetica-Bold").fontSize(8).fillColor(DARK).text(value || "—", x + 3, y + 10, { width: w - 6, height: h - 12, ellipsis: true });
  };
  const rowH = 24;
  let y = doc.y;
  field("Name of Contractor", data.contractorName, left, contentW * 0.42, y, rowH);
  field("Address", data.contractorAddress, left + contentW * 0.42, contentW * 0.34, y, rowH);
  field("Payroll No.", String(data.payrollNumber), left + contentW * 0.76, contentW * 0.1, y, rowH);
  field("For Week Ending", formatLongDate(data.report.weekEnding), left + contentW * 0.86, contentW * 0.14, y, rowH);
  y += rowH;
  field("Project and Location", [data.projectName, data.projectLocation].filter(Boolean).join(" — "), left, contentW * 0.42, y, rowH);
  field("Project or Contract No.", data.contractNumber, left + contentW * 0.42, contentW * 0.24, y, rowH);
  field("Awarding Agency", data.awardingAgency, left + contentW * 0.66, contentW * 0.34, y, rowH);
  y += rowH + 6;

  // Table header.
  const dates = dayDates(data.report.weekEnding);
  const colX: number[] = [];
  let x = left;
  const push = (w: number) => { colX.push(x); x += w; };
  push(COLS.name); push(COLS.classification); push(COLS.ot);
  for (let i = 0; i < 7; i++) push(COLS.day);
  push(COLS.totalHours); push(COLS.rate); push(COLS.gross);
  for (let i = 0; i < 5; i++) push(COLS.ded);
  push(COLS.totalDed); push(COLS.net);
  const tableRight = x;

  const headH = 30;
  // Redrawable table header — repeated at the top of every overflow page so
  // long worker lists stay readable.
  const drawTableHeader = (yy: number): number => {
    doc.rect(left, yy, tableRight - left, headH).fillColor(HEADER_BG).fill();
    doc.fillColor(DARK).font("Helvetica-Bold").fontSize(5.5);
    const head = (i: number, w: number, label: string) =>
      doc.text(label.toUpperCase(), colX[i] + 1, yy + 3, { width: w - 2, align: "center" });
    head(0, COLS.name, "Name and individual identifying number of worker");
    head(1, COLS.classification, "Work classification");
    head(2, COLS.ot, "OT or ST");
    for (let i = 0; i < 7; i++) {
      doc.text(`${DAY_LABELS[i]}\n${dates[i]}`, colX[3 + i] + 1, yy + 3, { width: COLS.day - 2, align: "center" });
    }
    head(10, COLS.totalHours, "Total hours");
    head(11, COLS.rate, "Rate of pay");
    head(12, COLS.gross, "Gross: this project / all projects");
    const dedLabels = ["Federal tax", "Social Security", "Medicare", "State tax", "Other"];
    dedLabels.forEach((l, i) => head(13 + i, COLS.ded, l));
    head(18, COLS.totalDed, "Total deductions");
    head(19, COLS.net, "Net wages paid for week");
    doc.rect(left, yy, tableRight - left, headH).strokeColor(BORDER).lineWidth(0.5).stroke();
    return yy + headH;
  };
  y = drawTableHeader(y);

  // Worker rows: each row is two half-rows (O = overtime, S = straight).
  const halfH = 13;
  for (const row of data.report.rows) {
    const fullH = halfH * 2;
    if (y + fullH > doc.page.height - 60) {
      doc.addPage({ size: "LETTER", layout: "landscape", margin: 28 });
      y = drawTableHeader(doc.page.margins.top);
    }
    drawWorkerRow(doc, row, colX, y, halfH);
    y += fullH;
  }

  // Totals strip.
  doc.font("Helvetica-Bold").fontSize(7).fillColor(DARK)
    .text(
      `Total gross earned on this project: $${money(data.report.totalGrossThisProject)}`,
      left, y + 6, { width: tableRight - left, align: "right" },
    );
  y += 22;

  if (data.warnings.length > 0) {
    doc.font("Helvetica-Bold").fontSize(7).fillColor("#b45309").text("Incomplete data warnings:", left, y);
    doc.font("Helvetica").fontSize(6.5).fillColor("#b45309");
    for (const w of data.warnings.slice(0, 8)) {
      doc.text(`• ${w.workerName}: ${warningLabel(w.code)}${w.detail ? ` (${w.detail})` : ""}`, left + 6, doc.y + 1);
    }
  }
}

function drawWorkerRow(doc: PDFKit.PDFDocument, row: Wh347Row, colX: number[], y: number, halfH: number) {
  const fullH = halfH * 2;
  const cellText = (text: string, i: number, w: number, yy: number, h: number, opts: { align?: "center" | "left" | "right"; bold?: boolean } = {}) => {
    doc.font(opts.bold ? "Helvetica-Bold" : "Helvetica").fontSize(6.5).fillColor(DARK)
      .text(text, colX[i] + 2, yy + (h - 7) / 2, { width: w - 4, align: opts.align ?? "center", lineBreak: false });
  };
  // Full-height cells.
  const full = (i: number, w: number) => doc.rect(colX[i], y, w, fullH).strokeColor(BORDER).lineWidth(0.5).stroke();
  full(0, COLS.name); full(1, COLS.classification);
  // Name on the top half, the individual identifying number (last four,
  // masked) on the bottom half — the WH-347 "name and individual
  // identifying number of worker" cell.
  cellText(row.workerName, 0, COLS.name, y, halfH, { align: "left", bold: true });
  cellText(row.workerIdLast4 ? `XXX-XX-${row.workerIdLast4}` : "ID MISSING", 0, COLS.name, y + halfH, halfH, { align: "left" });
  cellText(row.classification ?? "MISSING", 1, COLS.classification, y, fullH);

  // Half-height cells: top = O (overtime), bottom = S (straight).
  const half = (i: number, w: number, top: string, bottom: string) => {
    doc.rect(colX[i], y, w, halfH).strokeColor(BORDER).lineWidth(0.5).stroke();
    doc.rect(colX[i], y + halfH, w, halfH).strokeColor(BORDER).lineWidth(0.5).stroke();
    cellText(top, i, w, y, halfH);
    cellText(bottom, i, w, y + halfH, halfH);
  };
  half(2, COLS.ot, "O", "S");
  for (let d = 0; d < 7; d++) {
    half(3 + d, COLS.day, hrs(row.dailyOvertime[d] ?? 0), hrs(row.dailyStraight[d] ?? 0));
  }
  half(10, COLS.totalHours, hrs(row.overtimeHours), hrs(row.straightHours));
  half(11, COLS.rate, row.overtimeHours > 0 ? money(row.overtimeRate) : "", money(row.straightRate));
  // Per-worker weekly amounts are null on continuation rows (multi-
  // classification workers) — leave those cells blank so nothing is
  // double-counted on the form.
  half(12, COLS.gross, `$${money(row.grossThisProject)}`, row.grossAllProjects === null ? "" : `$${money(row.grossAllProjects)}`);

  const d = row.deductions;
  const ded = d ? [d.federal, d.socialSecurity, d.medicare, d.state, d.other] : [null, null, null, null, null];
  ded.forEach((amount, i) => {
    doc.rect(colX[13 + i], y, COLS.ded, fullH).strokeColor(BORDER).lineWidth(0.5).stroke();
    if (amount !== null) cellText(money(amount), 13 + i, COLS.ded, y, fullH);
  });
  full(18, COLS.totalDed); full(19, COLS.net);
  if (d) cellText(money(d.total), 18, COLS.totalDed, y, fullH);
  if (row.netWages !== null) cellText(`$${money(row.netWages)}`, 19, COLS.net, y, fullH, { bold: true });
}

function warningLabel(code: string): string {
  switch (code) {
    case "missing_classification": return "no work classification assigned";
    case "unknown_classification": return "classification has no prevailing rate on this project";
    case "week_not_approved": return "timesheet week is not approved";
    case "rate_below_prevailing": return "paid rate is below the prevailing base wage";
    case "no_published_payroll_run": return "no published payroll run covers this week";
    case "missing_worker_id": return "no identifying number (SSN last four) on file";
    default: return code;
  }
}

function drawCompliancePage(doc: PDFKit.PDFDocument, data: Wh347PdfData) {
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const contentW = right - left;

  doc.font("Helvetica-Bold").fontSize(13).fillColor(DARK)
    .text("STATEMENT OF COMPLIANCE", left, doc.y, { width: contentW, align: "center" });
  doc.moveDown(0.8);

  const signer = data.signerName || "____________________________";
  const title = data.signerTitle || "____________________________";
  doc.font("Helvetica").fontSize(9).fillColor(DARK).text(
    `Date: ${formatLongDate(data.report.weekEnding)}\n\n` +
    `I, ${signer}, ${title}, do hereby state:\n\n` +
    `(1) That I pay or supervise the payment of the persons employed by ${data.contractorName} on the ` +
    `${data.projectName || "project"}; that during the payroll period commencing on ${formatLongDate(data.report.weekStart)} ` +
    `and ending ${formatLongDate(data.report.weekEnding)}, all persons employed on said project have been paid the full weekly wages earned, ` +
    `that no rebates have been or will be made either directly or indirectly to or on behalf of said contractor from the full weekly wages earned by any person, ` +
    `and that no deductions have been made either directly or indirectly from the full wages earned by any person, other than permissible deductions as defined in ` +
    `Regulations, Part 3 (29 C.F.R. Subtitle A), issued by the Secretary of Labor under the Copeland Act, as amended.\n\n` +
    `(2) That any payrolls otherwise under this contract required to be submitted for the above period are correct and complete; that the wage rates for laborers or mechanics ` +
    `contained therein are not less than the applicable wage rates contained in any wage determination incorporated into the contract; that the classifications set forth therein for ` +
    `each laborer or mechanic conform with the work he performed.\n\n` +
    `(3) That any apprentices employed in the above period are duly registered in a bona fide apprenticeship program registered with a State apprenticeship agency recognized by the ` +
    `Bureau of Apprenticeship and Training, United States Department of Labor, or if no such recognized agency exists in a State, are registered with the Bureau of Apprenticeship and ` +
    `Training, United States Department of Labor.\n\n(4) That:`,
    left, doc.y, { width: contentW, align: "justify", lineGap: 1.5 },
  );
  doc.moveDown(0.6);

  const checkbox = (checked: boolean, label: string, body: string) => {
    const yy = doc.y;
    doc.rect(left + 8, yy + 1, 9, 9).strokeColor(DARK).lineWidth(1).stroke();
    if (checked) {
      doc.font("Helvetica-Bold").fontSize(9).fillColor(DARK).text("X", left + 10, yy + 1.5, { lineBreak: false });
    }
    doc.font("Helvetica-Bold").fontSize(9).fillColor(DARK).text(label, left + 24, yy, { lineBreak: false });
    doc.font("Helvetica").fontSize(8.5).fillColor(DARK)
      .text(body, left + 24 + doc.widthOfString(label + "  "), yy, { width: contentW - 32 - doc.widthOfString(label), align: "justify" });
    doc.moveDown(0.5);
  };
  checkbox(data.fringe.paidToFunds, "(a)", "WHERE FRINGE BENEFITS ARE PAID TO APPROVED PLANS, FUNDS, OR PROGRAMS — In addition to the basic hourly wage rates paid to each laborer or mechanic listed in the above referenced payroll, payments of fringe benefits as listed in the contract have been or will be made to appropriate programs for the benefit of such employees, except as noted in section 4(c) below.");
  checkbox(data.fringe.paidInCash, "(b)", "WHERE FRINGE BENEFITS ARE PAID IN CASH — Each laborer or mechanic listed in the above referenced payroll has been paid, as indicated on the payroll, an amount not less than the sum of the applicable basic hourly wage rate plus the amount of the required fringe benefits as listed in the contract, except as noted in section 4(c) below.");

  doc.font("Helvetica-Bold").fontSize(9).fillColor(DARK).text("(c)  EXCEPTIONS", left + 8, doc.y + 2);
  const exceptions = (data.fringe.exceptions || "").trim();
  doc.font("Helvetica").fontSize(8.5).fillColor(exceptions ? DARK : MUTED)
    .text(exceptions || "(none)", left + 24, doc.y + 2, { width: contentW - 32 });
  doc.moveDown(0.6);

  doc.font("Helvetica-Bold").fontSize(9).fillColor(DARK).text("REMARKS:", left, doc.y + 2);
  const remarks = (data.fringe.remarks || "").trim();
  doc.font("Helvetica").fontSize(8.5).fillColor(remarks ? DARK : MUTED)
    .text(remarks || "(none)", left, doc.y + 2, { width: contentW });
  doc.moveDown(1.2);

  // Signature block.
  const sigY = doc.y + 10;
  const colW = (contentW - 20) / 2;
  doc.moveTo(left, sigY + 24).lineTo(left + colW, sigY + 24).strokeColor(DARK).lineWidth(0.75).stroke();
  doc.moveTo(left + colW + 20, sigY + 24).lineTo(right, sigY + 24).strokeColor(DARK).lineWidth(0.75).stroke();
  doc.font("Helvetica").fontSize(7.5).fillColor(MUTED);
  doc.text("NAME AND TITLE", left, sigY + 28, { width: colW });
  doc.text("SIGNATURE", left + colW + 20, sigY + 28, { width: colW });
  doc.y = sigY + 44;

  doc.font("Helvetica").fontSize(7).fillColor(MUTED).text(
    "THE WILLFUL FALSIFICATION OF ANY OF THE ABOVE STATEMENTS MAY SUBJECT THE CONTRACTOR OR SUBCONTRACTOR TO CIVIL OR CRIMINAL PROSECUTION. SEE SECTION 1001 OF TITLE 18 AND SECTION 231 OF TITLE 31 OF THE UNITED STATES CODE.",
    left, doc.y + 6, { width: contentW, align: "justify" },
  );
}

// Footer sits inside the bottom margin, so zero the margin and disable
// lineBreak while drawing — otherwise pdfkit treats the write as overflow
// and auto-appends a blank page. Margin is restored afterwards.
function drawFooter(doc: PDFKit.PDFDocument, label: string) {
  const prevBottom = doc.page.margins.bottom;
  doc.page.margins.bottom = 0;
  doc.font("Helvetica").fontSize(6.5).fillColor(MUTED)
    .text(label, doc.page.margins.left, doc.page.height - 22, {
      width: doc.page.width - doc.page.margins.left - doc.page.margins.right,
      align: "center",
      lineBreak: false,
    });
  doc.page.margins.bottom = prevBottom;
}
