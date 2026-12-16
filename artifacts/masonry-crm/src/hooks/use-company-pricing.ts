import { useEffect, useState } from "react";
import { apiGet } from "@/lib/api";
import type { CompanyPricing } from "@/lib/companyPricing";

// Loads the company's estimating numbers once per open calculator. Until
// they arrive (or if the request fails) the built-in defaults are used.
export function useCompanyPricing(enabled = true): CompanyPricing | undefined {
  const [pricing, setPricing] = useState<CompanyPricing | undefined>(undefined);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    apiGet<CompanyPricing>("/company-pricing")
      .then((p) => { if (!cancelled && p && typeof p === "object") setPricing(p); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [enabled]);
  return pricing;
}
