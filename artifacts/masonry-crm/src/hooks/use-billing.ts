import { useQuery } from "@tanstack/react-query";
import { apiGet, apiSend } from "@/lib/api";

export type BillingStatus = {
  status: "trialing" | "active" | "past_due" | "canceled" | "exempt" | string;
  hasAccess: boolean;
  trialEndsAt: string | null;
  trialDaysLeft: number | null;
  currentPeriodEnd: string | null;
  enforced: boolean;
  stripeConfigured: boolean;
  priceCents: number;
  hasSubscription: boolean;
  aiUsed?: number;
  aiLimit?: number;
  aiUnlimited?: boolean;
};

export const BILLING_QUERY_KEY = ["billing-status"];

export function useBillingStatus(enabled = true) {
  return useQuery({
    queryKey: BILLING_QUERY_KEY,
    queryFn: () => apiGet<BillingStatus>("/billing/status"),
    enabled,
    staleTime: 60 * 1000,
    retry: false,
  });
}

// Sends the admin to Stripe's secure checkout or billing page.
export async function openBilling(kind: "checkout" | "portal"): Promise<void> {
  const { url } = await apiSend<{ url: string }>(`/billing/${kind}`, "POST", {});
  if (url) window.location.href = url;
}

export function formatPrice(cents: number): string {
  return `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}
