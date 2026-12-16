import { ReplitConnectors } from "@replit/connectors-sdk";
import {
  s3Configured,
  companyFolder,
  folderSegment,
  s3Upload,
  s3Download,
  s3Delete,
  s3List,
  isS3FileId,
  S3NotFoundError,
} from "./s3Storage";

// Job files are stored per company. When S3_BUCKET is configured (the normal
// setup off Replit) everything goes to S3/R2 under companies/<id>/...; the
// Google Drive code below is the legacy Replit path. On Drive, the original
// company (LEGACY_DRIVE_COMPANY_ID, default 1) keeps its "RCC" folder tree and
// any other company gets its own top folder.
function legacyDriveCompanyId(): number {
  const v = Number(process.env.LEGACY_DRIVE_COMPANY_ID);
  return Number.isInteger(v) && v > 0 ? v : 1;
}
function driveRootName(companyId: number): string {
  return companyId === legacyDriveCompanyId() ? "RCC" : `CRM Company ${companyId}`;
}
function isS3Folder(folderId: string): boolean {
  return folderId.startsWith("companies/");
}

const connectors = new ReplitConnectors();

const JOB_FOLDER_CACHE_MAX_SIZE = 500;
const FOLDER_CACHE_TTL_MS = 60 * 60 * 1000;

export class TtlLruCache<K, V> {
  private readonly maxSize: number;
  private readonly ttlMs: number;
  private readonly entries = new Map<K, { value: V; insertedAt: number }>();
  private readonly now: () => number;

