// Helpers for quote-builder drafts stored in the estimates table.
//
// Admin-created quote drafts are marked with `_quoteData: true` in the
// draft's JSON `notes` blob and do NOT carry the `_customerRequest: true`
// flag (which the customer-facing request-info flow stamps onto its own
// drafts). Both kinds surface on the Dashboard's Drafts card, but they
// arrive via different queries and publish through different endpoints,
// so the distinction still matters.
export function isAdminCreatedDraft(est: { status: string; notes?: string | null }): boolean {
  if (est.status !== "draft") return false;
  const notes = est.notes;
  if (typeof notes !== "string" || notes.length === 0) return false;
  try {
    const parsed = JSON.parse(notes);
    if (!parsed || typeof parsed !== "object") return false;
    return parsed._quoteData === true && parsed._customerRequest !== true;
  } catch {
    return false;
  }
}

// A draft's site visit is overdue when its scheduled date is strictly
// before today (a visit scheduled for today is not "passed" yet). Dates
// are stored as plain "YYYY-MM-DD" strings, so a lexicographic compare
// is safe; anything malformed is treated as not overdue.
export function siteVisitDatePassed(
  siteVisitDate: string | null | undefined,
  todayIso: string,
): boolean {
  if (typeof siteVisitDate !== "string") return false;
  const date = siteVisitDate.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(todayIso)) return false;
  return date < todayIso;
}

// The "reached out" reminder flag lives inside the draft's JSON `notes`
// blob as `_reachedOut` (persisted via PUT /estimates/:id/reached-out).
export function draftReachedOut(notes: unknown): boolean {
  if (typeof notes !== "string" || notes.length === 0) return false;
  try {
    const parsed = JSON.parse(notes);
    return !!parsed && typeof parsed === "object" && parsed._reachedOut === true;
  } catch {
    return false;
  }
}
