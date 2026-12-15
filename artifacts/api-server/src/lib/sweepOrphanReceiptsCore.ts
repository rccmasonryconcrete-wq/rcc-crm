/**
 * Pure classification helpers for the orphan-receipt sweep script.
 *
 * Kept separate from the script entry point so we can unit-test the orphan
 * decision logic without touching Drive or the database.
 */

export interface ReceiptFileCandidate {
  fileId: string;
  fileName: string;
  /** RFC 3339 modifiedTime returned by the Drive API. */
  modifiedTime: string;
  parentFolderId: string;
  parentFolderName: string;
  /** Resolved companyId for the parent folder, or null if unknown. */
  companyId: number | null;
}

export interface OrphanFile extends ReceiptFileCandidate {
  ageMs: number;
}

export interface SweepSummary {
  totalScanned: number;
  skippedYoung: number;
  skippedReferenced: number;
  orphans: OrphanFile[];
  /** Map keyed by `company:<id>` (or `unknown:<folderName>` when companyId is null). */
  perCompany: Map<string, number>;
}

function parseModifiedTime(value: string): number | null {
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function companyKey(c: ReceiptFileCandidate): string {
  return c.companyId === null
    ? `unknown:${c.parentFolderName}`
    : `company:${c.companyId}`;
}

/**
 * Classify every scanned file as one of:
 *   - referenced (its id is present in `referencedReceiptIds` → skip)
 *   - too young (modifiedTime is within `graceMs` of `now` → skip)
 *   - orphan (everything else → return as cleanup candidate)
 *
 * The grace window protects against a race with an in-flight expense create:
 * the file lands in Drive a moment before its row is committed, and we don't
 * want this background sweep to delete it out from under the request.
 *
 * Files with an unparseable modifiedTime are conservatively treated as
 * "young" (skipped) so we never delete something whose age we can't verify.
 */
export function classifyOrphanCandidates(
  candidates: ReceiptFileCandidate[],
  referencedReceiptIds: ReadonlySet<string>,
  now: number,
  graceMs: number,
): SweepSummary {
  const orphans: OrphanFile[] = [];
  const perCompany = new Map<string, number>();
  let skippedYoung = 0;
  let skippedReferenced = 0;

  for (const c of candidates) {
    if (referencedReceiptIds.has(c.fileId)) {
      skippedReferenced += 1;
      continue;
    }
    const modifiedAt = parseModifiedTime(c.modifiedTime);
    if (modifiedAt === null) {
      skippedYoung += 1;
      continue;
    }
    const ageMs = now - modifiedAt;
    if (ageMs < graceMs) {
      skippedYoung += 1;
      continue;
    }
    orphans.push({ ...c, ageMs });
    const key = companyKey(c);
    perCompany.set(key, (perCompany.get(key) ?? 0) + 1);
  }

  return {
    totalScanned: candidates.length,
    skippedYoung,
    skippedReferenced,
    orphans,
    perCompany,
  };
}
