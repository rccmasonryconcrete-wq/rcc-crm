import { db, companiesTable } from "@workspace/db";
import { eq } from "drizzle-orm";

/**
 * Per-company branding identity for every client-facing surface (emails,
 * PDFs, public pages, marketing content). All white-labeled content must
 * source its company name / phone / address / etc. from here instead of
 * hardcoding RCC's details.
 *
 * Legacy behavior is preserved for the original RCC company: its DB row
 * predates per-company branding and has empty contact fields, so when the
 * company IS RCC (or there is no company context at all — legacy paths)
 * the historical RCC constants fill any blanks. Non-RCC companies never
 * inherit RCC's details: empty fields simply render nothing.
 */
export interface CompanyIdentity {
  companyId: number | null;
  /** Client-facing display name. */
  name: string;
  /** Short brand reference used inside prose ("RCC" for RCC, else the name). */
  shortName: string;
  phone: string | null;
  email: string | null;
  /** Public website (legacy RCC only — not stored per company). */
  website: string | null;
  address: string | null;
  /** From-name for emails; falls back to the company name. */
  emailDisplayName: string;
  logoUrl: string | null;
  /** True for the original RCC company (and legacy no-company contexts). */
  isRcc: boolean;
}

// Historical RCC branding, kept ONLY for the original RCC company (whose
// company row predates these fields) and legacy code paths with no company
// context. Never rendered for any other company.
const RCC = {
  name: "RCC Masonry & Concrete",
  // Single office line by owner request (the old second cell number was
  // removed); the hours note travels with the number everywhere it renders.
  phone: "(224) 441-5284 (Office: 7am\u20133pm)",
  email: "Rccmanagement@outlook.com",
  website: "rccmasonryconcrete.com",
  address: "28932 IL-120 Lakemoor IL",
};

function trimmedOrNull(v: string | null | undefined): string | null {
  const t = (v ?? "").trim();
  return t || null;
}

/** The original company: name starts with the standalone word "RCC". */
export function isRccCompanyName(name: string | null | undefined): boolean {
  return /^rcc\b/i.test((name ?? "").trim());
}

export async function getCompanyIdentity(
  companyId: number | null | undefined,
): Promise<CompanyIdentity> {
  let row:
    | {
        name: string;
        phone: string | null;
        website: string | null;
        address: string | null;
        email: string | null;
        emailDisplayName: string | null;
        logoUrl: string | null;
      }
    | undefined;
  if (companyId) {
    [row] = await db
      .select({
        name: companiesTable.name,
        phone: companiesTable.phone,
        website: companiesTable.website,
        address: companiesTable.address,
        email: companiesTable.email,
        emailDisplayName: companiesTable.emailDisplayName,
        logoUrl: companiesTable.logoUrl,
      })
      .from(companiesTable)
      .where(eq(companiesTable.id, companyId));
  }

  if (!row) {
    // No company context (legacy single-tenant paths) — original behavior.
    return {
      companyId: companyId ?? null,
      name: RCC.name,
      shortName: "RCC",
      phone: RCC.phone,
      email: RCC.email,
      website: RCC.website,
      address: RCC.address,
      emailDisplayName: RCC.name,
      logoUrl: null,
      isRcc: true,
    };
  }

  const name = trimmedOrNull(row.name) ?? RCC.name;
  const isRcc = isRccCompanyName(name);
  return {
    companyId: companyId ?? null,
    name,
    shortName: isRcc ? "RCC" : name,
    phone: trimmedOrNull(row.phone) ?? (isRcc ? RCC.phone : null),
    email: trimmedOrNull(row.email) ?? (isRcc ? RCC.email : null),
    website: trimmedOrNull(row.website) ?? (isRcc ? RCC.website : null),
    address: trimmedOrNull(row.address) ?? (isRcc ? RCC.address : null),
    emailDisplayName: trimmedOrNull(row.emailDisplayName) ?? name,
    logoUrl: trimmedOrNull(row.logoUrl),
    isRcc,
  };
}

/**
 * Contact lines for PDF/HTML headers, in the order the legacy RCC header
 * rendered them: phone(s), email, website, address. Empty fields are
 * omitted entirely.
 */
export function identityContactLines(identity: CompanyIdentity): string[] {
  return [
    identity.phone,
    identity.email,
    identity.website,
    identity.address,
  ].filter((l): l is string => !!l);
}

/**
 * The centered brand line drawn in PDF page footers. RCC keeps its
 * historical tagline; other companies show their own name.
 */
export function identityFooterLine(identity: CompanyIdentity): string {
  return identity.isRcc ? "RCC Masonry • Concrete • Asphalt" : identity.name;
}
