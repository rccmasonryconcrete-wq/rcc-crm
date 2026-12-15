import { readFileSync } from "fs";
import { join } from "path";
import { db, companiesTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { ObjectStorageService, ObjectNotFoundError } from "./objectStorage";

const storage = new ObjectStorageService();

let cachedDefault: Buffer | null = null;
function loadDefaultLogo(): Buffer | null {
  if (cachedDefault) return cachedDefault;
  // The asset lives at <artifact>/assets/rcc-logo.png. We try several candidates
  // so the same code works whether we're running source via tsx (cwd = artifact
  // root, no __dirname in ESM), the bundled CJS production server (__dirname =
  // <artifact>/dist), or scripts invoked from the workspace root.
  const cwd = process.cwd();
  const cjsDir = typeof __dirname !== "undefined" ? __dirname : null;
  const candidates = [
    join(cwd, "assets/rcc-logo.png"),
    join(cwd, "artifacts/api-server/assets/rcc-logo.png"),
    ...(cjsDir
      ? [
          join(cjsDir, "../assets/rcc-logo.png"),
          join(cjsDir, "../../assets/rcc-logo.png"),
        ]
      : []),
  ];
  for (const path of candidates) {
    try {
      cachedDefault = readFileSync(path);
      return cachedDefault;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export interface CompanyLogo {
  buffer: Buffer;
  contentType: string;
  isDefault: boolean;
}

async function readObjectBytes(objectPath: string): Promise<{ buffer: Buffer; contentType: string } | null> {
  try {
    const file = await storage.getObjectEntityFile(objectPath);
    const [metadata] = await file.getMetadata();
    const [bytes] = await file.download();
    return {
      buffer: bytes,
      contentType: (metadata.contentType as string) || "application/octet-stream",
    };
  } catch (err) {
    if (err instanceof ObjectNotFoundError) return null;
    console.warn("[companyLogo] Failed to read object", objectPath, err);
    return null;
  }
}

export async function getCompanyLogo(companyId: number | null | undefined): Promise<CompanyLogo> {
  if (companyId) {
    const [row] = await db
      .select({ logoUrl: companiesTable.logoUrl })
      .from(companiesTable)
      .where(eq(companiesTable.id, companyId));
    if (row?.logoUrl) {
      const data = await readObjectBytes(row.logoUrl);
      if (data) {
        return { buffer: data.buffer, contentType: data.contentType, isDefault: false };
      }
    }
  }
  const def = loadDefaultLogo();
  if (def) return { buffer: def, contentType: "image/png", isDefault: true };
  return { buffer: Buffer.alloc(0), contentType: "image/png", isDefault: true };
}

export async function tryDeleteLogoObject(objectPath: string | null | undefined): Promise<void> {
  if (!objectPath) return;
  try {
    const file = await storage.getObjectEntityFile(objectPath);
    await file.delete({ ignoreNotFound: true });
  } catch (err) {
    if (err instanceof ObjectNotFoundError) return;
    console.warn("[companyLogo] Failed to delete logo object", objectPath, err);
  }
}