  constructor(maxSize: number, ttlMs: number, now: () => number = Date.now) {
    if (maxSize <= 0) throw new Error("TtlLruCache maxSize must be > 0");
    if (ttlMs <= 0) throw new Error("TtlLruCache ttlMs must be > 0");
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.now = now;
  }

  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.insertedAt >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    // Bump LRU recency: re-insert so it becomes the most-recent entry.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, { value, insertedAt: this.now() });
    while (this.entries.size > this.maxSize) {
      const oldestKey = this.entries.keys().next().value as K | undefined;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  delete(key: K): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export class DriveFolderNotFoundError extends Error {
  readonly folderId: string;
  constructor(folderId: string, message?: string) {
    super(message ?? `Google Drive folder not found: ${folderId}`);
    this.name = "DriveFolderNotFoundError";
    this.folderId = folderId;
  }
}

const jobFolderCache = new TtlLruCache<string, string>(JOB_FOLDER_CACHE_MAX_SIZE, FOLDER_CACHE_TTL_MS);
const rccRootFolderCache = new TtlLruCache<string, string>(200, FOLDER_CACHE_TTL_MS);

// The connectors proxy sits behind bot protection (Cloudflare). Server-side
// upload POSTs from deployments occasionally get intercepted with an HTML
// "Just a moment..." challenge page (HTTP 403/503) instead of reaching
// Google at all. Those are transient per-request — retry with backoff.
const CHALLENGE_RETRY_DELAYS_MS = [750, 2000];

export function isBotChallengeResponse(status: number, bodyText: string): boolean {
  if (status !== 403 && status !== 503) return false;
  return (
    bodyText.includes("challenges.cloudflare.com") ||
    bodyText.includes("Just a moment") ||
    bodyText.includes("cf-chl")
  );
}

/**
 * Error bodies from the proxy can be entire HTML pages (hundreds of KB of
 * obfuscated challenge script). Never embed those in Error messages or logs —
 * keep a short, readable snippet only.
 */
export function driveErrorSnippet(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (trimmed.startsWith("<")) {
    return `[HTML error page] ${trimmed.slice(0, 160).replace(/\s+/g, " ")}…`;
  }
  return trimmed.length > 600 ? `${trimmed.slice(0, 600)}…` : trimmed;
}

async function driveProxy(path: string, options?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = (await connectors.proxy(
      "google-drive",
      path,
      options as Parameters<typeof connectors.proxy>[2],
    )) as unknown as Response;
    // Success, or out of retries: hand back as-is (body unread).
    if (res.ok || attempt >= CHALLENGE_RETRY_DELAYS_MS.length) return res;
    // Peek at the error body to distinguish a bot challenge from a real
    // Drive error. The body is consumed here, so non-challenge errors are
    // re-wrapped in a fresh Response for the caller to read normally.
    const text = await res.text();
    if (!isBotChallengeResponse(res.status, text)) {
      return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
    }
    console.warn(
      `[googleDrive] Bot-challenge response (${res.status}) from Drive proxy on ${path.split("?")[0]} — retry ${attempt + 1}/${CHALLENGE_RETRY_DELAYS_MS.length}`,
    );
    await new Promise((r) => setTimeout(r, CHALLENGE_RETRY_DELAYS_MS[attempt]));
  }
}

function isParentNotFoundResponse(status: number, bodyText: string, parentId: string): boolean {
  // Drive returns 404 (file not found) with the offending file id in the
  // message body, e.g.
  //   {"error":{"code":404,"message":"File not found: <id>.","errors":[
  //     {"reason":"notFound","message":"File not found: <id>.", ... }]}}
  // It can also return 410 ("Gone") for resources that have been permanently
  // deleted. Both are valid "parent folder is gone" signals for retry.
  // For the operations that pass the parent id as the only id reference
  // (folder create, multipart/resumable upload), a 404/410 mentioning that
  // id is unambiguous. Anything else stays a generic error so we don't
  // accidentally retry on unrelated 404s.
  if (status !== 404 && status !== 410) return false;
  return bodyText.includes(parentId);
}

async function findOrCreateFolder(name: string, parentId?: string): Promise<string> {
  const escapedName = name.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  let q = `name='${escapedName}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  if (parentId) q += ` and '${parentId}' in parents`;
  const searchRes = await driveProxy(`/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive`);
  if (!searchRes.ok) {
    const errText = await searchRes.text();
    if (parentId && isParentNotFoundResponse(searchRes.status, errText, parentId)) {
      throw new DriveFolderNotFoundError(parentId, `Drive folder search failed: parent ${parentId} not found`);
    }
    throw new Error(`Drive folder search failed (${searchRes.status}): ${driveErrorSnippet(errText)}`);
  }
  const searchData = await searchRes.json() as { files?: { id: string; name: string }[] };
  if (searchData.files && searchData.files.length > 0) {
    return searchData.files[0].id;
  }
  const metadata: Record<string, unknown> = {
    name,
    mimeType: "application/vnd.google-apps.folder",
  };
  if (parentId) metadata.parents = [parentId];
  const createRes = await driveProxy("/drive/v3/files?fields=id", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(metadata),
  });
  if (!createRes.ok) {
    const errText = await createRes.text();
    if (parentId && isParentNotFoundResponse(createRes.status, errText, parentId)) {
      throw new DriveFolderNotFoundError(parentId, `Drive folder create failed: parent ${parentId} not found`);
    }
    // TOCTOU: two concurrent first-time payroll runs can both search,
    // both see nothing, and both attempt to create the same folder. The
    // loser sees a 409 Conflict (or some Drive deployments return 400
    // "Duplicate name"). Re-run the search once and reuse the existing
    // id rather than failing the whole request.
    if (createRes.status === 409 || createRes.status === 400) {
      const retryRes = await driveProxy(`/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive`);
      if (retryRes.ok) {
        const retryData = await retryRes.json() as { files?: { id: string; name: string }[] };
        if (retryData.files && retryData.files.length > 0) {
          return retryData.files[0].id;
        }
      }
    }
    throw new Error(`Drive folder create failed (${createRes.status}): ${driveErrorSnippet(errText)}`);
  }
  const createData = await createRes.json() as { id: string };
  return createData.id;
}

export interface FolderLookupOptions {
  forceRefresh?: boolean;
}

export function invalidateRccRootFolderId(companyId?: number): void {
  if (companyId == null) rccRootFolderCache.clear();
  else rccRootFolderCache.delete(String(companyId));
}

export function invalidateJobFolderCache(companyId: number, rccNumber: string | null, jobTitle: string): void {
  jobFolderCache.delete(`${companyId}:${rccNumber ?? jobTitle}`);
}

// The company's top-level folder (general receipts etc. go here).
export async function getRccRootFolderId(companyId: number, options?: FolderLookupOptions): Promise<string> {
  if (s3Configured()) return companyFolder(companyId, "general");
  const key = String(companyId);
  if (!options?.forceRefresh) {
    const cached = rccRootFolderCache.get(key);
    if (cached) return cached;
  } else {
    rccRootFolderCache.delete(key);
  }
  const rootName = driveRootName(companyId);
  let id: string;
  try {
    id = await findOrCreateFolder(rootName);
  } catch (err) {
    // Symmetric retry: if Drive somehow signals the cached/looked-up root is
    // gone, drop any cached state and re-resolve once before giving up.
    if (err instanceof DriveFolderNotFoundError) {
      rccRootFolderCache.delete(key);
      id = await findOrCreateFolder(rootName);
    } else {
      throw err;
    }
  }
  rccRootFolderCache.set(key, id);
  return id;
}

export async function getJobFolderId(
  companyId: number,
  rccNumber: string | null,
  jobTitle: string,
  options?: FolderLookupOptions,
): Promise<string> {
  if (s3Configured()) return companyFolder(companyId, "jobs", folderSegment(rccNumber ?? jobTitle));
  const cacheKey = `${companyId}:${rccNumber ?? jobTitle}`;
  if (!options?.forceRefresh) {
    const cached = jobFolderCache.get(cacheKey);
    if (cached) return cached;
  } else {
    jobFolderCache.delete(cacheKey);
  }
  const folderName = rccNumber ? `RCC# ${rccNumber}` : jobTitle.slice(0, 100);

  let rootId = await getRccRootFolderId(companyId, options);
  let folderId: string;
  try {
    folderId = await findOrCreateFolder(folderName, rootId);
  } catch (err) {
    if (err instanceof DriveFolderNotFoundError && err.folderId === rootId) {
      // Root folder id is stale; invalidate and re-resolve, then retry once.
      invalidateRccRootFolderId(companyId);
      rootId = await getRccRootFolderId(companyId, { forceRefresh: true });
      folderId = await findOrCreateFolder(folderName, rootId);
    } else {
      throw err;
    }
  }
  jobFolderCache.set(cacheKey, folderId);
  return folderId;
}

const payrollFolderCache = new TtlLruCache<string, string>(200, FOLDER_CACHE_TTL_MS);

export function invalidatePayrollFolderId(companyId: number): void {
  payrollFolderCache.delete(String(companyId));
}

export async function getPayrollFolderId(companyId: number, options?: FolderLookupOptions): Promise<string> {
  if (s3Configured()) return companyFolder(companyId, "payroll");
  const key = String(companyId);
  if (!options?.forceRefresh) {
    const cached = payrollFolderCache.get(key);
    if (cached) return cached;
  } else {
    payrollFolderCache.delete(key);
  }
  let rootId = await getRccRootFolderId(companyId, options);
  let folderId: string;
  try {
    folderId = await findOrCreateFolder("Payroll", rootId);
  } catch (err) {
    if (err instanceof DriveFolderNotFoundError && err.folderId === rootId) {
      // Root went stale — its child cache is also stale by definition.
      // Drop both before re-resolving (mirrors the job-folder resolver).
      invalidateRccRootFolderId(companyId);
      invalidatePayrollFolderId(companyId);
      rootId = await getRccRootFolderId(companyId, { forceRefresh: true });
      folderId = await findOrCreateFolder("Payroll", rootId);
    } else {
      throw err;
    }
  }
  payrollFolderCache.set(key, folderId);
  return folderId;
}

export async function uploadFileToPayrollFolder(
  companyId: number,
  buffer: Buffer,
  fileName: string,
  mimeType: string,
): Promise<{ driveFileId: string; webViewLink: string }> {
  const folderId = await getPayrollFolderId(companyId);
  try {
    return await uploadFileToDrive(buffer, fileName, mimeType, folderId);
  } catch (err) {
    if (!(err instanceof DriveFolderNotFoundError) || err.folderId !== folderId) {
      throw err;
    }
    invalidatePayrollFolderId(companyId);
    const freshFolderId = await getPayrollFolderId(companyId, { forceRefresh: true });
    return await uploadFileToDrive(buffer, fileName, mimeType, freshFolderId);
  }
}

const MULTIPART_SIZE_LIMIT = 900_000;

async function uploadMultipart(
  buffer: Buffer,
  fileName: string,
  mimeType: string,
  parentFolderId: string,
): Promise<{ driveFileId: string; webViewLink: string }> {
  const boundary = "----FormBoundary" + Date.now().toString(36);
  const metadata = JSON.stringify({
    name: fileName,
    parents: [parentFolderId],
  });

  const bodyParts = [
    `--${boundary}\r\n`,
    `Content-Type: application/json; charset=UTF-8\r\n\r\n`,
    metadata,
    `\r\n--${boundary}\r\n`,
    `Content-Type: ${mimeType}\r\n\r\n`,
  ];

  const prefix = Buffer.from(bodyParts.join(""));
  const suffix = Buffer.from(`\r\n--${boundary}--`);
  const fullBody = Buffer.concat([prefix, buffer, suffix]);

  const uploadRes = await driveProxy(
    "/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink",
    {
      method: "POST",
      headers: {
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body: fullBody,
    },
  );

  if (!uploadRes.ok) {
    const errText = await uploadRes.text();
    if (isParentNotFoundResponse(uploadRes.status, errText, parentFolderId)) {
      throw new DriveFolderNotFoundError(parentFolderId, `Google Drive upload failed: parent folder ${parentFolderId} not found`);
    }
    if (isBotChallengeResponse(uploadRes.status, errText)) {
      throw new Error(
        "Google Drive upload was blocked by a temporary network security check. Please try again in a minute.",
      );
    }
    throw new Error(`Google Drive upload failed (${uploadRes.status}): ${driveErrorSnippet(errText)}`);
  }

  const data = await uploadRes.json() as { id: string; webViewLink?: string };
  return { driveFileId: data.id, webViewLink: data.webViewLink || "" };
}

async function uploadResumable(
  buffer: Buffer,
  fileName: string,
  mimeType: string,
  parentFolderId: string,
): Promise<{ driveFileId: string; webViewLink: string }> {
  const metadata = JSON.stringify({
    name: fileName,
    parents: [parentFolderId],
  });

  const initRes = await driveProxy(
    "/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": mimeType,
        "X-Upload-Content-Length": String(buffer.length),
      },
      body: metadata,
    },
  );

