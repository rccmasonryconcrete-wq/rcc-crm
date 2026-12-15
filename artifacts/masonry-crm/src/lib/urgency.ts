// Shared "traffic light" aging concept for pipeline cards (RTP leads,
// invoices): a card is green for its first two days, orange on the third
// day, and red (with an URGENT banner) once it has sat for 3+ days.
export type Urgency = "green" | "orange" | "red";

// Whole days elapsed since `since` (0 for missing/invalid dates, never
// negative so freshly created rows don't flash red on clock skew).
export function daysSince(since: string | Date | null | undefined): number {
  if (!since) return 0;
  const t = new Date(since).getTime();
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.floor((Date.now() - t) / 86_400_000));
}

export function urgencyFor(days: number): Urgency {
  if (days < 2) return "green";
  if (days < 3) return "orange";
  return "red";
}

export const URGENCY_CARD: Record<Urgency, string> = {
  green: "border-2 border-emerald-300 bg-emerald-50/40",
  orange: "border-2 border-orange-300 bg-orange-50/50",
  red: "border-2 border-red-400 bg-red-50/60",
};

export const URGENCY_HEADER: Record<Urgency, string> = {
  green: "bg-emerald-100/60 border-emerald-200/60",
  orange: "bg-orange-100/60 border-orange-200/60",
  red: "bg-red-100/70 border-red-200/70",
};

// Classes for the red URGENT banner strip across the top of a card.
export const URGENCY_BANNER_CLASS =
  "bg-red-600 text-white text-[10px] font-bold uppercase tracking-widest text-center py-1";
