import { describe, it, expect } from "vitest";
import {
  classifyOrphanCandidates,
  type ReceiptFileCandidate,
} from "./sweepOrphanReceiptsCore";

const NOW = Date.parse("2026-05-01T12:00:00.000Z");
const GRACE_MS = 60 * 60 * 1000; // 1 hour

function fileAt(
  fileId: string,
  isoModifiedTime: string,
  overrides: Partial<ReceiptFileCandidate> = {},
): ReceiptFileCandidate {
  return {
    fileId,
    fileName: `receipt_${fileId}.pdf`,
    modifiedTime: isoModifiedTime,
    parentFolderId: "folder-A",
    parentFolderName: "RCC# 1234",
    companyId: 1,
    ...overrides,
  };
}

describe("classifyOrphanCandidates", () => {
  it("treats files referenced by an expense row as not orphaned", () => {
    const old = "2026-04-01T00:00:00.000Z";
    const candidates = [fileAt("a", old), fileAt("b", old)];
    const referenced = new Set(["a"]);
    const result = classifyOrphanCandidates(candidates, referenced, NOW, GRACE_MS);
    expect(result.skippedReferenced).toBe(1);
    expect(result.orphans.map((o) => o.fileId)).toEqual(["b"]);
  });

  it("skips files modified within the grace window", () => {
    const justNow = new Date(NOW - 5 * 60 * 1000).toISOString();
    const candidates = [fileAt("recent", justNow)];
    const result = classifyOrphanCandidates(candidates, new Set(), NOW, GRACE_MS);
    expect(result.orphans).toHaveLength(0);
    expect(result.skippedYoung).toBe(1);
  });

  it("flags unreferenced files older than the grace window as orphans", () => {
    const oldEnough = new Date(NOW - GRACE_MS - 1).toISOString();
    const candidates = [fileAt("orphan", oldEnough)];
    const result = classifyOrphanCandidates(candidates, new Set(), NOW, GRACE_MS);
    expect(result.orphans).toHaveLength(1);
    expect(result.orphans[0].fileId).toBe("orphan");
    expect(result.orphans[0].ageMs).toBeGreaterThanOrEqual(GRACE_MS);
  });

  it("conservatively skips files with an unparseable modifiedTime", () => {
    const candidates = [fileAt("weird", "not-a-date")];
    const result = classifyOrphanCandidates(candidates, new Set(), NOW, GRACE_MS);
    expect(result.orphans).toHaveLength(0);
    expect(result.skippedYoung).toBe(1);
  });

  it("tallies orphans per company, falling back to folder name when unknown", () => {
    const old = new Date(NOW - GRACE_MS - 1).toISOString();
    const candidates = [
      fileAt("a", old, { companyId: 1, parentFolderName: "RCC# 1" }),
      fileAt("b", old, { companyId: 1, parentFolderName: "RCC# 2" }),
      fileAt("c", old, { companyId: 2, parentFolderName: "RCC# 3" }),
      fileAt("d", old, { companyId: null, parentFolderName: "Some Job Title" }),
    ];
    const result = classifyOrphanCandidates(candidates, new Set(), NOW, GRACE_MS);
    expect(result.orphans).toHaveLength(4);
    expect(result.perCompany.get("company:1")).toBe(2);
    expect(result.perCompany.get("company:2")).toBe(1);
    expect(result.perCompany.get("unknown:Some Job Title")).toBe(1);
  });

  it("reports a totalScanned that includes referenced and skipped files", () => {
    const old = new Date(NOW - GRACE_MS - 1).toISOString();
    const young = new Date(NOW - 1).toISOString();
    const candidates = [
      fileAt("ref", old),
      fileAt("young", young),
      fileAt("orphan", old),
    ];
    const result = classifyOrphanCandidates(
      candidates,
      new Set(["ref"]),
      NOW,
      GRACE_MS,
    );
    expect(result.totalScanned).toBe(3);
    expect(result.skippedReferenced).toBe(1);
    expect(result.skippedYoung).toBe(1);
    expect(result.orphans.map((o) => o.fileId)).toEqual(["orphan"]);
  });
});