  if (!initRes.ok) {
    const errText = await initRes.text();
    if (isParentNotFoundResponse(initRes.status, errText, parentFolderId)) {
      throw new DriveFolderNotFoundError(parentFolderId, `Drive resumable init failed: parent folder ${parentFolderId} not found`);
    }
    if (isBotChallengeResponse(initRes.status, errText)) {
      throw new Error(
        "Google Drive upload was blocked by a temporary network security check. Please try again in a minute.",
      );
    }
    throw new Error(`Drive resumable init failed (${initRes.status}): ${driveErrorSnippet(errText)}`);
  }

  const sessionUri = initRes.headers.get("location");
  if (!sessionUri) {
    throw new Error("Drive resumable init did not return a session URI");
  }

  const uploadRes = await fetch(sessionUri, {
    method: "PUT",
    headers: {
      "Content-Type": mimeType,
      "Content-Length": String(buffer.length),
    },
    body: buffer,
  });

  if (!uploadRes.ok) {
    const errText = await uploadRes.text();
    if (isParentNotFoundResponse(uploadRes.status, errText, parentFolderId)) {
      throw new DriveFolderNotFoundError(parentFolderId, `Drive resumable upload failed: parent folder ${parentFolderId} not found`);
    }
    if (isBotChallengeResponse(uploadRes.status, errText)) {
      throw new Error(
        "Google Drive upload was blocked by a temporary network security check. Please try again in a minute.",
      );
    }
    throw new Error(`Drive resumable upload failed (${uploadRes.status}): ${driveErrorSnippet(errText)}`);
  }

