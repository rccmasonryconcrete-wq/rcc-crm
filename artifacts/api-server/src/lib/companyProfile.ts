import { db, companyProfilesTable, type CompanyProfile } from "@workspace/db";
import { eq } from "drizzle-orm";

export const DEFAULT_BRAND_COLOR = "#1F3A5F";

export type ProfileValues = Omit<CompanyProfile, "createdAt" | "updatedAt">;

export function defaultProfile(companyId: number): ProfileValues {
  return {
    companyId,
    brandColor: null,
    services: [],
    serviceArea: null,
    businessHours: null,
    licenseNumber: null,
    intakeHeadline: null,
    thankYouMessage: null,
    emailSignature: null,
    depositPercent: 25,
    setupDone: [],
    setupDismissedAt: null,
    testEmailSentAt: null,
    stripeAccountId: null,
    stripeChargesEnabled: false,
    stripePayoutsEnabled: false,
    stripeDetailsSubmitted: false,
    pmEnabled: false,
    pmEnabledAt: null,
    pmReminderDays: 3,
    pmTone: "friendly",
  };
}

export async function getCompanyProfile(companyId: number): Promise<ProfileValues> {
  const [row] = await db
    .select()
    .from(companyProfilesTable)
    .where(eq(companyProfilesTable.companyId, companyId))
    .limit(1);
  return { ...defaultProfile(companyId), ...(row ?? {}) };
}

export async function updateCompanyProfile(
  companyId: number,
  values: Partial<Omit<ProfileValues, "companyId">>,
): Promise<void> {
  const updatedAt = new Date();
  await db
    .insert(companyProfilesTable)
    .values({ companyId, ...values, updatedAt })
    .onConflictDoUpdate({ target: companyProfilesTable.companyId, set: { ...values, updatedAt } });
}

export function isHexColor(v: string): boolean {
  return /^#[0-9a-f]{6}$/i.test(v);
}

// Black or white, whichever reads better on the given color.
export function readableOn(hex: string): "#FFFFFF" | "#111111" {
  const lin = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const lum = 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
  return 1.05 / (lum + 0.05) >= (lum + 0.05) / 0.0533 ? "#FFFFFF" : "#111111";
}

// The note a client sees after the request form, and gets as a first email.
export function thankYouText(companyName: string, custom: string | null, byEmail: boolean): string {
  if (custom?.trim()) return custom.trim().replace(/\{company\}/gi, companyName);
  return byEmail
    ? `Thanks for reaching out to ${companyName}! We got your request and we're on it. All updates about your quote will come by email, so keep an eye on your inbox, and check your spam folder just in case.`
    : `Thanks for reaching out to ${companyName}! We got your request and we're on it.`;
}
