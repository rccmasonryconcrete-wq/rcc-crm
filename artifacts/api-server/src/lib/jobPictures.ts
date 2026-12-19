import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import sharp from "sharp";

export const MAX_PICTURE_BYTES = 15 * 1024 * 1024;

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PICTURE_BYTES, files: 10 } });

/** Up to 10 pictures in the "pictures" field, with errors a person can read. */
export function receivePictures(req: Request, res: Response, next: NextFunction) {
  upload.array("pictures", 10)(req, res, (err: unknown) => {
    if (err) return void res.status(413).json({ error: "Those pictures are too large. Send up to 10 at a time, under 15 MB each." });
    next();
  });
}

/** Shrinks and re-encodes. This also drops location data phones hide in photos. */
export async function toStoredPicture(input: Buffer): Promise<Buffer> {
  return sharp(input, { limitInputPixels: 60_000_000 })
    .rotate()
    .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 75 })
    .toBuffer();
}

const secret = () => {
  const s = process.env.SESSION_SECRET;
  if (!s) throw new Error("SESSION_SECRET must be set to show pictures");
  return s;
};
const sign = (id: number, exp: number) => crypto.createHmac("sha256", secret()).update(`picture:${id}:${exp}`).digest("base64url");

/** A link that shows one picture for a day or two. Only handed out after an access check. */
export function pictureUrl(id: number): string {
  const day = 86_400_000;
  // Rounded so the same picture keeps the same address, and caches, all day.
  const exp = (Math.floor(Date.now() / day) + 2) * day;
  return `/api/job-pictures/${id}?exp=${exp}&sig=${sign(id, exp)}`;
}

export function pictureLinkValid(id: number, exp: number, sig: string): boolean {
  if (!Number.isSafeInteger(id) || !Number.isFinite(exp) || exp < Date.now()) return false;
  const a = Buffer.from(sign(id, exp));
  const b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
