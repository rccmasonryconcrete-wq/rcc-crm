import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

const sendMock = vi.fn(async (_msg: unknown): Promise<void> => undefined);

vi.mock("./outlookClient", () => ({
  sendOutlookEmail: (args: unknown) => sendMock(args),
  getUncachableOutlookClient: vi.fn(),
}));

import { sendCustomerThankYouEmail } from "./customerThankYouEmail";
import { queueDbResults, resetDbQueue } from "../test/dbMock";

describe("sendCustomerThankYouEmail", () => {
  beforeEach(() => {
    resetDbQueue();
    sendMock.mockClear();
  });

  it("returns false and sends nothing when there is no recipient", async () => {
    const sent = await sendCustomerThankYouEmail({ to: "  ", firstName: "Casey" });
    expect(sent).toBe(false);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("sends a thank-you with the 24-hour promise, site visit, quote, and phone number", async () => {
    const sent = await sendCustomerThankYouEmail({ to: "casey@example.com", firstName: "Casey" });
    expect(sent).toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(1);

    const msg = sendMock.mock.calls[0]![0] as {
      to: string;
      subject: string;
      html: string;
    };
    expect(msg.to).toBe("casey@example.com");

    expect(msg.html).toContain("Casey");
    expect(msg.html).toMatch(/24 hours/i);
    expect(msg.html).toMatch(/site visit/i);
    expect(msg.html).toMatch(/quote/i);
    expect(msg.html).toContain("(224) 441-5284");
  });

  it("brands the email with a non-RCC company's own identity — never RCC's", async () => {
    queueDbResults([
      {
        name: "Bluebird Concrete Co",
        phone: "555-000-1111",
        address: null,
        email: null,
        emailDisplayName: null,
        logoUrl: null,
      },
    ]);

    const sent = await sendCustomerThankYouEmail({
      to: "casey@example.com",
      firstName: "Casey",
      companyId: 7,
    });
    expect(sent).toBe(true);

    const msg = sendMock.mock.calls[0]![0] as { subject: string; html: string; companyId?: number | null };
    expect(msg.companyId).toBe(7);
    expect(msg.subject).toContain("Bluebird Concrete Co");
    expect(msg.html).toContain("Bluebird Concrete Co");
    expect(msg.html).toContain("555-000-1111");
    expect(msg.html).not.toMatch(/RCC|Rivera|441-5284/i);
  });

  it("still works when no first name is provided", async () => {
    const sent = await sendCustomerThankYouEmail({ to: "anon@example.com" });
    expect(sent).toBe(true);
    const msg = sendMock.mock.calls[0]![0] as { html: string };
    expect(msg.html).toContain("Hi,");
  });

  it("throws when the mail send fails so callers can log it", async () => {
    sendMock.mockRejectedValueOnce(new Error("boom"));
    await expect(
      sendCustomerThankYouEmail({ to: "casey@example.com", firstName: "Casey" }),
    ).rejects.toThrow();
  });
});
