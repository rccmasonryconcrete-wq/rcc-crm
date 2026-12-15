import { describe, it, expect, vi, beforeEach } from "vitest";

// Stub the Replit connectors SDK so no real network IO happens. The SDK
// owns identity + token refresh; these tests only verify the Graph payloads
// we build and how proxy failures surface to callers.
const proxyMock = vi.fn();
vi.mock("@replit/connectors-sdk", () => ({
  ReplitConnectors: class {
    proxy(connectorName: string, path: string, options?: unknown) {
      return proxyMock(connectorName, path, options);
    }
  },
}));

const identityMock = vi.fn(async (_companyId: number) => ({
  email: null as string | null,
  displayName: null as string | null,
}));
vi.mock("./companyEmail", () => ({
  getCompanyEmailIdentity: (companyId: number) => identityMock(companyId),
}));

import { sendOutlookEmail, findLatestReplyFromSender, isOutlookConfigured } from "./outlookClient";

function okResponse(body: unknown = {}): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function errorResponse(status: number, text: string): Response {
  return {
    ok: false,
    status,
    json: async () => ({}),
    text: async () => text,
  } as unknown as Response;
}

beforeEach(() => {
  proxyMock.mockReset();
  proxyMock.mockResolvedValue(okResponse());
  identityMock.mockReset();
  identityMock.mockResolvedValue({ email: null, displayName: null });
});

describe("sendOutlookEmail", () => {
  it("POSTs a Graph sendMail payload through the outlook connector proxy", async () => {
    await sendOutlookEmail({ to: "a@example.com", subject: "Hello", html: "<p>Hi</p>" });

    expect(proxyMock).toHaveBeenCalledTimes(1);
    const [connector, path, options] = proxyMock.mock.calls[0]!;
    expect(connector).toBe("outlook");
    expect(path).toBe("/v1.0/me/sendMail");
    const body = (options as { body: { message: any; saveToSentItems: boolean } }).body;
    expect((options as { method: string }).method).toBe("POST");
    expect(body.saveToSentItems).toBe(true);
    expect(body.message.subject).toBe("Hello");
    expect(body.message.body).toEqual({ contentType: "HTML", content: "<p>Hi</p>" });
    expect(body.message.toRecipients).toEqual([{ emailAddress: { address: "a@example.com" } }]);
    expect(body.message.replyTo).toBeUndefined();
    expect(body.message.attachments).toBeUndefined();
  });

  it("adds the company identity as Reply-To and From display name when companyId is given", async () => {
    identityMock.mockResolvedValue({ email: "office@rcc.test", displayName: "RCC Masonry" });

    await sendOutlookEmail({ to: "a@example.com", subject: "s", html: "h", companyId: 7 });

    expect(identityMock).toHaveBeenCalledWith(7);
    const body = (proxyMock.mock.calls[0]![2] as { body: { message: any } }).body;
    expect(body.message.replyTo).toEqual([
      { emailAddress: { address: "office@rcc.test", name: "RCC Masonry" } },
    ]);
    expect(body.message.from).toEqual({ emailAddress: { name: "RCC Masonry" } });
  });

  it("maps attachments to Graph fileAttachment objects", async () => {
    await sendOutlookEmail({
      to: "a@example.com",
      subject: "s",
      html: "h",
      attachments: [{ name: "doc.pdf", contentBytes: "QUJD", contentType: "application/pdf" }],
    });

    const body = (proxyMock.mock.calls[0]![2] as { body: { message: any } }).body;
    expect(body.message.attachments).toEqual([
      {
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: "doc.pdf",
        contentBytes: "QUJD",
        contentType: "application/pdf",
      },
    ]);
  });

  it("throws with status detail when Graph rejects the send", async () => {
    proxyMock.mockResolvedValue(errorResponse(403, "denied"));
    await expect(
      sendOutlookEmail({ to: "a@example.com", subject: "s", html: "h" }),
    ).rejects.toThrow(/403.*denied/s);
  });

  it("throws a not-connected error when the proxy itself fails", async () => {
    proxyMock.mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(
      sendOutlookEmail({ to: "a@example.com", subject: "s", html: "h" }),
    ).rejects.toThrow(/Outlook not connected/);
  });
});

describe("findLatestReplyFromSender", () => {
  it("queries the inbox with an escaped OData filter and parses the newest reply time", async () => {
    proxyMock.mockResolvedValue(
      okResponse({ value: [{ receivedDateTime: "2026-08-01T12:00:00Z" }] }),
    );
    const since = new Date("2026-07-30T00:00:00Z");
    const result = await findLatestReplyFromSender({ fromAddress: "o'brien@x.test", since });

    expect(result?.toISOString()).toBe("2026-08-01T12:00:00.000Z");
    const path = proxyMock.mock.calls[0]![1] as string;
    expect(path).toContain("/v1.0/me/mailFolders/inbox/messages?");
    const params = new URLSearchParams(path.split("?")[1]!);
    expect(params.get("$filter")).toContain("o''brien@x.test");
    expect(params.get("$filter")).toContain("receivedDateTime ge 2026-07-30T00:00:00.000Z");
    expect(params.get("$orderby")).toBe("receivedDateTime desc");
    expect(params.get("$top")).toBe("1");
  });

  it("returns null when there are no matching messages", async () => {
    proxyMock.mockResolvedValue(okResponse({ value: [] }));
    const result = await findLatestReplyFromSender({
      fromAddress: "a@x.test",
      since: new Date("2026-07-30T00:00:00Z"),
    });
    expect(result).toBeNull();
  });
});

describe("isOutlookConfigured", () => {
  it("returns true when a lightweight /me probe succeeds", async () => {
    proxyMock.mockResolvedValue(okResponse({ id: "user-1" }));
    await expect(isOutlookConfigured()).resolves.toBe(true);
  });

  it("returns false when the probe fails", async () => {
    proxyMock.mockRejectedValue(new Error("no connection"));
    await expect(isOutlookConfigured()).resolves.toBe(false);
  });
});
