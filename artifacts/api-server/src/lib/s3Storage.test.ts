import { describe, it, expect, afterEach, vi } from "vitest";
import { keyToFileId, fileIdToKey, isS3FileId, companyFolder, folderSegment, s3Configured } from "./s3Storage";

afterEach(() => {
  delete process.env.S3_BUCKET;
  delete process.env.S3_ACCESS_KEY_ID;
  delete process.env.S3_SECRET_ACCESS_KEY;
});

describe("s3 file ids", () => {
  it("round-trips a key and only uses characters the download route accepts", () => {
    const key = "companies/7/jobs/abc/1a2b3c4d/Quote #12 (final).pdf";
    const id = keyToFileId(key);
    expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(isS3FileId(id)).toBe(true);
    expect(fileIdToKey(id)).toBe(key);
  });
  it("rejects ids that point outside a company folder", () => {
    expect(fileIdToKey(keyToFileId("objects/uploads/x"))).toBeNull();
    expect(fileIdToKey("1AbCdriveId")).toBeNull();
  });
});

describe("company folders", () => {
  it("keeps each company's files under its own prefix", () => {
    const a = companyFolder(1, "jobs", folderSegment("1001"));
    const b = companyFolder(2, "jobs", folderSegment("1001"));
    expect(a).not.toBe(b);
    expect(a.startsWith("companies/1/")).toBe(true);
    expect(b.startsWith("companies/2/")).toBe(true);
  });
  it("refuses to build a folder without a real company", () => {
    expect(() => companyFolder(0, "jobs")).toThrow();
    expect(() => companyFolder(Number.NaN, "jobs")).toThrow();
  });
  it("turns any job name into one safe path segment", () => {
    expect(folderSegment("../../etc/passwd")).not.toContain("/");
  });
});

describe("configuration", () => {
  it("is off until bucket and keys are set", () => {
    expect(s3Configured()).toBe(false);
    process.env.S3_BUCKET = "b";
    process.env.S3_ACCESS_KEY_ID = "k";
    process.env.S3_SECRET_ACCESS_KEY = "s";
    expect(s3Configured()).toBe(true);
  });
});

describe("googleDrive helpers with S3 configured", () => {
  it("uses per-company S3 folders instead of Drive", async () => {
    process.env.S3_BUCKET = "b";
    process.env.S3_ACCESS_KEY_ID = "k";
    process.env.S3_SECRET_ACCESS_KEY = "s";
    vi.resetModules();
    const drive = await import("./googleDrive");
    const f1 = await drive.getJobFolderId(1, "1001", "Patio");
    const f2 = await drive.getJobFolderId(2, "1001", "Patio");
    expect(f1.startsWith("companies/1/jobs/")).toBe(true);
    expect(f2.startsWith("companies/2/jobs/")).toBe(true);
    expect(await drive.getPayrollFolderId(3)).toBe("companies/3/payroll");
  });
});
