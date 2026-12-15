import { describe, it, expect, vi } from "vitest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// The jobs router pulls in Google Drive + Outlook side-effects at import
// time; stub them so importing the module never touches real clients.
vi.mock("../lib/googleDrive", () => ({
  getJobFolderId: vi.fn(async () => "folder-id"),
  uploadFileToJobFolder: vi.fn(async () => ({ driveFileId: "drive-id", webViewLink: "" })),
  findFileInFolder: vi.fn(async () => null),
  listFilesInFolderByPattern: vi.fn(async () => []),
  deleteFileFromDrive: vi.fn(async () => undefined),
  downloadFileFromDrive: vi.fn(async () => ({ stream: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) } })),
}));
vi.mock("../lib/outlookClient", () => ({
  sendOutlookEmail: vi.fn(async () => undefined),
}));

import { jobCompletionEmail } from "./jobs";

const baseOpts = {
  firstName: "Ana",
  jobTitle: "Patio Rebuild",
  contactEmail: "office@example.com",
  companyName: "Rivera Concrete",
  reviewLink: null,
};

describe("jobCompletionEmail contact phone", () => {
  it("renders the phone as a contact line when set", () => {
    const html = jobCompletionEmail({ ...baseOpts, contactPhone: "(555) 123-4567" });
    expect(html).toContain("(555) 123-4567");
  });

  it("omits the phone line when null", () => {
    const withPhone = jobCompletionEmail({ ...baseOpts, contactPhone: "(555) 123-4567" });
    const withoutPhone = jobCompletionEmail({ ...baseOpts, contactPhone: null });
    expect(withoutPhone).not.toContain("(555) 123-4567");
    // The phone paragraph is the only difference between the two renders.
    expect(withPhone.length).toBeGreaterThan(withoutPhone.length);
  });

  it("HTML-escapes markup in the stored phone so it renders as text", () => {
    const html = jobCompletionEmail({
      ...baseOpts,
      contactPhone: `<a href="https://evil.example">555</a>`,
    });
    expect(html).not.toContain(`<a href="https://evil.example">`);
    expect(html).toContain("&lt;a href=&quot;https://evil.example&quot;&gt;555&lt;/a&gt;");
  });
});
