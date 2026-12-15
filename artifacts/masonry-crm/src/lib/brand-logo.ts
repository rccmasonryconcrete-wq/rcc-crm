const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

/**
 * Public branding logo URL. Resolves to the uploaded company logo on the
 * server, or to the bundled default if none is set. Safe to use on
 * unauthenticated pages (login screen, customer portal, sign document, etc.).
 *
 * `version` is an opaque cache-buster — pass something like `Date.now()` or
 * the companyId after an upload/remove so the browser fetches a fresh logo.
 */
export function brandLogoUrl(version?: string | number | null): string {
  const v = version ? `?v=${encodeURIComponent(String(version))}` : "";
  return `${BASE}/api/branding/logo${v}`;
}

/**
 * Logo URL for a specific company. Used inside the admin app once we know
 * which tenant is logged in.
 */
export function companyLogoUrl(companyId: number | null | undefined, version?: string | number | null): string {
  if (!companyId) return brandLogoUrl(version);
  const v = version ? `&v=${encodeURIComponent(String(version))}` : "";
  return `${BASE}/api/branding/logo?company=${companyId}${v}`;
}
