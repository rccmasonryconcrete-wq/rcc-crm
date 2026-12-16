import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CreditCard, CheckCircle2, AlertTriangle } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { apiGet, apiSend } from "@/lib/api";
import { useT, useLocaleFormatters } from "@/lib/i18n";

export type BillingStatus = {
  enabled: boolean;
  exempt: boolean;
  status: string | null;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  hasAccess: boolean;
  canManage: boolean;
  trialDays: number;
  trialAvailable: boolean;
};

export const BILLING_STATUS_KEY = ["billing-status"];

export function useBillingStatus(opts?: { pollUntilActive?: boolean }) {
  return useQuery({
    queryKey: BILLING_STATUS_KEY,
    queryFn: () => apiGet<BillingStatus>("/billing/status"),
    staleTime: 60_000,
    retry: false,
    // Right after Stripe checkout the webhook may take a few seconds to
    // land; keep checking until the subscription shows up.
    refetchInterval: (q) =>
      opts?.pollUntilActive && q.state.data && !q.state.data.hasAccess ? 3000 : false,
  });
}

// Subscription page. Also shown in place of the whole app when the
// company's subscription is not active (see BillingGate in App.tsx).
export default function Billing({ locked = false }: { locked?: boolean }) {
  const t = useT();
  const { formatDate } = useLocaleFormatters();
  const justPaid =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("checkout") === "success";
  const { data, isLoading, error } = useBillingStatus({ pollUntilActive: justPaid });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  async function go(path: "/billing/checkout" | "/billing/portal") {
    setBusy(true);
    setActionError(null);
    try {
      const { url } = await apiSend<{ url: string }>(path, "POST");
      window.location.href = url;
    } catch (e) {
      setActionError((e as Error).message);
      setBusy(false);
    }
  }

  const statusLabel = (s: string | null) => {
    switch (s) {
      case "trialing": return t("billing.status.trialing");
      case "active": return t("billing.status.active");
      case "past_due": return t("billing.status.pastDue");
      case "canceled": return t("billing.status.canceled");
      case "unpaid": return t("billing.status.unpaid");
      case "incomplete":
      case "incomplete_expired": return t("billing.status.incomplete");
      default: return t("billing.status.none");
    }
  };

  return (
    <div className="max-w-xl mx-auto p-4 md:p-8 space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <CreditCard className="h-5 w-5" />
            {t("billing.title")}
          </CardTitle>
          <CardDescription>{t("billing.desc")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {isLoading && <p className="text-sm text-muted-foreground">{t("billing.loading")}</p>}
          {error && <p className="text-sm text-red-600">{(error as Error).message}</p>}

          {data && !data.enabled && (
            <p className="text-sm text-muted-foreground">{t("billing.notEnabled")}</p>
          )}

          {data && data.enabled && data.exempt && (
            <p className="flex items-center gap-2 text-sm">
              <CheckCircle2 className="h-4 w-4 text-green-600" />
              {t("billing.exempt")}
            </p>
          )}

          {data && data.enabled && !data.exempt && (
            <>
              {justPaid && !data.hasAccess && (
                <p className="text-sm text-muted-foreground">{t("billing.processing")}</p>
              )}
              {locked && !data.hasAccess && (
                <p className="flex items-start gap-2 text-sm text-amber-700">
                  <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                  {t("billing.locked")}
                </p>
              )}
              <div className="text-sm space-y-1">
                <p>
                  <span className="font-medium">{t("billing.statusLabel")}</span> {statusLabel(data.status)}
                </p>
                {data.status === "trialing" && data.trialEndsAt && (
                  <p>{t("billing.trialEnds", { date: formatDate(data.trialEndsAt) })}</p>
                )}
                {data.status === "active" && data.currentPeriodEnd && (
                  <p>
                    {data.cancelAtPeriodEnd
                      ? t("billing.endsOn", { date: formatDate(data.currentPeriodEnd) })
                      : t("billing.renewsOn", { date: formatDate(data.currentPeriodEnd) })}
                  </p>
                )}
                {data.status === "past_due" && <p className="text-amber-700">{t("billing.pastDueHelp")}</p>}
              </div>

              {!data.canManage && <p className="text-sm text-muted-foreground">{t("billing.askAdmin")}</p>}

              {data.canManage && !data.hasAccess && (
                <div className="space-y-2">
                  <p className="text-sm">
                    {data.trialAvailable
                      ? t("billing.planWithTrial", { days: data.trialDays })
                      : t("billing.plan")}
                  </p>
                  <Button onClick={() => go("/billing/checkout")} disabled={busy}>
                    {data.trialAvailable ? t("billing.startTrial") : t("billing.subscribe")}
                  </Button>
                </div>
              )}

              {data.canManage && data.hasAccess && (
                <Button variant="outline" onClick={() => go("/billing/portal")} disabled={busy}>
                  {t("billing.manage")}
                </Button>
              )}
              {actionError && <p className="text-sm text-red-600">{actionError}</p>}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
