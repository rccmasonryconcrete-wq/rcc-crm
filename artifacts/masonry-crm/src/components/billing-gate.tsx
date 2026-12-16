import { useState, type ReactNode } from "react";
import { Link } from "wouter";
import { Lock, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import { useToast } from "@/hooks/use-toast";
import { useBillingStatus, openBilling, formatPrice } from "@/hooks/use-billing";

// Wraps the office side of the app: shows the trial countdown, and locks the
// screens once a trial or subscription has ended. The crew app is not wrapped.
export function BillingGate({ isAdmin, children }: { isAdmin: boolean; children: ReactNode }) {
  const t = useT();
  const { toast } = useToast();
  const { data } = useBillingStatus();
  const [busy, setBusy] = useState(false);

  const subscribe = async () => {
    setBusy(true);
    try {
      await openBilling("checkout");
    } catch (err) {
      toast({ title: t("billing.error"), description: err instanceof Error ? err.message : "", variant: "destructive" });
      setBusy(false);
    }
  };

  if (data && data.enforced && !data.hasAccess) {
    return (
      <div className="min-h-[70vh] flex items-center justify-center p-6" data-testid="billing-locked">
        <div className="max-w-md w-full rounded-2xl border bg-card p-8 text-center space-y-4 shadow-sm">
          <Lock className="h-10 w-10 text-primary mx-auto" />
          <h1 className="text-2xl font-bold">
            {data.status === "trialing" ? t("billing.lock.trialTitle") : t("billing.lock.endedTitle")}
          </h1>
          <p className="text-muted-foreground">
            {isAdmin ? t("billing.lock.adminBody", { price: formatPrice(data.priceCents) }) : t("billing.lock.crewBody")}
          </p>
          {isAdmin && (
            <Button className="w-full h-11" onClick={subscribe} disabled={busy || !data.stripeConfigured} data-testid="button-subscribe-locked">
              {busy ? t("billing.opening") : t("billing.subscribe", { price: formatPrice(data.priceCents) })}
            </Button>
          )}
          {isAdmin && data.hasSubscription && (
            <Button variant="outline" className="w-full" onClick={() => openBilling("portal").catch(() => {})}>
              {t("billing.manage")}
            </Button>
          )}
          <p className="text-xs text-muted-foreground">{t("billing.lock.dataSafe")}</p>
        </div>
      </div>
    );
  }

  const showTrialBanner =
    isAdmin && data?.enforced && data.status === "trialing" && !data.hasSubscription && data.trialDaysLeft != null;

  return (
    <>
      {showTrialBanner && (
        <div className="mb-4 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 flex flex-wrap items-center gap-3 text-sm" data-testid="trial-banner">
          <Sparkles className="h-4 w-4 text-primary shrink-0" />
          <span className="flex-1 min-w-[12rem]">
            {data!.trialDaysLeft === 1
              ? t("billing.banner.oneDay")
              : t("billing.banner.days", { days: String(data!.trialDaysLeft) })}
          </span>
          <Link href="/settings#billing">
            <Button size="sm" variant="outline">{t("billing.banner.cta")}</Button>
          </Link>
        </div>
      )}
      {children}
    </>
  );
}
