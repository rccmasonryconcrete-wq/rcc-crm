import { useQuery } from "@tanstack/react-query";
import { DEFAULT_SUB_PAYOUT_PERCENT } from "@/lib/payout";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

// The company's suggested sub payout percent (Settings → Business rules).
// Falls back to the default 61% while loading or if the request fails.
export function useSubPayoutPercent(): number {
  const { data } = useQuery({
    queryKey: ["company-current-settings", "subPayoutPercent"],
    queryFn: async () => {
      const res = await fetch(`${BASE}/api/companies/current`, { credentials: "include" });
      if (!res.ok) return null;
      const body = (await res.json()) as { subPayoutPercent?: number | null };
      return typeof body.subPayoutPercent === "number" ? body.subPayoutPercent : null;
    },
    staleTime: 5 * 60 * 1000,
  });
  return data ?? DEFAULT_SUB_PAYOUT_PERCENT;
}
