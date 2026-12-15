import { describe, it, expect, beforeEach, vi } from "vitest";

const sendOutlookEmail = vi.fn(async (_opts: unknown): Promise<void> => undefined);
vi.mock("./outlookClient", () => ({
  sendOutlookEmail: (opts: unknown) => sendOutlookEmail(opts),
}));

// The email now looks up the company's branding; with no matching company row
// it falls back to the default RCC identity, which is what these tests expect.
vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import { sendQuoteSignedDepositRequest } from "./quoteSignedEmail";

const LINK = "https://pay.example.com/deposit/abc123";

describe("sendQuoteSignedDepositRequest", () => {
  beforeEach(() => {
    sendOutlookEmail.mockClear();
  });

  it("sends the combined thank-you + deposit email with the link and company context", async () => {
    const sent = await sendQuoteSignedDepositRequest({
      companyId: 7,
      toEmail: "customer@example.com",
      clientName: "Jane Doe",
      depositLink: LINK,
    });

    expect(sent).toBe(true);
    expect(sendOutlookEmail).toHaveBeenCalledTimes(1);
    const arg = sendOutlookEmail.mock.calls[0][0] as {
      to: string;
      subject: string;
      html: string;
      companyId: number | null;
    };
    expect(arg.to).toBe("customer@example.com");
    expect(arg.companyId).toBe(7);
    expect(arg.subject).toContain("25% deposit");
    expect(arg.html).toContain("Hi Jane Doe,");
    expect(arg.html).toContain("Thank you for signing your quote");
    expect(arg.html).toContain("25% deposit");
    expect(arg.html).toContain(LINK);
  });

  it("attaches the quote PDF and notes it in the copy when one is provided", async () => {
    await sendQuoteSignedDepositRequest({
      companyId: 7,
      toEmail: "customer@example.com",
      clientName: "Jane Doe",
      depositLink: LINK,
      quotePdf: { buffer: Buffer.from("hello-pdf"), fileName: "RCC_Quote_123.pdf" },
    });

    const arg = sendOutlookEmail.mock.calls[0][0] as {
      html: string;
      attachments?: { name: string; contentBytes: string; contentType: string }[];
    };
    expect(arg.html).toContain("copy of your signed quote is attached");
    expect(arg.attachments).toHaveLength(1);
    expect(arg.attachments![0]).toEqual({
      name: "RCC_Quote_123.pdf",
      contentBytes: Buffer.from("hello-pdf").toString("base64"),
      contentType: "application/pdf",
    });
  });

  it("omits attachments and the attachment note when no PDF is provided", async () => {
    await sendQuoteSignedDepositRequest({
      companyId: 7,
      toEmail: "customer@example.com",
      clientName: "Jane Doe",
      depositLink: LINK,
    });
    const arg = sendOutlookEmail.mock.calls[0][0] as {
      html: string;
      attachments?: unknown[];
    };
    expect(arg.attachments).toBeUndefined();
    expect(arg.html).not.toContain("copy of your signed quote is attached");
  });

  it("skips sending and returns false when there is no recipient email", async () => {
    const results = [
      await sendQuoteSignedDepositRequest({ companyId: 1, toEmail: "", clientName: "X", depositLink: LINK }),
      await sendQuoteSignedDepositRequest({ companyId: 1, toEmail: null, clientName: "X", depositLink: LINK }),
      await sendQuoteSignedDepositRequest({ companyId: 1, toEmail: "   ", clientName: "X", depositLink: LINK }),
    ];
    expect(results).toEqual([false, false, false]);
    expect(sendOutlookEmail).not.toHaveBeenCalled();
  });

  it("escapes HTML in the client name and deposit link to prevent injection", async () => {
    await sendQuoteSignedDepositRequest({
      companyId: 1,
      toEmail: "a@b.com",
      clientName: '<script>alert("x")</script>',
      depositLink: 'https://x.com/?a="<b>"',
    });

    const arg = sendOutlookEmail.mock.calls[0][0] as { html: string };
    expect(arg.html).not.toContain("<script>");
    expect(arg.html).toContain("&lt;script&gt;");
    expect(arg.html).not.toContain('"<b>"');
    expect(arg.html).toContain("&lt;b&gt;");
  });

  it("falls back to a neutral greeting when no name is provided", async () => {
    await sendQuoteSignedDepositRequest({ companyId: 1, toEmail: "a@b.com", clientName: "", depositLink: LINK });
    const arg = sendOutlookEmail.mock.calls[0][0] as { html: string };
    expect(arg.html).toContain("Hi there,");
  });

  it("never throws when the underlying send fails, and returns false", async () => {
    sendOutlookEmail.mockRejectedValueOnce(new Error("graph down"));
    await expect(
      sendQuoteSignedDepositRequest({ companyId: 1, toEmail: "a@b.com", clientName: "Y", depositLink: LINK }),
    ).resolves.toBe(false);
  });

  it("includes the plat-of-survey upload button when platUploadUrl is provided (permit job)", async () => {
    await sendQuoteSignedDepositRequest({
      companyId: 7,
      toEmail: "customer@example.com",
      clientName: "Jane Doe",
      depositLink: LINK,
      platUploadUrl: "https://app.example.com/plat-upload/abc123",
    });

    const arg = sendOutlookEmail.mock.calls[0][0] as { html: string };
    expect(arg.html).toContain("Upload your plat of survey");
    expect(arg.html).toContain("https://app.example.com/plat-upload/abc123");
    expect(arg.html).toContain("requires a permit");
  });

  it("omits the plat-of-survey section when platUploadUrl is absent or blank", async () => {
    await sendQuoteSignedDepositRequest({
      companyId: 7,
      toEmail: "customer@example.com",
      clientName: "Jane Doe",
      depositLink: LINK,
    });
    await sendQuoteSignedDepositRequest({
      companyId: 7,
      toEmail: "customer@example.com",
      clientName: "Jane Doe",
      depositLink: LINK,
      platUploadUrl: "   ",
    });

    for (const call of sendOutlookEmail.mock.calls) {
      const arg = call[0] as { html: string };
      expect(arg.html).not.toContain("Upload your plat of survey");
      expect(arg.html).not.toContain("plat-upload");
    }
  });
});
