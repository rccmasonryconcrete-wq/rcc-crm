import { describe, it, expect } from "vitest";
import {
  renderDigestEmail,
  getPublicAppBaseUrl,
  classifyMissing,
  type CompanyDigest,
} from "./taxFormDigest";

describe("classifyMissing", () => {
  it("flags w2/1099 workers with no uploaded form as 'none'", () => {
    expect(
      classifyMissing({ classification: "w2", taxFormKind: null, taxFormUploadedAt: null }),
    ).toBe("none");
    expect(
      classifyMissing({ classification: "1099", taxFormKind: null, taxFormUploadedAt: null }),
    ).toBe("none");
  });

  it("treats a missing upload timestamp as 'none' even if kind is set", () => {
    expect(
      classifyMissing({ classification: "w2", taxFormKind: "w4", taxFormUploadedAt: null }),
    ).toBe("none");
  });

  it("flags a wrong-kind form (e.g. W-9 on a W2 worker) as 'wrong_kind'", () => {
    expect(
      classifyMissing({
        classification: "w2",
        taxFormKind: "w9",
        taxFormUploadedAt: new Date(),
      }),
    ).toBe("wrong_kind");
    expect(
      classifyMissing({
        classification: "1099",
        taxFormKind: "w4",
        taxFormUploadedAt: new Date(),
      }),
    ).toBe("wrong_kind");
  });

  it("returns null when the correct form is on file", () => {
    expect(
      classifyMissing({
        classification: "w2",
        taxFormKind: "w4",
        taxFormUploadedAt: new Date(),
      }),
    ).toBeNull();
    expect(
      classifyMissing({
        classification: "1099",
        taxFormKind: "w9",
        taxFormUploadedAt: new Date(),
      }),
    ).toBeNull();
  });

  it("returns null for unknown classifications (no form required)", () => {
    expect(
      classifyMissing({ classification: "contractor", taxFormKind: null, taxFormUploadedAt: null }),
    ).toBeNull();
  });
});

describe("renderDigestEmail", () => {
  const sampleDigest: CompanyDigest = {
    companyId: 1,
    companyName: "Acme Masonry",
    adminEmail: "admin@acme.com",
    workers: [
      { id: 1, name: "Alice", classification: "w2", requiredForm: "W-4", reason: "none" },
      { id: 2, name: "Bob", classification: "1099", requiredForm: "W-9", reason: "wrong_kind" },
    ],
  };

  it("includes company name, count, each worker, and reason in the subject and body", () => {
    const { subject, html, text } = renderDigestEmail(sampleDigest, "https://example.com/workers");
    expect(subject).toContain("Acme Masonry");
    expect(subject).toContain("2 workers");
    for (const body of [html, text]) {
      expect(body).toContain("Alice");
      expect(body).toContain("W-4");
      expect(body).toContain("Bob");
      expect(body).toContain("W-9");
      expect(body).toContain("no form uploaded");
      expect(body).toContain("wrong form on file");
      expect(body).toContain("https://example.com/workers");
    }
  });

  it("uses singular wording for a single missing worker", () => {
    const single: CompanyDigest = { ...sampleDigest, workers: [sampleDigest.workers[0]!] };
    const { subject, text } = renderDigestEmail(single, "https://example.com/workers");
    expect(subject).toContain("1 worker missing");
    expect(text).toContain("worker is");
  });

  it("escapes HTML in the company name and worker name", () => {
    const evil: CompanyDigest = {
      ...sampleDigest,
      companyName: "<script>x</script>",
      workers: [
        { id: 9, name: "<b>oops</b>", classification: "w2", requiredForm: "W-4", reason: "none" },
      ],
    };
    const { html } = renderDigestEmail(evil, "https://example.com/workers");
    expect(html).not.toContain("<script>x</script>");
    expect(html).not.toContain("<b>oops</b>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;b&gt;oops&lt;/b&gt;");
  });

  it("falls back to plain instructions when no base URL is configured", () => {
    const { html, text } = renderDigestEmail(sampleDigest, "");
    expect(html).toContain("Open the Workers page in the CRM");
    expect(text).toContain("Open the Workers page in the CRM");
  });
});

describe("getPublicAppBaseUrl", () => {
  it("prefers PUBLIC_APP_URL and trims a trailing slash", () => {
    const prev = process.env["PUBLIC_APP_URL"];
    process.env["PUBLIC_APP_URL"] = "https://crm.example.com/";
    try {
      expect(getPublicAppBaseUrl()).toBe("https://crm.example.com");
    } finally {
      if (prev === undefined) delete process.env["PUBLIC_APP_URL"];
      else process.env["PUBLIC_APP_URL"] = prev;
    }
  });

  it("prefers REPLIT_DOMAINS over REPLIT_DEV_DOMAIN when PUBLIC_APP_URL is unset", () => {
    // Regression: the production deployment machine sets an internal
    // *.picard.replit.dev REPLIT_DEV_DOMAIN that serves nothing publicly.
    // Preferring it produced dead links in every scheduler-sent email.
    const prev = {
      PUBLIC_APP_URL: process.env["PUBLIC_APP_URL"],
      REPLIT_DOMAINS: process.env["REPLIT_DOMAINS"],
      REPLIT_DEV_DOMAIN: process.env["REPLIT_DEV_DOMAIN"],
    };
    delete process.env["PUBLIC_APP_URL"];
    process.env["REPLIT_DOMAINS"] = "rcccrm.example.com,alt.example.com";
    process.env["REPLIT_DEV_DOMAIN"] = "internal.picard.replit.dev";
    try {
      expect(getPublicAppBaseUrl()).toBe("https://rcccrm.example.com");
      delete process.env["REPLIT_DOMAINS"];
      expect(getPublicAppBaseUrl()).toBe("https://internal.picard.replit.dev");
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
