import { Bell } from "lucide-react";
import { Link } from "wouter";
import { useT } from "@/lib/i18n";
import { useWorkerNotifications } from "@/hooks/use-worker-notifications";

// Header bell for the worker portal. Unlike the admin bell (a popover
// inbox), tapping this navigates to the dedicated "Important Tasks" page —
// the worker portal is mobile-first, so a full page beats a popover. The
// badge hides entirely at zero unread. This component owns the polling for
// the worker notifications query (see use-worker-notifications).
export function WorkerNotificationBell() {
  const t = useT();
  const { unreadCount } = useWorkerNotifications();

  return (
    <Link
      href="/worker-portal/tasks"
      aria-label={
        unreadCount > 0 ? t("wn.bellAriaUnread", { n: unreadCount }) : t("wn.bellAria")
      }
      data-testid="worker-notification-bell"
      className="relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors"
    >
      <Bell className="h-5 w-5" />
      {unreadCount > 0 && (
        <span
          className="absolute -top-0.5 -right-0.5 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-[#5C1A0B] text-white text-[10px] font-bold shadow-sm"
          data-testid="worker-notification-bell-count"
        >
          {unreadCount > 99 ? "99+" : unreadCount}
        </span>
      )}
    </Link>
  );
}
