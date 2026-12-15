import { useState } from "react";
import { AlertTriangle, Bell, Check, Inbox, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { NotificationItem } from "@/components/notification-item";
import { useNotifications, useOpenNotification } from "@/hooks/use-notifications";

export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const {
    notifications,
    isLoading,
    unreadCount,
    ambiguousCount,
    hasUnread,
    deleteNotification,
    deletingNotificationId,
    clearAll,
    clearingAll,
    markRead,
    markAllRead,
    markingAllRead,
    completeNotification,
    uncompleteNotification,
    completingNotificationId,
  } = useNotifications();
  const openNotification = useOpenNotification();

  const total = notifications.length;
  const hasAmbiguous = ambiguousCount > 0;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative h-9 w-9 rounded-full text-muted-foreground hover:text-foreground"
          aria-label={
            unreadCount > 0
              ? `Notifications (${unreadCount} unread${hasAmbiguous ? `, ${ambiguousCount} need review` : ""})`
              : "Notifications"
          }
          data-testid="notification-bell"
        >
          <Bell className="h-5 w-5" />
          {unreadCount > 0 && (
            <span
              className={`absolute -top-0.5 -right-0.5 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-bold shadow-sm ${
                hasAmbiguous
                  ? "bg-amber-500 text-white animate-pulse"
                  : "bg-[#5C1A0B] text-white"
              }`}
              data-testid="notification-bell-count"
            >
              {unreadCount > 99 ? "99+" : unreadCount}
            </span>
          )}
          {hasAmbiguous && (
            <span className="sr-only">{ambiguousCount} need review</span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-[360px] max-w-[calc(100vw-1.5rem)] p-0 overflow-hidden"
        data-testid="notification-bell-popover"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-secondary/30">
          <div className="flex items-center gap-2">
            <Inbox className="w-4 h-4 text-[#5C1A0B]" />
            <span className="font-semibold text-sm">Inbox</span>
            {unreadCount > 0 && (
              <span className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-xs font-bold bg-[#5C1A0B]/15 text-[#5C1A0B]">
                {unreadCount}
              </span>
            )}
            {hasAmbiguous && (
              <span
                className="inline-flex items-center gap-1 h-5 px-2 rounded-full text-[11px] font-bold bg-amber-500 text-white animate-pulse shadow-sm"
                title={`${ambiguousCount} signed quote${ambiguousCount > 1 ? "s" : ""} need${ambiguousCount > 1 ? "" : "s"} a lead chosen`}
              >
                <AlertTriangle className="h-3 w-3" />
                {ambiguousCount} need{ambiguousCount > 1 ? "" : "s"} review
              </span>
            )}
          </div>
          {total > 0 && (
            <div className="flex items-center gap-1">
              {hasUnread && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 gap-1 text-xs text-muted-foreground hover:text-foreground"
                  disabled={markingAllRead}
                  onClick={markAllRead}
                  data-testid="notification-bell-mark-all-read"
                >
                  {markingAllRead ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Check className="h-3 w-3" />
                  )}
                  Mark all read
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                className="h-7 gap-1 text-xs text-muted-foreground hover:text-destructive"
                disabled={clearingAll}
                onClick={clearAll}
                data-testid="notification-bell-clear-all"
              >
                {clearingAll ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Trash2 className="h-3 w-3" />
                )}
                Clear
              </Button>
            </div>
          )}
        </div>
        <div className="max-h-[420px] overflow-y-auto divide-y divide-border">
          {isLoading ? (
            <div className="p-6 text-center">
              <Loader2 className="h-5 w-5 animate-spin mx-auto text-muted-foreground" />
            </div>
          ) : total === 0 ? (
            <div className="p-8 text-center text-sm text-muted-foreground">
              <Bell className="h-8 w-8 mx-auto mb-2 text-muted-foreground/40" />
              You're all caught up.
            </div>
          ) : (
            notifications.map((n) => (
              <NotificationItem
                key={n.id}
                notification={n}
                onOpen={(item) => {
                  setOpen(false);
                  openNotification(item);
                }}
                onDelete={deleteNotification}
                onMarkRead={markRead}
                onComplete={completeNotification}
                onUncomplete={uncompleteNotification}
                completing={completingNotificationId === n.id}
                deleting={deletingNotificationId === n.id}
              />
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
