/**
 * One-shot sweep: reconcile receipt files in Google Drive against
 * `job_expenses.receiptDriveFileId` and clean up orphans left behind before
 * the atomic-upload fix from task #75.
 *
 * Background: prior to the atomic-upload fix, the expense create flow
 * uploaded the receipt to Drive in a separate "stage" step. If the user
 * abandoned the dialog, hit a network error, or the request 409'd before the
 * row was inserted, the Drive file was left behind with no DB row pointing
 * at it. This script walks every job folder under the RCC root, lists files
 * whose name matches the receipt naming pattern (`receipt_*`), and removes
 * (or quarantines) any that are not referenced by any `job_expenses` row.
 *
 * Defaults to a dry run for safety. Pass `--apply` to take action.
 *
 *   pnpm tsx scripts/sweepOrphanReceipts.ts                  # dry run
 *   pnpm tsx scripts/sweepOrphanReceipts.ts --apply          # delete orphans
 *   pnpm tsx scripts/sweepOrphanReceipts.ts --apply --quarantine
 *                                                             # move to quarantine folder
 *   pnpm tsx scripts/sweepOrphanReceipts.ts --grace-minutes=120
 *
 * Files modified within the grace window (default 60 minutes) are skipped to
 * avoid racing with an in-flight upload that hasn't yet committed its
 * `receiptDriveFileId` row.
 */
import { ReplitConnectors } from "@replit/connectors-sdk";
import {
  db,
  jobExpensesTable,
  leadsTable,
  jobsTable,
} from "@workspace/db";
import { isNotNull } from "drizzle-orm";
import {
  classifyOrphanCandidates,
  type ReceiptFileCandidate,
  type SweepSummary,
} from "../src/lib/sweepOrphanReceiptsCore";

const RECEIPT_NAME_PREFIX = "receipt_";
const QUARANTINE_FOLDER_PREFIX = "_orphaned_receipts_";
const DEFAULT_GRACE_MINUTES = 60;

const connectors = new ReplitConnectors();

async function driveProxy(path: string, options?: RequestInit): Promise<Response> {
  return connectors.proxy(
    "google-drive",
    path,
    options as Parameters<typeof connectors.proxy>[2],
  ) as unknown as Response;
}

interface DriveFile {
  id: string;
  name: string;
  modifiedTime: string;
  mimeType?: string;
  parents?: string[];
}

async function listChildren(
  parentFolderId: string,
  query: string,
  fields: string,
): Promise<DriveFile[]> {
  const out: DriveFile[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({
      q: `${query} and '${parentFolderId}' in parents and trashed=false`,
      fields: `nextPageToken,files(${fields})`,
      pageSize: "1000",
      spaces: "drive",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const res = await driveProxy(`/drive/v3/files?${params.toString()}`);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Drive list failed (${res.status}): ${text}`);
    }
    const data = (await res.json()) as {
      nextPageToken?: string;
      files?: DriveFile[];
    };
    if (data.files) out.push(...data.files);
    pageToken = data.nextPageToken;
  } while (pageToken);
  return out;
}

async function findRccRootFolderId(): Promise<string | null> {
  const params = new URLSearchParams({
    q: `name='RCC' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    fields: "files(id,name)",
    spaces: "drive",
  });
  const res = await driveProxy(`/drive/v3/files?${params.toString()}`);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Drive root lookup failed (${res.status}): ${text}`);
  }
  const data = (await res.json()) as { files?: { id: string }[] };
  if (!data.files || data.files.length === 0) return null;
  return data.files[0].id;
}

async function createFolder(name: string, parentId: string): Promise<string> {
  const res = await driveProxy("/drive/v3/files?fields=id", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      mimeType: "application/vnd.google-apps.folder",
      parents: [parentId],
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Drive folder create failed (${res.status}): ${text}`);
  }
  const data = (await res.json()) as { id: string };
  return data.id;
}

