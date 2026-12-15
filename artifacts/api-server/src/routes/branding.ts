import { Router, type IRouter, type Request, type Response } from "express";
import sharp from "sharp";
import { db, companiesTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { getCompanyLogo } from "../lib/companyLogo";

const router: IRouter = Router();

function parseCompanyIdParam(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Product-branding surfaces (home page, favicon, OG image, PWA icons, login
 * screens) must NOT fall back to any individual company's logo — the software
 * is multi-company, so without an explicit ?company= we always serve the
 * bundled RCC CRM product logo. Company logos are only served when a company
 * is explicitly requested.
 */
async function resolveRequestCompanyId(req: Request): Promise<number | null> {
  return parseCompanyIdParam(req.query.company);
}

function streamLogo(res: Response, logo: { buffer: Buffer; contentType: string; isDefault: boolean }, cacheSeconds = 300) {
  res.setHeader("Content-Type", logo.contentType);
  res.setHeader("Cache-Control", `public, max-age=${cacheSeconds}`);
  res.setHeader("Content-Length", String(logo.buffer.length));
  res.end(logo.buffer);
}

/**
 * Public branding metadata used by unauthenticated surfaces (login screen).
 */
router.get("/branding", async (req: Request, res: Response) => {
  const companyId = await resolveRequestCompanyId(req);
  if (!companyId) {
    res.json({ id: null, name: null, logoUrl: null });
    return;
  }
  const [row] = await db
    .select({ id: companiesTable.id, name: companiesTable.name, logoUrl: companiesTable.logoUrl })
    .from(companiesTable)
    .where(eq(companiesTable.id, companyId));
  res.json({
    id: row?.id ?? null,
    name: row?.name ?? null,
    // Don't leak the raw object path — clients always use the streaming endpoint.
    logoUrl: row?.logoUrl ? `/api/branding/logo?company=${row.id}` : null,
  });
});

/**
 * Streams the resolved company's logo (or the bundled default).
 */
router.get("/branding/logo", async (req: Request, res: Response) => {
  const companyId = await resolveRequestCompanyId(req);
  const logo = await getCompanyLogo(companyId);
  streamLogo(res, logo);
});

/** Same as /branding/logo, but with sane caching for favicons. */
router.get("/branding/favicon", async (req: Request, res: Response) => {
  const companyId = await resolveRequestCompanyId(req);
  const logo = await getCompanyLogo(companyId);
  streamLogo(res, logo, 600);
});

/** Open Graph preview image. */
router.get("/branding/og-image", async (req: Request, res: Response) => {
  const companyId = await resolveRequestCompanyId(req);
  const logo = await getCompanyLogo(companyId);
  streamLogo(res, logo, 600);
});

const ICON_SIZES = [192, 512] as const;
type IconSize = (typeof ICON_SIZES)[number];
const MASKABLE_BACKGROUND = "#5C1A0B";

async function renderIcon(buffer: Buffer, size: IconSize, maskable: boolean): Promise<Buffer> {
  if (maskable) {
    // Maskable icons should keep important content within the inner ~80% safe zone
    // (the OS may crop the outer area to any shape). Fit the logo into that safe
    // area, centered on the brand-colored background.
    const safe = Math.round(size * 0.8);
    const resized = await sharp(buffer, { failOn: "none" })
      .resize(safe, safe, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer();
    return sharp({
      create: {
        width: size,
        height: size,
        channels: 4,
        background: MASKABLE_BACKGROUND,
      },
    })
      .composite([{ input: resized, gravity: "center" }])
      .png()
      .toBuffer();
  }
  return sharp(buffer, { failOn: "none" })
    .resize(size, size, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png()
    .toBuffer();
}

async function serveIcon(req: Request, res: Response, size: IconSize, maskable: boolean) {
  const companyId = await resolveRequestCompanyId(req);
  const logo = await getCompanyLogo(companyId);
  try {
    const png = await renderIcon(logo.buffer, size, maskable);
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=600");
    res.setHeader("Content-Length", String(png.length));
    res.end(png);
  } catch (err) {
    console.warn("[branding] Failed to render PWA icon", { size, maskable, err });
    // Fall back to the raw logo bytes so the manifest still resolves to something.
    streamLogo(res, logo, 600);
  }
}

router.get("/branding/icon-192.png", (req, res) => serveIcon(req, res, 192, false));
router.get("/branding/icon-512.png", (req, res) => serveIcon(req, res, 512, false));
router.get("/branding/icon-maskable-512.png", (req, res) => serveIcon(req, res, 512, true));

/** Stream a specific company's logo by id (used for direct lookups). */
router.get("/companies/:id/logo", async (req: Request, res: Response) => {
  const id = parseCompanyIdParam(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid company id" });
    return;
  }
  const logo = await getCompanyLogo(id);
  streamLogo(res, logo);
});

export default router;
