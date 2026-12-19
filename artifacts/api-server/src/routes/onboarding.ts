import { Router, type IRouter } from "express";
import multer from "multer";
import sharp from "sharp";
import { z } from "zod";
import { db, adminInvitesTable, companiesTable, companyLogosTable, estimatesTable, usersTable, workersTable } from "@workspace/db";
import { and, eq, sql } from "drizzle-orm";
import { billingEnabled, companyHasAccess } from "../lib/billing";
import { sendBrandedEmail } from "../lib/brandedEmail";
import { invalidateCompanyEmailIdentity } from "../lib/companyEmail";
import { DB_LOGO_URL } from "../lib/companyLogo";
import { getCompanyProfile, isHexColor, thankYouText, updateCompanyProfile } from "../lib/companyProfile";
import { getConnectStatus } from "../lib/connect";
import { quickbooksStatus } from "../lib/quickbooks";
import { requireOfficeAdmin } from "../lib/officeAdmin";
import { getTrustedPublicBaseUrl } from "../lib/publicBaseUrl";
import { validateBody } from "../lib/validateBody";

// Setup checklist and personalization. Sits before the subscription gate so
// a new contractor can open it before starting the trial.
const router: IRouter = Router();
router.use("/onboarding", requireOfficeAdmin);

async function loadCompany(companyId: number) {
  const [company] = await db.select().from(companiesTable).where(eq(companiesTable.id, companyId));
  return company ?? null;
}

// Steps the CRM can't check for itself.
const MANUAL_STEPS = ["share_form"] as const;

router.get("/onboarding/status", async (req, res) => {
  try {
    const companyId = req.user!.companyId!;
    const company = await loadCompany(companyId);
    if (!company) return void res.status(404).json({ error: "Company not found" });
    const profile = await getCompanyProfile(companyId);
    const stripe = await getConnectStatus(companyId, false);
    const quickbooks = await quickbooksStatus(companyId);
    const exists = async (q: Promise<unknown[]>) => (await q).length > 0;
    const hasTeam =
      (await exists(db.select({ id: workersTable.id }).from(workersTable).where(eq(workersTable.companyId, companyId)).limit(1))) ||
      (await exists(db.select({ id: adminInvitesTable.id }).from(adminInvitesTable).where(eq(adminInvitesTable.companyId, companyId)).limit(1)));
    const hasRequest = await exists(
      db.select({ id: estimatesTable.id }).from(estimatesTable)
        .where(and(eq(estimatesTable.companyId, companyId), sql`${estimatesTable.notes} LIKE '%"_websiteIntake":true%'`)).limit(1),
    );
    // required = needed before the CRM can do its main job for this company.
    const steps = [
      { key: "trial", required: true, done: companyHasAccess(company), hidden: !billingEnabled() || company.billingExempt },
      { key: "company", required: true, done: !!(company.phone?.trim() && company.email?.trim()) },
      { key: "brand", required: true, done: !!(company.logoUrl && profile.brandColor) },
      { key: "services", required: true, done: profile.services.length > 0 },
      { key: "test_email", required: true, done: !!profile.testEmailSentAt },
      { key: "payments", required: true, done: stripe.ready, hidden: !stripe.available },
      { key: "project_manager", required: true, done: profile.pmEnabled },
      { key: "share_form", required: true, done: hasRequest || profile.setupDone.includes("share_form") },
      { key: "quickbooks", required: false, done: quickbooks.connected, hidden: !quickbooks.available },
      { key: "team", required: false, done: hasTeam },
    ].filter((s) => !s.hidden).map(({ key, required, done }) => ({ key, required, done }));
    const needed = steps.filter((s) => s.required);
    res.json({
      steps,
      doneCount: needed.filter((s) => s.done).length,
      totalCount: needed.length,
      complete: needed.every((s) => s.done),
      dismissed: !!profile.setupDismissedAt,
      hasAccess: companyHasAccess(company),
      intakeUrl: `${getTrustedPublicBaseUrl(req)}/intake/${companyId}`,
      stripe,
    });
  } catch (err) {
    console.error("[onboarding] Status failed:", err);
    res.status(500).json({ error: "Could not load your setup list." });
  }
});

router.post("/onboarding/mark", async (req, res) => {
  const body = validateBody(req, res, z.object({ step: z.enum(MANUAL_STEPS), done: z.boolean() }));
  if (!body) return;
  const companyId = req.user!.companyId!;
  const current = (await getCompanyProfile(companyId)).setupDone.filter((s) => s !== body.step);
  await updateCompanyProfile(companyId, { setupDone: body.done ? [...current, body.step] : current });
  res.json({ ok: true });
});

router.post("/onboarding/dismiss", async (req, res) => {
  const body = validateBody(req, res, z.object({ dismissed: z.boolean() }));
  if (!body) return;
  await updateCompanyProfile(req.user!.companyId!, { setupDismissedAt: body.dismissed ? new Date() : null });
  res.json({ ok: true });
});

const optionalText = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable().optional();

const ProfileBody = z.object({
  name: z.string().trim().min(1, "Company name is required").max(160).optional(),
  phone: optionalText(80),
  email: z.union([z.string().trim().email("Enter a valid email address"), z.literal("").transform(() => null)]).nullable().optional(),
  website: optionalText(255),
  address: optionalText(255),
  emailDisplayName: optionalText(120),
  brandColor: z.string().refine(isHexColor, "Pick a color").nullable().optional(),
  services: z.array(z.string().trim().min(1).max(60)).max(40).optional(),
  serviceArea: optionalText(300),
  businessHours: optionalText(200),
  licenseNumber: optionalText(80),
  intakeHeadline: optionalText(120),
  thankYouMessage: optionalText(800),
  emailSignature: optionalText(500),
  depositPercent: z.number().int().min(0).max(100).optional(),
  pmEnabled: z.boolean().optional(),
  pmReminderDays: z.number().int().min(1).max(14).optional(),
  pmTone: z.enum(["friendly", "professional", "brief"]).optional(),
});