async function moveFile(
  fileId: string,
  oldParentId: string,
  newParentId: string,
): Promise<void> {
  const params = new URLSearchParams({
    addParents: newParentId,
    removeParents: oldParentId,
    fields: "id,parents",
  });
  const res = await driveProxy(
    `/drive/v3/files/${fileId}?${params.toString()}`,
    { method: "PATCH" },
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Drive move failed (${res.status}): ${text}`);
  }
}

async function deleteFile(fileId: string): Promise<void> {
  const res = await driveProxy(`/drive/v3/files/${fileId}`, { method: "DELETE" });
  // Drive returns 204 for a successful delete, 404 if it's already gone.
  if (!res.ok && res.status !== 204 && res.status !== 404) {
    const text = await res.text();
    throw new Error(`Drive delete failed (${res.status}): ${text}`);
  }
}

interface CliFlags {
  apply: boolean;
  quarantine: boolean;
  graceMinutes: number;
}

function parseCliFlags(argv: string[]): CliFlags {
  const flags: CliFlags = {
    apply: false,
    quarantine: false,
    graceMinutes: DEFAULT_GRACE_MINUTES,
  };
  for (const arg of argv) {
    if (arg === "--apply") flags.apply = true;
    else if (arg === "--quarantine") flags.quarantine = true;
    else if (arg.startsWith("--grace-minutes=")) {
      const v = Number(arg.slice("--grace-minutes=".length));
      if (!Number.isFinite(v) || v < 0) {
        throw new Error(`Invalid --grace-minutes value: ${arg}`);
      }
      flags.graceMinutes = v;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: tsx scripts/sweepOrphanReceipts.ts [--apply] [--quarantine] [--grace-minutes=N]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return flags;
}

async function buildFolderToCompanyMap(): Promise<Map<string, number>> {
  // The job folder name convention is `RCC# ${rccNumber}` (or the job title
  // truncated to 100 chars as a fallback). Build a lookup so per-folder
  // findings can be tallied per-company in the summary.
  const map = new Map<string, number>();
  const leads = await db
    .select({ companyId: leadsTable.companyId, rccNumber: leadsTable.rccNumber })
    .from(leadsTable)
    .where(isNotNull(leadsTable.rccNumber));
  for (const row of leads) {
    if (row.rccNumber) map.set(`RCC# ${row.rccNumber}`, row.companyId);
  }
  const jobs = await db
    .select({ companyId: jobsTable.companyId, title: jobsTable.title })
    .from(jobsTable);
  for (const row of jobs) {
    const fallbackName = row.title.slice(0, 100);
    if (!map.has(fallbackName)) map.set(fallbackName, row.companyId);
  }
  return map;
}

async function loadReferencedReceiptIds(): Promise<Set<string>> {
  const rows = await db
    .select({ id: jobExpensesTable.receiptDriveFileId })
    .from(jobExpensesTable)
    .where(isNotNull(jobExpensesTable.receiptDriveFileId));
  const set = new Set<string>();
  for (const r of rows) {
    if (r.id) set.add(r.id);
  }
  return set;
}

function logSummary(summary: SweepSummary, applied: boolean) {
  const totalFiles = summary.totalScanned;
  const totalOrphans = summary.orphans.length;
  const totalSkippedYoung = summary.skippedYoung;
  console.log("");
  console.log("=== Orphan Receipt Sweep Summary ===");
  console.log(`Mode:                  ${applied ? "APPLY" : "DRY RUN"}`);
  console.log(`Receipt files scanned: ${totalFiles}`);
  console.log(`Skipped (within grace): ${totalSkippedYoung}`);
  console.log(`Orphans identified:    ${totalOrphans}`);
  console.log("");
  if (summary.perCompany.size === 0) {
    console.log("No orphans to report per company.");
  } else {
    console.log("Per-company breakdown:");
    const entries = Array.from(summary.perCompany.entries()).sort(
      (a, b) => b[1] - a[1],
    );
    for (const [companyKey, count] of entries) {
      console.log(`  ${companyKey}: ${count} orphan(s)`);
    }
  }
}

async function main() {
  const flags = parseCliFlags(process.argv.slice(2));
  console.log("[SweepOrphanReceipts] Starting", {
    apply: flags.apply,
    quarantine: flags.quarantine,
    graceMinutes: flags.graceMinutes,
  });

  const rccRootId = await findRccRootFolderId();
  if (!rccRootId) {
    console.log("[SweepOrphanReceipts] No RCC root folder found in Drive; nothing to do.");
    return;
  }
  console.log(`[SweepOrphanReceipts] RCC root folder: ${rccRootId}`);

  const referenced = await loadReferencedReceiptIds();
  console.log(`[SweepOrphanReceipts] Referenced receipt ids in DB: ${referenced.size}`);

  const folderToCompany = await buildFolderToCompanyMap();
  console.log(`[SweepOrphanReceipts] Known job folder names: ${folderToCompany.size}`);

  const subfolders = await listChildren(
    rccRootId,
    "mimeType='application/vnd.google-apps.folder'",
    "id,name,modifiedTime",
  );
  console.log(`[SweepOrphanReceipts] Job folders to inspect: ${subfolders.length}`);

  const candidates: ReceiptFileCandidate[] = [];
  for (const folder of subfolders) {
    const files = await listChildren(
      folder.id,
      `name contains '${RECEIPT_NAME_PREFIX}'`,
      "id,name,modifiedTime,mimeType",
    );
    const companyId = folderToCompany.get(folder.name) ?? null;
    for (const f of files) {
      // Defensive name-prefix check: Drive's `name contains` is a substring
      // search, but our orphan policy must only target files whose name
      // actually starts with the receipt prefix the upload code writes.
      if (!f.name.startsWith(RECEIPT_NAME_PREFIX)) continue;
      candidates.push({
        fileId: f.id,
        fileName: f.name,
        modifiedTime: f.modifiedTime,
        parentFolderId: folder.id,
        parentFolderName: folder.name,
        companyId,
      });
    }
  }

  const now = Date.now();
  const graceMs = flags.graceMinutes * 60 * 1000;
  const summary = classifyOrphanCandidates(candidates, referenced, now, graceMs);

  if (!flags.apply) {
    logSummary(summary, false);
    console.log("[SweepOrphanReceipts] Dry run complete; pass --apply to take action.");
    return;
  }

  let quarantineFolderId: string | null = null;
  if (flags.quarantine && summary.orphans.length > 0) {
    const ts = new Date(now).toISOString().replace(/[:.]/g, "-");
    quarantineFolderId = await createFolder(
      `${QUARANTINE_FOLDER_PREFIX}${ts}`,
      rccRootId,
    );
    console.log(
      `[SweepOrphanReceipts] Quarantine folder created: ${quarantineFolderId}`,
    );
  }

  let actioned = 0;
  let failed = 0;
  for (const orphan of summary.orphans) {
    try {
      if (quarantineFolderId) {
        await moveFile(orphan.fileId, orphan.parentFolderId, quarantineFolderId);
      } else {
        await deleteFile(orphan.fileId);
      }
      actioned += 1;
    } catch (err) {
      failed += 1;
      console.warn(
        `[SweepOrphanReceipts] Failed on ${orphan.fileId} (${orphan.fileName}):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  logSummary(summary, true);
  console.log(
    `[SweepOrphanReceipts] Completed: ${actioned} ${flags.quarantine ? "quarantined" : "deleted"}, ${failed} failed.`,
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[SweepOrphanReceipts] Failed:", err);
    process.exit(1);
  });
