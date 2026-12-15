import { Link } from "wouter";
import { ArrowLeft, Bell, Check, CheckCircle2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useT, getCurrentLocale, LanguageToggleHeader } from "@/lib/i18n";
import {
  useWorkerNotifications,
  type WorkerNotification,
} from "@/hooks/use-worker-notifications";

// Localized relative-time formatter — mirrors relativeTimeShort on the
// worker dashboard (same wd.* keys) with a locale date fallback for
// anything older than a week.
function relativeTime(
  iso: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
  locale: string,
): string {
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diff / (1000 * 60));
  if (minutes < 1) return t("wd.justNow");
  if (minutes < 60) return t("wd.minutesAgo", { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("wd.hoursAgo", { n: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return t("wd.daysAgo", { n: days });
  return new Date(iso).toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

// The worker's notification inbox ("Important Tasks"). Lists every
// notification targeted at the authenticated worker, newest first, with
// unread rows visually distinct. Tapping an unread row marks it read;
// "Mark all read" clears the whole inbox (and therefore the bell badge —
// both share one query). Display-only by design: worker notifications
// don't deep-link anywhere yet, and delete/complete stay office-side.
export default function WorkerImportantTasks() {
  const t = useT();
  const locale = getCurrentLocale();
  const {
    notifications,
    isLoading,
    isError,
    unreadCount,
    hasUnread,
    markRead,
    markAllRead,
    markingAllRead,
  } = useWorkerNotifications({ poll: false });

  // The API already orders newest-first; re-sort defensively so optimistic
  // cache edits can never reorder the list underneath the worker.
  const sorted = [...notifications].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );

  return (
    <div className="min-h-screen bg-background pb-12">
      {/* Header — mirrors the worker lead-detail page chrome */}
      <div className="bg-card border-b border-border/50 px-4 py-3 flex items-center gap-3 sticky top-0 z-10">
        <Link href="/worker-portal/dashboard">
          <Button
            variant="ghost"
            size="icon"
            className="h-9 w-9"
            aria-label={t("wn.backAria")}
            data-testid="button-back-to-dashboard"
          >
            <ArrowLeft className="h-5 w-5" />
          </Button>
        </Link>
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-foreground truncate flex items-center gap-2">
            {t("wn.title")}
            {unreadCount > 0 && (
              <span
                className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-xs font-bold bg-[#5C1A0B]/15 text-[#5C1A0B]"
                data-testid="wn-unread-count"
              >
                {unreadCount}
              </span>
            )}
          </div>
          <div className="text-xs text-muted-foreground truncate">{t("wn.subtitle")}</div>
        </div>
        <LanguageToggleHeader />
      </div>

      <div className="p-4 max-w-2xl mx-auto space-y-3">
        {hasUnread && (
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="ghost"
              className="h-8 gap-1.5 text-xs text-muted-foreground hover:text-foreground"
              disabled={markingAllRead}
              onClick={markAllRead}
              data-testid="wn-mark-all-read"
            >
              {markingAllRead ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              {t("wn.markAllRead")}
            </Button>
          </div>
        )}

        {isLoading ? (
          Array(3)
            .fill(0)
            .map((_, i) => <Skeleton key={i} className="h-20 rounded-2xl" />)
        ) : isError ? (
          <div
            className="text-center py-12 text-sm text-muted-foreground"
            data-testid="wn-load-failed"
          >
            {t("wn.loadFailed")}
          </div>
        ) : sorted.length === 0 ? (
          <div className="text-center py-12 text-muted-foreground" data-testid="wn-empty">
            <Bell className="h-8 w-8 mx-auto mb-2 text-muted-foreground/40" />
            {t("wn.empty")}
          </div>
        ) : (
          sorted.map((n: WorkerNotification) => {
            const isUnread = !n.readAt;
            return (
              <div
                key={n.id}
                role={isUnread ? "button" : undefined}
                tabIndex={isUnread ? 0 : undefined}
                onClick={isUnread ? () => markRead(n.id) : undefined}
                onKeyDown={
                  isUnread
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          markRead(n.id);
                        }
                      }
                    : undefined
                }
                data-testid={`wn-item-${n.id}`}
                aria-label={isUnread ? t("wn.unread") : t("wn.read")}
                className={`rounded-2xl border p-4 flex items-start gap-3 transition-colors ${
                  isUnread
                    ? "cursor-pointer bg-[#5C1A0B]/[0.04] border-[#5C1A0B]/20 hover:bg-[#5C1A0B]/[0.08]"
                    : "bg-card border-border/50 opacity-70"
                }`}
              >
                <div className="relative shrink-0 mt-0.5">
                  <div
                    className={`h-8 w-8 rounded-full flex items-center justify-center ${
                      isUnread ? "bg-emerald-500/10" : "bg-muted"
                    }`}
                  >
                    <CheckCircle2
                      className={`h-4 w-4 ${
                        isUnread ? "text-emerald-600" : "text-muted-foreground"
                      }`}
                    />
                  </div>
                  {isUnread && (
                    <span
                      className="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-[#5C1A0B] border-2 border-background"
                      aria-hidden="true"
                      data-testid={`wn-unread-dot-${n.id}`}
                    />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div
                    className={`text-sm ${
                      isUnread
                        ? "font-semibold text-foreground"
                        : "font-normal text-muted-foreground"
                    }`}
                  >
                    {n.title}
                  </div>
                  {n.message && (
                    <p
                      className={`text-xs mt-0.5 ${
                        isUnread ? "text-muted-foreground" : "text-muted-foreground/70"
                      }`}
                    >
                      {n.message}
                    </p>
                  )}
                  <div className="mt-1.5 flex items-center gap-2">
                    <span className="text-[11px] text-muted-foreground/80">
                      {relativeTime(n.createdAt, t, locale)}
                    </span>
                    {!isUnread && (
                      <span className="text-[11px] text-muted-foreground/70">
                        {t("wn.read")}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