  const data = await uploadRes.json() as { id: string; webViewLink?: string };
  return { driveFileId: data.id, webViewLink: data.webViewLink || "" };
}

export async function uploadFileToDrive(
  buffer: Buffer,
  fileName: string,
  mimeType: string,
  parentFolderId: string,
): Promise<{ driveFileId: string; webViewLink: string }> {
  if (isS3Folder(parentFolderId)) return s3Upload(parentFolderId, buffer, fileName, mimeType);
  if (buffer.length > MULTIPART_SIZE_LIMIT) {
    return uploadResumable(buffer, fileName, mimeType, parentFolderId);
  }
  return uploadMultipart(buffer, fileName, mimeType, parentFolderId);
}

export class DriveApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "DriveApiError";
    this.status = status;
  }
}

export function isDriveNotFoundError(err: unknown): boolean {
  if (err instanceof S3NotFoundError) return true;
  return err instanceof DriveApiError && (err.status === 404 || err.status === 410);
}

/**
 * Resolve the job folder, upload the file, and transparently retry once if
 * Drive reports the cached parent folder is gone (deleted/trashed externally).
 *
 * On the retry, the relevant cache entries are invalidated and the folder is
 * re-resolved with `forceRefresh`, so a deleted folder is recreated by
 * `findOrCreateFolder` rather than failing every subsequent upload.
 */
