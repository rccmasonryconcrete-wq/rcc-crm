import { useState, useSyncExternalStore } from "react";
import { RefreshCw, X } from "lucide-react";
import { useLang } from "@/lib/i18n";
import {
  applyPwaUpdate,
  isPwaUpdateReady,
  subscribeToPwaUpdate,
} from "@/lib/pwa-update";

// Small fixed banner shown when a newly published version of the app has
// been downloaded by the service worker and is waiting to take over.
// Tapping "Update" applies it and reloads the page once; dismissing keeps
// the current version until the app is next fully reopened. Styling matches
// the PWA install prompt banner.
export function PwaUpdateBanner() {
  const { t } = useLang();
  const updateReady = useSyncExternalStore(
    subscribeToPwaUpdate,
    isPwaUpdateReady,
    () => false,
  );
  const [updating, setUpdating] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  if (!updateReady || dismissed) return null;

  const handleUpdate = async () => {
    if (updating) return;
    setUpdating(true);
    try {
      await applyPwaUpdate();
    } catch {
      // Reload didn't happen — let the user try again.
      setUpdating(false);
    }
  };

  return (
    <div
      className="fixed bottom-4 left-4 right-4 z-50 mx-auto max-w-md animate-in slide-in-from-bottom-4 duration-300 md:left-auto md:right-6 md:max-w-sm"
      data-testid="banner-pwa-update"
    >
      <div className="flex items-center gap-3 rounded-xl border border-border bg-card p-4 shadow-lg">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary">
          <RefreshCw
            className={`h-5 w-5 text-primary-foreground ${updating ? "animate-spin" : ""}`}
          />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-card-foreground">
            {t("pwa.updateReady")}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("pwa.updateReadyDesc")}
          </p>
        </div>
        <button
          onClick={handleUpdate}
          disabled={updating}
          className="shrink-0 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-70"
          data-testid="button-pwa-update"
        >
          {updating ? t("pwa.updating") : t("pwa.updateNow")}
        </button>
        <button
          onClick={() => setDismissed(true)}
          className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          aria-label={t("pwa.updateDismiss")}
          data-testid="button-pwa-update-dismiss"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