const COMPANY_FIELDS = ["name", "phone", "email", "website", "address", "emailDisplayName"] as const;

async function profileResponse(companyId: number) {
  const company = await loadCompany(companyId);
  const p = await getCompanyProfile(companyId);
  return {
    name: company?.name ?? "",
    phone: company?.phone ?? null,
    email: company?.email ?? null,
    website: company?.website ?? null,
    address: company?.address ?? null,
    emailDisplayName: company?.emailDisplayName ?? null,
    hasLogo: !!company?.logoUrl,
    brandColor: p.brandColor,
    services: p.services,
    serviceArea: p.serviceArea,
    businessHours: p.businessHours,
    licenseNumber: p.licenseNumber,
    intakeHeadline: p.intakeHeadline,
    thankYouMessage: p.thankYouMessage,
    thankYouDefault: thankYouText(company?.name ?? "", null, true),
    emailSignature: p.emailSignature,
    depositPercent: p.depositPercent,
    pmEnabled: p.pmEnabled,
    pmReminderDays: p.pmReminderDays,
    pmTone: p.pmTone,
  };
}

router.get("/onboarding/profile", async (req, res) => {
  res.json(await profileResponse(req.user!.companyId!));
});

router.patch("/onboarding/profile", async (req, res) => {
  const body = validateBody(req, res, ProfileBody);
  if (!body) return;
  try {
    const companyId = req.user!.companyId!;
    const companyValues: Record<string, unknown> = {};
    const profileValues: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) {
      if (value === undefined) continue;
      ((COMPANY_FIELDS as readonly string[]).includes(key) ? companyValues : profileValues)[key] = value;
    }
    if (body.pmEnabled !== undefined) {
      const before = await getCompanyProfile(companyId);
      // Work already under way when it is switched on stays quiet, so old
      // clients don't suddenly get emails.
      if (body.pmEnabled && !before.pmEnabled) profileValues.pmEnabledAt = new Date();
    }
    if (Object.keys(companyValues).length > 0) {
      await db.update(companiesTable).set({ ...companyValues, updatedAt: new Date() }).where(eq(companiesTable.id, companyId));
      invalidateCompanyEmailIdentity(companyId);
    }
    if (Object.keys(profileValues).length > 0) await updateCompanyProfile(companyId, profileValues);
    res.json(await profileResponse(companyId));
  } catch (err) {
    console.error("[onboarding] Save failed:", err);
    res.status(500).json({ error: "Could not save. Please try again." });
  }
});

const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

router.post("/onboarding/logo", (req, res, next) => {
  logoUpload.single("logo")(req, res, (err: unknown) => {
    if (err) return void res.status(413).json({ error: "That image is too large. Use one under 5 MB." });
    next();
  });
}, async (req, res) => {
  if (!req.file) return void res.status(400).json({ error: "Choose an image first." });
  let png: Buffer;
  try {
    // Re-encoding keeps files small and drops anything that isn't a picture.
    png = await sharp(req.file.buffer, { limitInputPixels: 50_000_000 })
      .rotate()
      .resize(800, 800, { fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer();
  } catch {
    return void res.status(415).json({ error: "That file isn't a picture we can read. Use PNG, JPG or WEBP." });
  }
  try {
    const companyId = req.user!.companyId!;
    const values = { contentType: "image/png", dataBase64: png.toString("base64"), updatedAt: new Date() };
    await db.insert(companyLogosTable).values({ companyId, ...values })
      .onConflictDoUpdate({ target: companyLogosTable.companyId, set: values });
    await db.update(companiesTable).set({ logoUrl: DB_LOGO_URL, updatedAt: new Date() }).where(eq(companiesTable.id, companyId));
    res.json({ logoUrl: DB_LOGO_URL });
  } catch (err) {
    console.error("[onboarding] Logo save failed:", err);
    res.status(500).json({ error: "Could not save the logo. Please try again." });
  }
});

router.post("/onboarding/test-email", async (req, res) => {
  const companyId = req.user!.companyId!;
  try {
    const company = await loadCompany(companyId);
    const [me] = await db.select({ email: usersTable.email }).from(usersTable)
      .where(and(eq(usersTable.id, String(req.user!.id)), eq(usersTable.companyId, companyId)));
    const to = company?.email?.trim() || me?.email;
    if (!company || !to) return void res.status(400).json({ error: "Add your company email first." });
    const profile = await getCompanyProfile(companyId);
    await sendBrandedEmail({
      companyId,
      to,
      subject: `Sample: what clients get from ${company.name}`,
      text: `Hi there,\n\n${thankYouText(company.name, profile.thankYouMessage, true)}`,
      button: { label: "See your project", url: getTrustedPublicBaseUrl(req) },
      baseUrl: getTrustedPublicBaseUrl(req),
    });
    await updateCompanyProfile(companyId, { testEmailSentAt: new Date() });
    res.json({ to });
  } catch (err) {
    console.error("[onboarding] Test email failed:", err);
    res.status(502).json({ error: "The email didn't go out. Email sending may not be set up on this CRM yet." });
  }
});

export default router;
