export interface QuotePhoto {
  driveFileId: string;
  fileName: string;
  mimeType?: string;
  uploadedAt: string;
  source: "request-info" | "admin";
  caption?: string;
}

function isPhotoLike(value: unknown): value is QuotePhoto {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.driveFileId === "string" && v.driveFileId.length > 0;
}

export function readQuotePhotos(notes: string | null | undefined): QuotePhoto[] {
  if (!notes) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(notes);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const obj = parsed as Record<string, unknown>;

  const photos: QuotePhoto[] = [];
  if (Array.isArray(obj.photos)) {
    for (const p of obj.photos) {
      if (isPhotoLike(p)) {
        photos.push({
          driveFileId: p.driveFileId,
          fileName: typeof p.fileName === "string" ? p.fileName : "Photo",
          mimeType: typeof p.mimeType === "string" ? p.mimeType : undefined,
          uploadedAt: typeof p.uploadedAt === "string" ? p.uploadedAt : "",
          source: p.source === "request-info" ? "request-info" : "admin",
          caption: typeof p.caption === "string" && p.caption.trim().length > 0 ? p.caption : undefined,
        });
      }
    }
  }

  const known = new Set(photos.map((p) => p.driveFileId));
  if (Array.isArray(obj.photosDriveIds)) {
    for (const id of obj.photosDriveIds) {
      if (typeof id === "string" && id.length > 0 && !known.has(id)) {
        photos.push({
          driveFileId: id,
          fileName: "Photo",
          uploadedAt: "",
          source: "request-info",
        });
        known.add(id);
      }
    }
  }

  return photos;
}

export function quoteContainsDriveFile(notes: string | null | undefined, fileId: string): boolean {
  return readQuotePhotos(notes).some((p) => p.driveFileId === fileId);
}
