import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("./companyEmail", () => ({
  getCompanyEmailIdentity: async () => ({ email: "office@acme.com", displayName: "Acme Concrete" }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM_ADDRESS;
  delete process.env.TWILIO_ACCOUNT_SID;
  delete process.env.TWILIO_AUTH_TOKEN;
  delete process.env.TWILIO_FROM_NUMBER;
});

describe("email through Resend", () => {
  it("sends under the company's name with replies going to the company", async () => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.EMAIL_FROM_ADDRESS = "notifications@rcccrm.com";
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { sendOutlookEmail } = await import("./outlookClient");
    await sendOutlookEmail({
      to: "customer@example.com",
      subject: "Your quote",
      html: "<p>hi</p>",
      companyId: 9,
      attachments: [{ name: "Quote_1.pdf", contentBytes: "AAA=", contentType: "application/pdf" }],
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    const body = JSON.parse(String(init.body));
    expect(body.from).toBe("Acme Concrete <notifications@rcccrm.com>");
    expect(body.reply_to).toBe("office@acme.com");
    expect(body.attachments[0]).toEqual({ filename: "Quote_1.pdf", content: "AAA=" });
  });

  it("reports a failed send instead of hiding it", async () => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.EMAIL_FROM_ADDRESS = "notifications@rcccrm.com";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad domain", { status: 422 })));
    const { sendOutlookEmail } = await import("./outlookClient");
    await expect(sendOutlookEmail({ to: "a@b.com", subject: "s", html: "h" })).rejects.toThrow(/422/);
  });
});

describe("texts through Twilio env settings", () => {
  it("uses the server's Twilio account", async () => {
    process.env.TWILIO_ACCOUNT_SID = "AC123";
    process.env.TWILIO_AUTH_TOKEN = "tok";
    process.env.TWILIO_FROM_NUMBER = "+15555550100";
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const { sendSms } = await import("./twilioClient");
    await sendSms("+15555550111", "Crew arriving at 8");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/Accounts/AC123/Messages.json");
    expect(String(init.body)).toContain("From=%2B15555550100");
  });
});
