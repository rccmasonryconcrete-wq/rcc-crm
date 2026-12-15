import PDFDocument from "pdfkit";
import type { MarketingCampaign, MarketingItem } from "@workspace/db";

// Renders a full campaign package (prospects, cold emails, social posts)
// into a single PDF for archiving to the "RCC Marketing Campaigns" Drive
// folder. Named "Marketing Campaign [N] - [YYYY-MM-DD].pdf".

const INK = "#1f2937";
const MUTED = "#6b7280";
const ACCENT = "#b45309";

export function buildCampaignPdf(
  campaign: MarketingCampaign,
  items: MarketingItem[],
  companyName: string,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "LETTER", margin: 54 });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const emails = items.filter((i) => i.kind === "email");
    const posts = items.filter((i) => i.kind === "social");

    doc
      .fillColor(ACCENT)
      .font("Helvetica-Bold")
      .fontSize(20)
      .text(`Marketing Campaign ${campaign.campaignNumber}`, { align: "left" });
    doc
      .fillColor(MUTED)
      .font("Helvetica")
      .fontSize(11)
      .text(`${companyName} — ${campaign.runDate}`)
      .moveDown(1);

    const section = (title: string) => {
      if (doc.y > 660) doc.addPage();
      doc.fillColor(ACCENT).font("Helvetica-Bold").fontSize(14).text(title).moveDown(0.4);
    };
    const label = (name: string, value: string | null | undefined) => {
      if (!value) return;
      doc
        .fillColor(MUTED)
        .font("Helvetica-Bold")
        .fontSize(9)
        .text(name.toUpperCase(), { continued: true })
        .font("Helvetica")
        .fillColor(INK)
        .fontSize(10)
        .text(`  ${value}`);
    };
    const bodyText = (value: string) => {
      doc.moveDown(0.2).fillColor(INK).font("Helvetica").fontSize(10).text(value).moveDown(0.6);
    };
    const statusLine = (item: MarketingItem) => {
      const s = item.status.toUpperCase();
      label("Status", item.errorMessage ? `${s} — ${item.errorMessage}` : s);
    };

    section("Prospects & Cold Emails");
    emails.forEach((item, idx) => {
      if (doc.y > 560) doc.addPage();
      doc
        .fillColor(INK)
        .font("Helvetica-Bold")
        .fontSize(12)
        .text(`${idx + 1}. ${item.prospectCompany ?? "Prospect"}`)
        .moveDown(0.2);
      label("Contact", item.prospectContact);
      label("Location", item.prospectLocation);
      label("Email", item.prospectEmail ?? "(no email found)");
      label("About", item.prospectDescription);
      if (item.lowConfidence) label("Note", "Low-confidence prospect — verify before contacting");
      label("Angle", item.angle);
      label("Subject", item.subject);
      statusLine(item);
      bodyText(item.content);
    });

    section("Social Media Posts");
    posts.forEach((item) => {
      if (doc.y > 560) doc.addPage();
      doc
        .fillColor(INK)
        .font("Helvetica-Bold")
        .fontSize(12)
        .text((item.platform ?? "post").replace(/^./, (c) => c.toUpperCase()))
        .moveDown(0.2);
      label("Angle", item.angle);
      statusLine(item);
      bodyText(item.content);
      const tags = (item.hashtags ?? []).map((h) => `#${h}`).join(" ");
      if (tags) {
        doc.fillColor(MUTED).font("Helvetica").fontSize(9).text(tags).moveDown(0.6);
      }
    });

    doc.end();
  });
}
