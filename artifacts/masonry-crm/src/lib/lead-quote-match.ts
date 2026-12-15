// Pure helpers for matching a "new" lead to the published quote it should
// open. Kept free of React so the matching rules can be unit-tested.

export interface QuoteLike {
  estimateNumber?: string | number | null;
  status?: string | null;
  clientId?: number | null;
  clientEmail?: string | null;
  clientPhone?: string | null;
  total?: unknown;
  lineItems?: unknown;
  createdAt?: string | null;
}

export interface LeadLike {
  rccNumber?: string | null;
  email?: string | null;
  phone?: string | null;
}

export function normEmail(v?: string | null): string {
  return (v || "").trim().toLowerCase();
}

export function normPhone(v?: string | null): string {
  return (v || "").replace(/[^0-9]/g, "").slice(-10);
}

export function estTotalNum(est: { total?: unknown }): number {
  const n = Number(est?.total);
  return Number.isFinite(n) ? n : 0;
}

export function estHasItems(est: { lineItems?: unknown }): boolean {
  return Array.isArray(est?.lineItems) && est.lineItems.length > 0;
}

// A quote is "blank" when it has no money and no line items. We avoid linking
// a lead to one of these when a real quote is also available.
export function estIsBlank(est: { total?: unknown; lineItems?: unknown }): boolean {
  return estTotalNum(est) <= 0 && !estHasItems(est);
}

// Find the quote to show for a "new" lead.
//   1. Prefer the direct RCC link (matches estimateNumber).
//   2. Otherwise match a PUBLISHED quote by the client's email or phone.
//      Email is the strong identifier; a phone-only match is rejected when both
//      sides carry an email that disagrees (blocks shared family/office numbers
//      from mis-linking to the wrong person).
//   3. If the matches span more than one distinct client it's genuinely
//      ambiguous, so we return null rather than guess. Multiple quotes for the
//      SAME client is fine — we pick the best one (non-blank, then most recent).
export function findLinkedQuote<T extends QuoteLike>(
  lead: LeadLike,
  allEstimates: T[],
): T | null {
  const estimates = allEstimates || [];

  if (lead.rccNumber) {
    const byRcc = estimates.find(
      (e) => e.estimateNumber != null && String(e.estimateNumber) === String(lead.rccNumber),
    );
    if (byRcc) return byRcc;
  }

  const le = normEmail(lead.email);
  const lp = normPhone(lead.phone);
  if (!le && !lp) return null;

  const matches = estimates.filter((e) => {
    if (e.status !== "published") return false;
    const ee = normEmail(e.clientEmail);
    const ep = normPhone(e.clientPhone);
    const emailMatch = !!le && !!ee && le === ee;
    const phoneMatch = !!lp && ep.length === 10 && lp === ep;
    const emailsConflict = !!le && !!ee && le !== ee;
    if (emailMatch) return true;
    if (phoneMatch && !emailsConflict) return true;
    return false;
  });

  if (matches.length === 0) return null;

  const clientIds = new Set(matches.map((e) => e.clientId));
  if (clientIds.size > 1) return null;

  const sorted = [...matches].sort((a, b) => {
    const aBlank = estIsBlank(a);
    const bBlank = estIsBlank(b);
    if (aBlank !== bBlank) return aBlank ? 1 : -1;
    return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
  });
  return sorted[0] || null;
}
