import { describe, it, expect } from "vitest";
import { generateWh347Pdf } from "./wh347Pdf";

describe("WH-347 table layout", () => {
  it("keeps every column within the landscape Letter content width", async () => {
    const { COLS, WH347_TABLE_WIDTH, WH347_CONTENT_WIDTH } = await import("./wh347Pdf");
    // Every column x position (cumulative width) must lie on the page.
    let x = 0;
    const widths = [
      COLS.name, COLS.classification, COLS.ot,
      ...Array(7).fill(COLS.day),
      COLS.totalHours, COLS.rate, COLS.gross,
      ...Array(5).fill(COLS.ded),
      COLS.totalDed, COLS.net,
    ];
    for (const w of widths) {
      x += w;
      expect(x).toBeLessThanOrEqual(WH347_CONTENT_WIDTH);
    }
    expect(WH347_TABLE_WIDTH).toBeLessThanOrEqual(WH347_CONTENT_WIDTH);
  });
});

describe("generateWh347Pdf", () => {
  it("renders a two-page PDF with the report grid and compliance statement", async () => {
    const buf = await generateWh347Pdf({
      contractorName: "RCC Masonry & Concrete",
      contractorAddress: "28932 IL-120 Lakemoor IL",
      payrollNumber: 3,
      projectName: "Village Hall Renovation",
      contractNumber: "DOT-2026-114",
      awardingAgency: "Village of Lakemoor",
      projectLocation: "123 Main St, Lakemoor, IL",
      report: {
        weekStart: "2026-08-02",
        weekEnding: "2026-08-08",
        totalGrossThisProject: 1425,
        rows: [{
          workerId: 11,
          workerName: "Sam Mason",
          workerIdLast4: "1234",
          classification: "Bricklayer",
          dailyStraight: [0, 9, 9, 9, 9, 4, 0],
          dailyOvertime: [0, 0, 0, 0, 0, 5, 0],
          straightHours: 40,
          overtimeHours: 5,
          totalHours: 45,
          straightRate: 30,
          overtimeRate: 45,
          prevailingBaseWage: 28,
          prevailingFringeRate: 9.5,
          grossThisProject: 1425,
          grossAllProjects: 1425,
          deductions: { federal: 142.5, state: 70.54, socialSecurity: 88.35, medicare: 20.66, other: 0, total: 322.05 },
          netWages: 1102.95,
        }],
      },
      warnings: [{ code: "week_not_approved", workerName: "Sam Mason" }],
      fringe: { paidToFunds: false, paidInCash: true, exceptions: "BRICKLAYER — vacation fund paid quarterly", remarks: "None" },
    });
    expect(buf.length).toBeGreaterThan(2000);
    expect(buf.subarray(0, 5).toString()).toBe("%PDF-");
    // Exactly the report page + the compliance page — no stray blank pages
    // from footer overflow.
    const pages = buf.toString("latin1").match(/\/Type\s*\/Page[^s]/g)?.length ?? 0;
    expect(pages).toBe(2);
    // The individual identifying number must actually render on the form.
    // Content streams are Flate-compressed, so inflate them before checking.
    const { inflateSync } = await import("node:zlib");
    const raw = buf.toString("latin1");
    let text = "";
    const re = /stream\r?\n([\s\S]*?)endstream/g;
    for (let m = re.exec(raw); m; m = re.exec(raw)) {
      try {
        text += inflateSync(Buffer.from(m[1], "latin1")).toString("latin1");
      } catch {
        text += m[1];
      }
    }
    // pdfkit encodes text as hex glyph strings (<...> TJ); decode them.
    const decoded = (text.match(/<([0-9a-fA-F]+)>/g) ?? [])
      .map((h) => Buffer.from(h.slice(1, -1), "hex").toString("latin1"))
      .join("");
    expect(decoded).toContain("XXX-XX-1234");
    expect(decoded).toContain("Sam Mason");
  }, 30000);

  it("overflows long worker lists onto extra pages with repeated headers and correct page numbers", async () => {
    const baseRow = {
      workerId: 1,
      classification: "Bricklayer",
      workerIdLast4: "0001",
      dailyStraight: [0, 8, 8, 8, 8, 8, 0],
      dailyOvertime: [0, 0, 0, 0, 0, 0, 0],
      straightHours: 40,
      overtimeHours: 0,
      totalHours: 40,
      straightRate: 30,
      overtimeRate: 45,
      prevailingBaseWage: 28,
      prevailingFringeRate: 9.5,
      grossThisProject: 1200,
      grossAllProjects: 1200,
      deductions: { federal: 120, state: 60, socialSecurity: 74.4, medicare: 17.4, other: 0, total: 271.8 },
      netWages: 928.2,
    };
    const rows = Array.from({ length: 30 }, (_, i) => ({ ...baseRow, workerId: i + 1, workerName: `Worker ${String(i + 1).padStart(2, "0")}` }));
    const buf = await generateWh347Pdf({
      contractorName: "RCC Masonry & Concrete",
      contractorAddress: "",
      payrollNumber: 1,
      projectName: "Big Project",
      contractNumber: "C-1",
      awardingAgency: "IDOT",
      projectLocation: "Lakemoor, IL",
      report: { weekStart: "2026-08-02", weekEnding: "2026-08-08", totalGrossThisProject: 36000, rows },
      warnings: [],
      fringe: { paidToFunds: false, paidInCash: true, exceptions: "", remarks: "" },
    });
    const raw = buf.toString("latin1");
    const pages = raw.match(/\/Type\s*\/Page[^s]/g)?.length ?? 0;
    // 30 double-height rows can't fit one landscape page: >2 pages total.
    expect(pages).toBeGreaterThan(2);
    const { inflateSync } = await import("node:zlib");
    let text = "";
    const re = /stream\r?\n([\s\S]*?)endstream/g;
    for (let m = re.exec(raw); m; m = re.exec(raw)) {
      try { text += inflateSync(Buffer.from(m[1], "latin1")).toString("latin1"); } catch { text += m[1]; }
    }
    const decoded = (text.match(/<([0-9a-fA-F]+)>/g) ?? [])
      .map((h) => Buffer.from(h.slice(1, -1), "hex").toString("latin1"))
      .join("");
    // Dynamic page numbering, no stale "of 2" labels.
    expect(decoded).toContain(`page ${pages} of ${pages}`);
    expect(decoded).not.toContain("of 2 ");
    // The column header is repeated on the overflow report page(s).
    const headerCount = decoded.split("WORK CLASSIFICATION").length - 1;
    expect(headerCount).toBeGreaterThan(1);
  }, 30000);
});
