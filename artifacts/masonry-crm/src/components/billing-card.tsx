import { useEffect, useState } from "react";
import { CreditCard } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import { useToast } from "@/hooks/use-toast";
import { apiGet } from "@/lib/api";
import { openBilling, formatPrice, type BillingStatus } from "@/hooks/use-billing";

// Settings → Billing: plan status, subscribe, and Stripe's billing page.
export function BillingCard() {
  const t = useT();
  const { toast } = useToast();
  const [data, setData] = useState<BillingStatus | null>(null);
  const [busy, setBusy] = useState(false);

  // Plain fetch (not react-query) so this card also works where Settings is
  // rendered on its own. Failures just hide the card.
  const load = () => {
    apiGet<BillingStatus>("/billing/status")
      .then((d) => setData(d && typeof d.status === "string" ? d : null))
      .catch(() => setData(null));
  };
  useEffect(load, []);

  // Coming back from Stripe Checkout.
  useEffect(() => {
    const p = new URLSearchParams(window.location.search).get("billing");
    if (p === "success") {
      toast({ title: t("billing.thanks") });
      // The webhook may land a moment after the redirect.
      setTimeout(load, 2500);
    }
    if (p) window.history.replaceState(null, "", window.location.pathname);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!data) return null;

  const go = async (kind: "checkout" | "portal") => {
    setBusy(true);
    try {
      await openBilling(kind);
    } catch (err) {
      toast({ title: t("billing.error"), description: err instanceof Error ? err.message : "", variant: "destructive" });
      setBusy(false);
    }
  };

  const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : "");
  let line: string;
  switch (data.status) {
    case "exempt": line = t("billing.status.exempt"); break;
    case "active": line = t("billing.status.active", { date: fmtDate(data.currentPeriodEnd) }); break;
    case "past_due": line = t("billing.status.pastDue"); break;
    case "canceled": line = data.hasAccess ? t("billing.status.canceledUntil", { date: fmtDate(data.currentPeriodEnd) }) : t("billing.status.canceled"); break;
    default:
      line = data.hasSubscription
        ? t("billing.status.trialSubscribed", { date: fmtDate(data.trialEndsAt) })
        : data.hasAccess
          ? t("billing.status.trial", { days: String(data.trialDaysLeft ?? 0), date: fmtDate(data.trialEndsAt) })
          : t("billing.status.trialEnded");
  }

  return (
    <div id="billing" className="rounded-xl border bg-card p-6 space-y-4" data-testid="billing-card">
      <div className="flex items-center gap-3">
        <CreditCard className="h-5 w-5 text-primary" />
        <h2 className="text-lg font-semibold">{t("billing.title")}</h2>
      </div>
      <p className="text-sm">{line}</p>
      {data.aiUnlimited === false && data.aiLimit != null && (
        <p className="text-sm text-muted-foreground" data-testid="text-ai-usage">
          {t("billing.aiUsage", { used: String(data.aiUsed ?? 0), limit: String(data.aiLimit) })}
        </p>
      )}
      {data.status !== "exempt" && (
        <>
          <p className="text-sm text-muted-foreground">{t("billing.plan", { price: formatPrice(data.priceCents) })}</p>
          {!data.stripeConfigured ? (
            <p className="text-xs text-muted-foreground">{t("billing.notConfigured")}</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {!data.hasSubscription || data.status === "canceled" ? (
                <Button onClick={() => go("checkout")} disabled={busy} data-testid="button-subscribe">
                  {busy ? t("billing.opening") : t("billing.subscribe", { price: formatPrice(data.priceCents) })}
                </Button>
              ) : null}
              {data.hasSubscription && (
                <Button variant="outline" onClick={() => go("portal")} disabled={busy} data-testid="button-manage-billing">
                  {t("billing.manage")}
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
