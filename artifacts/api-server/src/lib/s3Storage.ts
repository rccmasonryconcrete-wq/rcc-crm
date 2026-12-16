// S3-compatible file storage (Cloudflare R2, AWS S3, Backblaze B2, Wasabi…).
//
// Replaces the two Replit-only storage systems once S3_BUCKET is set:
//  - job files that used to go to Google Drive (photos, documents, receipts,
//    quote/invoice PDFs) — see the S3 branch in lib/googleDrive.ts
//  - "object storage" files (logos, insurance docs, signed contracts) — see
//    lib/objectStorage.ts
//
// Every job file lives under its own company:  companies/<id>/<folder>/...
// A stored file's id ("s3_" + base64url(key)) is what the app keeps in the
// old driveFileId columns, so download/delete keep working unchanged. Who may
// read a file is still decided by the database checks in routes/drive-files.ts.
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  CopyObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { randomUUID } from "crypto";
import { Readable, PassThrough } from "stream";

export function s3Configured(): boolean {
  return Boolean(process.env.S3_BUCKET && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY);
}

let client: S3Client | null = null;
export function s3(): S3Client {
  if (!client) {
    client = new S3Client({
      region: process.env.S3_REGION || "auto",
      endpoint: process.env.S3_ENDPOINT || undefined,
      forcePathStyle: Boolean(process.env.S3_ENDPOINT),
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "",
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "",
      },
    });
  }
  return client;
}

export function bucket(): string {
  return process.env.S3_BUCKET ?? "";
}

// ---- ids <-> keys ----

const ID_PREFIX = "s3_";

export function keyToFileId(key: string): string {
  return ID_PREFIX + Buffer.from(key, "utf8").toString("base64url");
}

export function fileIdToKey(fileId: string): string | null {
  if (!fileId.startsWith(ID_PREFIX)) return null;
  try {
    const key = Buffer.from(fileId.slice(ID_PREFIX.length), "base64url").toString("utf8");
    return key.startsWith("companies/") ? key : null;
  } catch {
    return null;
  }
}

export function isS3FileId(fileId: string): boolean {
  return fileId.startsWith(ID_PREFIX);
}

// Folder names become a single safe path segment.
export function folderSegment(name: string): string {
  return Buffer.from(name.trim().slice(0, 120) || "untitled", "utf8").toString("base64url");
}

function safeFileName(name: string): string {
  const cleaned = name.replace(/[\\/\u0000-\u001f]/g, "_").trim();
  return (cleaned || "file").slice(0, 150);
}

// A "folder" in S3 is a key prefix under the company.
export function companyFolder(companyId: number, ...segments: string[]): string {
  if (!Number.isInteger(companyId) || companyId <= 0) {
    throw new Error("A company is required to store files");
  }
  return ["companies", String(companyId), ...segments].join("/");
}

// ---- job-file operations (Drive replacement) ----

export async function s3Upload(
  folder: string,
  buffer: Buffer,
  fileName: string,
  mimeType: string,
): Promise<{ driveFileId: string; webViewLink: string }> {
  // A short random part keeps same-named uploads apart; the original name
  // stays last so folder listings can match on it.
  const key = `${folder}/${randomUUID().slice(0, 8)}/${safeFileName(fileName)}`;
  await s3().send(new PutObjectCommand({
    Bucket: bucket(),
    Key: key,
    Body: buffer,
    ContentType: mimeType || "application/octet-stream",
  }));
  return { driveFileId: keyToFileId(key), webViewLink: "" };
}

export class S3NotFoundError extends Error {
  readonly status = 404;
  constructor(msg = "File not found") { super(msg); this.name = "S3NotFoundError"; }
}

export async function s3Download(fileId: string): Promise<{ stream: ReadableStream<Uint8Array>; mimeType: string; size: string }> {
  const key = fileIdToKey(fileId);
  if (!key) throw new S3NotFoundError();
  try {
    const out = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
    const body = out.Body as Readable | undefined;
    if (!body) throw new S3NotFoundError();
    return {
      stream: Readable.toWeb(body) as unknown as ReadableStream<Uint8Array>,
      mimeType: out.ContentType || "application/octet-stream",
      size: out.ContentLength != null ? String(out.ContentLength) : "",
    };
  } catch (err) {
    if (isMissing(err)) throw new S3NotFoundError();
    throw err;
  }
}