export async function uploadFileToJobFolder(
  companyId: number,
  rccNumber: string | null,
  jobTitle: string,
  buffer: Buffer,
  fileName: string,
  mimeType: string,
): Promise<{ driveFileId: string; webViewLink: string }> {
  const folderId = await getJobFolderId(companyId, rccNumber, jobTitle);
  try {
    return await uploadFileToDrive(buffer, fileName, mimeType, folderId);
  } catch (err) {
    if (!(err instanceof DriveFolderNotFoundError) || err.folderId !== folderId) {
      throw err;
    }
    // The cached job folder id is stale. Invalidate it (and the root, in case
    // the whole tree was wiped), re-resolve, and retry once. A second failure
    // surfaces as a real error to the caller.
    invalidateJobFolderCache(companyId, rccNumber, jobTitle);
    const freshFolderId = await getJobFolderId(companyId, rccNumber, jobTitle, { forceRefresh: true });
    return await uploadFileToDrive(buffer, fileName, mimeType, freshFolderId);
  }
}


export async function downloadFileFromDrive(driveFileId: string): Promise<{ stream: ReadableStream<Uint8Array>; mimeType: string; size: string }> {
  if (isS3FileId(driveFileId)) return s3Download(driveFileId);
  const metaRes = await driveProxy(`/drive/v3/files/${driveFileId}?fields=mimeType,size`);
  if (!metaRes.ok) {
    throw new DriveApiError(metaRes.status, `Drive metadata fetch failed (${metaRes.status})`);
  }
  const meta = await metaRes.json() as { mimeType: string; size: string };

  const dlRes = await driveProxy(`/drive/v3/files/${driveFileId}?alt=media`);
  if (!dlRes.ok) {
    throw new DriveApiError(dlRes.status, `Drive download failed (${dlRes.status})`);
  }
  if (!dlRes.body) {
    throw new Error("Drive download returned empty body");
  }
  return {
    stream: dlRes.body,
    mimeType: meta.mimeType || "application/octet-stream",
    size: meta.size || "",
  };
}

