import { AlertTriangle, Check, CheckCircle2, DollarSign, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  formatNotificationTime,
  type Notification,
} from "@/hooks/use-notifications";

type Props = {
  notification: Notification;
  onOpen: (n: Notification) => void;
  onDelete: (id: number) => void;
  onMarkRead?: (id: number) => void;
  onComplete?: (id: number) => void;
  onUncomplete?: (id: number) => void;
  completing?: boolean;
  deleting: boolean;
};

export function NotificationItem({
  notification,
  onOpen,
  onDelete,
  onMarkRead,
  onComplete,
  onUncomplete,
  completing,
  deleting,
}: Props) {
  const n = notification;
  const clickable = !!(n.relatedType && n.relatedId);
  const isAmbiguous = n.type === "lead_advance_ambiguous";
  // Task-style notifications carry a dedicated checkmark to mark them done
  // (e.g. "contractor payout due"). Completion is independent of read state.
  const isCompletable = n.type === "payout_due";
  const isCompleted = !!n.completedAt;
  const isUnread = !n.readAt;
  const ambiguousUnread = isAmbiguous && isUnread;
  const interactive = clickable || isUnread;

  const handleRowClick = interactive
    ? () => {
        if (clickable) {
          onOpen(n);
        } else if (isUnread && onMarkRead) {
          onMarkRead(n.id);
        }
      }
    : undefined;

  return (
    <div
      data-testid={`notification-item-${n.id}`}
      className={`flex items-start justify-between p-4 transition-colors group ${
        interactive ? "cursor-pointer" : ""
      } ${
        ambiguousUnread
          ? "bg-amber-50/60 dark:bg-amber-950/20 hover:bg-amber-100/60 dark:hover:bg-amber-900/30 border-l-4 border-amber-500"
          : isAmbiguous
            ? "bg-amber-50/20 dark:bg-amber-950/10 hover:bg-amber-50/40 dark:hover:bg-amber-950/20 border-l-4 border-amber-500/40"
            : isUnread
              ? "bg-[#5C1A0B]/[0.03] hover:bg-muted/30"
              : clickable
                ? "hover:bg-muted/30 opacity-70"
                : "opacity-70"
      }`}
      onClick={handleRowClick}
      aria-label={isUnread ? "Unread notification" : "Read notification"}
    >
      <div className="min-w-0 flex-1 flex items-start gap-3">
        <div className="relative shrink-0 mt-0.5">
          <div
            className={`h-8 w-8 rounded-full flex items-center justify-center ${
              ambiguousUnread
                ? "bg-amber-500/15"
                : isAmbiguous
                  ? "bg-amber-500/10"
                  : isCompletable
                    ? isCompleted
                      ? "bg-muted"
                      : "bg-emerald-500/10"
                    : isUnread
                      ? "bg-emerald-500/10"
                      : "bg-muted"
            }`}
          >
            {isAmbiguous ? (
              <AlertTriangle
                className={`h-4 w-4 ${isUnread ? "text-amber-600" : "text-amber-600/60"}`}
              />
            ) : isCompletable ? (
              <DollarSign
                className={`h-4 w-4 ${isCompleted ? "text-muted-foreground" : "text-emerald-600"}`}
              />
            ) : (
              <CheckCircle2
                className={`h-4 w-4 ${isUnread ? "text-emerald-600" : "text-muted-foreground"}`}
              />
            )}
          </div>
          {isUnread && (
            <span
              className="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-[#5C1A0B] border-2 border-card"
              aria-hidden="true"
            />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <h4
            className={`group-hover:text-primary transition-colors truncate ${
              isCompleted
                ? "font-normal text-muted-foreground line-through"
                : isUnread
                  ? "font-semibold text-foreground"
                  : "font-normal text-muted-foreground"
            }`}
          >
            {n.title}
          </h4>
          {n.message && (
            <p
              className={`text-xs mt-0.5 truncate ${
                isUnread ? "text-muted-foreground" : "text-muted-foreground/70"
              }`}
            >
              {n.message}
            </p>
          )}
          <div className="mt-1.5 flex items-center gap-2 flex-wrap">
            <p className="text-[11px] text-muted-foreground/80">
              {formatNotificationTime(n.createdAt)}
            </p>
            {ambiguousUnread && (
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700 dark:text-amber-300 bg-amber-500/10 px-2 py-0.5 rounded-full">
                Pick which lead to schedule →
              </span>
            )}
            {isCompleted && (
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 px-2 py-0.5 rounded-full">
                <Check className="h-3 w-3" />
                Completed
              </span>
            )}
            {!isUnread && !isCompleted && (
              <span className="text-[11px] text-muted-foreground/70">Read</span>
            )}
          </div>
        </div>
      </div>
      <div className="flex items-center gap-1 shrink-0">
        {isCompletable && (onComplete || onUncomplete) && (
          <Button
            size="sm"
            variant="ghost"
            className={`h-7 w-7 p-0 ${
              isCompleted
                ? "text-emerald-600 hover:text-emerald-700 hover:bg-emerald-500/10"
                : "text-muted-foreground hover:text-emerald-600 hover:bg-emerald-500/10"
            }`}
            disabled={completing}
            onClick={(e) => {
              e.stopPropagation();
              if (isCompleted) {
                onUncomplete?.(n.id);
              } else {
                onComplete?.(n.id);
              }
            }}
            aria-label={isCompleted ? "Mark payout not complete" : "Mark payout complete"}
            data-testid={`notification-complete-${n.id}`}
          >
            {completing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : isCompleted ? (
              <CheckCircle2 className="h-4 w-4 fill-emerald-500/15" />
            ) : (
              <Check className="h-4 w-4" />
            )}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="h-7 w-7 p-0 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
          disabled={deleting}
          onClick={(e) => {
            e.stopPropagation();
            onDelete(n.id);
          }}
          aria-label="Delete notification"
        >
          {deleting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <X className="h-3.5 w-3.5" />
          )}
        </Button>
      </div>
    </div>
  );
}