export async function s3Delete(fileId: string): Promise<void> {
  const key = fileIdToKey(fileId);
  if (!key) return;
  await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
}

export async function s3List(folder: string): Promise<Array<{ id: string; name: string; modifiedTime: string }>> {
  const out: Array<{ id: string; name: string; modifiedTime: string }> = [];
  let token: string | undefined;
  do {
    const res = await s3().send(new ListObjectsV2Command({
      Bucket: bucket(),
      Prefix: `${folder}/`,
      ContinuationToken: token,
    }));
    for (const o of res.Contents ?? []) {
      if (!o.Key) continue;
      const name = o.Key.slice(o.Key.lastIndexOf("/") + 1);
      out.push({ id: keyToFileId(o.Key), name, modifiedTime: (o.LastModified ?? new Date(0)).toISOString() });
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return out;
}

export function isMissing(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.$metadata?.httpStatusCode === 404;
}

// ---- object-storage replacement (logos, insurance docs, contracts) ----

// S3 metadata names must be plain lowercase header names; the app's ACL key
// is "custom:aclPolicy", so translate it both ways.
const KNOWN_META_KEYS = ["custom:aclPolicy"];
function toS3MetaKey(k: string): string {
  return k.toLowerCase().replace(/:/g, "--");
}
function fromS3MetaKey(k: string): string {
  return KNOWN_META_KEYS.find((known) => toS3MetaKey(known) === k) ?? k;
}

// Mimics the small part of @google-cloud/storage's File that the app uses.
export class S3StoredFile {
  constructor(readonly name: string) {}

  async exists(): Promise<[boolean]> {
    try {
      await s3().send(new HeadObjectCommand({ Bucket: bucket(), Key: this.name }));
      return [true];
    } catch (err) {
      if (isMissing(err)) return [false];
      throw err;
    }
  }

  async getMetadata(): Promise<[{ contentType?: string; size?: number; metadata?: Record<string, string> }]> {
    const h = await s3().send(new HeadObjectCommand({ Bucket: bucket(), Key: this.name }));
    const metadata: Record<string, string> = {};
    for (const [k, v] of Object.entries(h.Metadata ?? {})) metadata[fromS3MetaKey(k)] = v;
    return [{ contentType: h.ContentType, size: h.ContentLength, metadata }];
  }

  // S3 metadata can only be changed by copying the object onto itself.
  async setMetadata(meta: { metadata?: Record<string, string> }): Promise<void> {
    const [current] = await this.getMetadata();
    await s3().send(new CopyObjectCommand({
      Bucket: bucket(),
      Key: this.name,
      CopySource: `${bucket()}/${encodeURIComponent(this.name).replace(/%2F/g, "/")}`,
      MetadataDirective: "REPLACE",
      ContentType: current.contentType,
      Metadata: Object.fromEntries(
        Object.entries({ ...(current.metadata ?? {}), ...(meta.metadata ?? {}) })
          .map(([k, v]) => [toS3MetaKey(k), v]),
      ),
    }));
  }

  async download(): Promise<[Buffer]> {
    const out = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: this.name }));
    const bytes = await out.Body!.transformToByteArray();
    return [Buffer.from(bytes)];
  }

  createReadStream(): Readable {
    const pass = new PassThrough();
    s3().send(new GetObjectCommand({ Bucket: bucket(), Key: this.name }))
      .then((out) => (out.Body as Readable).pipe(pass))
      .catch((err) => pass.destroy(err));
    return pass;
  }

  async delete(opts?: { ignoreNotFound?: boolean }): Promise<void> {
    try {
      await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: this.name }));
    } catch (err) {
      if (opts?.ignoreNotFound && isMissing(err)) return;
      throw err;
    }
  }
}

// Private uploads made straight from the browser (logos, insurance docs).
export async function s3PresignedUpload(): Promise<{ url: string; key: string }> {
  const key = `objects/uploads/${randomUUID()}`;
  const url = await getSignedUrl(s3(), new PutObjectCommand({ Bucket: bucket(), Key: key }), { expiresIn: 900 });
  return { url, key };
}
