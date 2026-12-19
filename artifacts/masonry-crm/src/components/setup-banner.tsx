import { useEffect } from "react";
import { Link, useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { apiSend } from "@/lib/api";
import { applyBrandColor } from "@/lib/brandColor";
import { SETUP_STATUS_KEY, useSetupProfile, useSetupStatus } from "@/lib/setup";
import { useT } from "@/lib/i18n";

// Colors the office app with the contractor's brand and, until setup is
// finished or hidden, reminds them on the Today screen.
export function SetupBanner() {
  const t = useT();
  const queryClient = useQueryClient();
  const [location] = useLocation();
  const { data: profile } = useSetupProfile();
  const { data } = useSetupStatus();
  useEffect(() => {
    applyBrandColor(profile?.brandColor);
    return () => applyBrandColor(null);
  }, [profile?.brandColor]);

  if (!data || data.complete || data.dismissed || location !== "/") return null;
  return (
    <div className="mb-6 rounded-lg border bg-card p-4" data-testid="setup-banner">
      <p className="text-sm font-medium">{t("setup.banner", { done: data.doneCount, total: data.totalCount })}</p>
      <Progress value={(data.doneCount / data.totalCount) * 100} className="my-3 h-2" />
      <div className="flex gap-2">
        <Button asChild size="sm"><Link href="/setup">{t("setup.banner.cta")}</Link></Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={async () => {
            await apiSend("/onboarding/dismiss", "POST", { dismissed: true }).catch(() => undefined);
            void queryClient.invalidateQueries({ queryKey: SETUP_STATUS_KEY });
          }}
        >
          {t("setup.banner.hide")}
        </Button>
      </div>
    </div>
  );
}