export async function deleteFileFromDrive(driveFileId: string): Promise<void> {
  if (isS3FileId(driveFileId)) return s3Delete(driveFileId);
  await driveProxy(`/drive/v3/files/${driveFileId}`, { method: "DELETE" });
}

export interface DriveFileInfo {
  id: string;
  name: string;
  modifiedTime: string;
}

export async function findFileInFolder(
  fileName: string,
  parentFolderId: string,
): Promise<DriveFileInfo | null> {
  if (isS3Folder(parentFolderId)) {
    const files = (await s3List(parentFolderId)).filter((f) => f.name === fileName);
    files.sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime));
    return files[0] ?? null;
  }
  const escaped = fileName.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const q = `name='${escaped}' and '${parentFolderId}' in parents and trashed=false`;
  const res = await driveProxy(
    `/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,modifiedTime)&spaces=drive`,
  );
  const data = (await res.json()) as { files?: DriveFileInfo[] };
  if (!data.files || data.files.length === 0) return null;
  return data.files[0];
}

export async function listFilesInFolderByPattern(
  parentFolderId: string,
  namePrefix: string,
): Promise<DriveFileInfo[]> {
  if (isS3Folder(parentFolderId)) {
    return (await s3List(parentFolderId)).filter((f) => f.name.includes(namePrefix));
  }
  const escaped = namePrefix.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const q = `name contains '${escaped}' and '${parentFolderId}' in parents and trashed=false`;
  const res = await driveProxy(
    `/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,modifiedTime)&pageSize=200&spaces=drive`,
  );
  const data = (await res.json()) as { files?: DriveFileInfo[] };
  return data.files || [];
}

// ---------------------------------------------------------------------------
// Marketing campaign archive folder ("RCC Marketing Campaigns", top-level —
// the spec names the folder with the RCC prefix, so it is not nested under
// the RCC job root). Mirrors the payroll-folder stale-cache retry pattern.
const marketingFolderCache = new TtlLruCache<string, string>(200, FOLDER_CACHE_TTL_MS);

export function invalidateMarketingFolderId(companyId: number): void {
  marketingFolderCache.delete(String(companyId));
}

export async function getMarketingFolderId(companyId: number, options?: FolderLookupOptions): Promise<string> {
  if (s3Configured()) return companyFolder(companyId, "marketing");
  const key = String(companyId);
  if (!options?.forceRefresh) {
    const cached = marketingFolderCache.get(key);
    if (cached) return cached;
  } else {
    marketingFolderCache.delete(key);
  }
  const name = companyId === legacyDriveCompanyId() ? "RCC Marketing Campaigns" : `CRM Company ${companyId} Marketing`;
  const folderId = await findOrCreateFolder(name);
  marketingFolderCache.set(key, folderId);
  return folderId;
}

export async function uploadFileToMarketingFolder(
  companyId: number,
  buffer: Buffer,
  fileName: string,
  mimeType: string,
): Promise<{ driveFileId: string; webViewLink: string }> {
  const folderId = await getMarketingFolderId(companyId);
  try {
    return await uploadFileToDrive(buffer, fileName, mimeType, folderId);
  } catch (err) {
    if (!(err instanceof DriveFolderNotFoundError) || err.folderId !== folderId) {
      throw err;
    }
    invalidateMarketingFolderId(companyId);
    const freshFolderId = await getMarketingFolderId(companyId, { forceRefresh: true });
    return await uploadFileToDrive(buffer, fileName, mimeType, freshFolderId);
  }
}
