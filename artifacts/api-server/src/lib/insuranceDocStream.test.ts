import { describe, it, expect } from "vitest";
import { resolveInsuranceDocHeaders } from "./insuranceDocStream";

describe("resolveInsuranceDocHeaders", () => {
  it("renders PDFs inline with the real content type", () => {
    const h = resolveInsuranceDocHeaders("application/pdf", "Liability.pdf");
    expect(h.contentType).toBe("application/pdf");
    expect(h.contentDisposition).toBe('inline; filename="Liability.pdf"');
  });

  it.each(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"])(
    "renders %s inline",
    (ct) => {
      const h = resolveInsuranceDocHeaders(ct, "cert.bin");
      expect(h.contentType).toBe(ct);
      expect(h.contentDisposition).toMatch(/^inline; /);
    },
  );

  it("forces unsafe types (e.g. SVG, HTML) to attachment + octet-stream", () => {
    const svg = resolveInsuranceDocHeaders("image/svg+xml", "evil.svg");
    expect(svg.contentType).toBe("application/octet-stream");
    expect(svg.contentDisposition).toBe('attachment; filename="evil.svg"');

    const html = resolveInsuranceDocHeaders("text/html", "evil.html");
    expect(html.contentType).toBe("application/octet-stream");
    expect(html.contentDisposition).toBe('attachment; filename="evil.html"');
  });

  it("falls back to attachment when the stored content type is empty", () => {
    const h = resolveInsuranceDocHeaders("", "doc");
    expect(h.contentType).toBe("application/octet-stream");
    expect(h.contentDisposition).toBe('attachment; filename="doc"');
  });

  it("strips CR/LF/quote/backslash from the filename and falls back when empty", () => {
    const h = resolveInsuranceDocHeaders("application/pdf", 'bad"name\r\n.pdf');
    expect(h.contentDisposition).toBe('inline; filename="badname.pdf"');

    const fallback = resolveInsuranceDocHeaders("application/pdf", "  ");
    expect(fallback.contentDisposition).toBe('inline; filename="insurance-document"');

    const nullName = resolveInsuranceDocHeaders("application/pdf", null);
    expect(nullName.contentDisposition).toBe('inline; filename="insurance-document"');
  });

  it("is case-insensitive on the stored content type", () => {
    const h = resolveInsuranceDocHeaders("Application/PDF", "x.pdf");
    expect(h.contentDisposition).toMatch(/^inline; /);
  });

  it("forces attachment when forceDownload is set, even for inline-safe types", () => {
    const h = resolveInsuranceDocHeaders("application/pdf", "Liability.pdf", { forceDownload: true });
    // Real content type preserved so the saved file opens normally.
    expect(h.contentType).toBe("application/pdf");
    expect(h.contentDisposition).toBe('attachment; filename="Liability.pdf"');

    const png = resolveInsuranceDocHeaders("image/png", "cert.png", { forceDownload: true });
    expect(png.contentType).toBe("image/png");
    expect(png.contentDisposition).toMatch(/^attachment; /);
  });

  it("keeps unsafe types as octet-stream when forceDownload is set", () => {
    const h = resolveInsuranceDocHeaders("image/svg+xml", "evil.svg", { forceDownload: true });
    expect(h.contentType).toBe("application/octet-stream");
    expect(h.contentDisposition).toBe('attachment; filename="evil.svg"');
  });
});
