import { describe, it, expect, vi, beforeEach } from "vitest";

const sendOutlookEmail = vi.fn().mockResolvedValue(undefined);
vi.mock("./outlookClient", () => ({
  sendOutlookEmail: (...args: unknown[]) => sendOutlookEmail(...args),
}));

import { sendGoogleReviewEmail } from "./googleReviewEmail";

function lastHtml(): string {
  const arg = sendOutlookEmail.mock.calls.at(-1)?.[0] as { html: string };
  return arg.html;
}

describe("sendGoogleReviewEmail — company phone contact line", () => {
  beforeEach(() => sendOutlookEmail.mockClear());

  it("renders the company phone (HTML-escaped) when provided", async () => {
    const ok = await sendGoogleReviewEmail({
      to: "ana@example.com",
      firstName: "Ana",
      companyName: "RCC Masonry",
      reviewLink: "https://g.page/r/test/review",
      companyPhone: "(224) 441-5284 (Office: 7am\u20133pm) <ext 1>",
    });
    expect(ok).toBe(true);
    const html = lastHtml();
    expect(html).toContain("(224) 441-5284 (Office: 7am\u20133pm) &lt;ext 1&gt;");
    expect(html).not.toContain("<ext 1>");
  });

  it("omits the phone line entirely when the phone is missing or blank", async () => {
    for (const companyPhone of [undefined, null, "  "]) {
      await sendGoogleReviewEmail({
        to: "ana@example.com",
        companyName: "RCC Masonry",
        reviewLink: "https://g.page/r/test/review",
        companyPhone,
      });
      expect(lastHtml()).not.toContain("441-5284");
    }
  });
});
