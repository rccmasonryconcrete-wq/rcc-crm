import { useState, useRef } from "react";
import {
  useListScheduleEntries,
  useCreateScheduleEntry,
  getListScheduleEntriesQueryKey,
  useListJobs,
  getListJobsQueryKey,
  useUpdateJob,
  useUpdateScheduleEntry,
  ApiError,
  type StaleWriteConflict,
  type Job,
  type ScheduleEntry,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { PageHeader } from "@/components/layout";
import { useT, useLocaleFormatters } from "@/lib/i18n";
import { statusAfterReschedule } from "@/lib/jobStatus";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogFooter } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
} from "@/components/ui/alert-dialog";
import { Plus, Clock, ChevronLeft, ChevronRight, CalendarDays, LayoutGrid, ArrowLeft, X as XIcon } from "lucide-react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  format,
  startOfWeek,
  endOfWeek,
  eachDayOfInterval,
  startOfMonth,
  endOfMonth,
  addMonths,
  subMonths,
  addWeeks,
  subWeeks,
  isSameMonth,
  isToday,
} from "date-fns";
import { motion, AnimatePresence } from "framer-motion";

const scheduleSchema = z.object({
  title: z.string().min(1, "Title required"),
  jobId: z.coerce.number().optional().nullable(),
  date: z.string().min(1, "Date required"),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  type: z.string().default("job"),
  crew: z.string().optional(),
});

type ScheduleFormValues = z.infer<typeof scheduleSchema>;
type ViewMode = "month" | "week";

const EVENT_COLORS: Record<string, string> = {
  delivery: "bg-red-900/10 border-red-300 text-red-900 dark:text-red-200 dark:border-red-700",
  inspection: "bg-rose-500/10 border-rose-300 text-rose-900 dark:text-rose-200 dark:border-rose-700",
  site_visit: "bg-violet-500/10 border-violet-300 text-violet-900 dark:text-violet-200 dark:border-violet-700",
  job: "bg-primary/10 border-primary/30 text-foreground",
};

const EVENT_DOTS: Record<string, string> = {
  delivery: "bg-[#7B1F1F]",
  inspection: "bg-rose-500",
  site_visit: "bg-violet-500",
  job: "bg-primary",
};

export default function Schedule() {
  const t = useT();
  const { formatDate } = useLocaleFormatters();
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("month");
  const [currentDate, setCurrentDate] = useState(new Date());
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [draggedEntry, setDraggedEntry] = useState<ScheduleEntry | null>(null);
  const [dragOverDate, setDragOverDate] = useState<string | null>(null);
  // Touch-friendly "tap to move" mode: native HTML5 drag does not fire on touch
  // devices, so tapping an event arms it and the next day tap reschedules it.
  const [movingEntry, setMovingEntry] = useState<ScheduleEntry | null>(null);
  // Long-press support: on touch devices a sustained press on an event "lifts"
  // it (visual feedback) and then arms it for moving, mirroring tap-to-move.
  const [liftedEntryId, setLiftedEntryId] = useState<number | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressFiredRef = useRef(false);
  const touchStartPosRef = useRef<{ x: number; y: number } | null>(null);
  const [pendingReschedule, setPendingReschedule] = useState<
    | { kind: "job"; job: Job; newDate: string }
    | { kind: "entry"; entry: ScheduleEntry; newDate: string }
    | null
  >(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const { data: entries } = useListScheduleEntries();
  const { data: jobs } = useListJobs();
  const createMutation = useCreateScheduleEntry();
  const updateJobMutation = useUpdateJob();
  const updateEntryMutation = useUpdateScheduleEntry();
  const isReschedulePending = updateJobMutation.isPending || updateEntryMutation.isPending;

  const form = useForm<ScheduleFormValues>({
    resolver: zodResolver(scheduleSchema),
    defaultValues: { title: "", date: format(new Date(), "yyyy-MM-dd"), type: "job", crew: "" },
  });

  const onSubmit = (data: ScheduleFormValues) => {
    createMutation.mutate(
      { data },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListScheduleEntriesQueryKey() });
          setIsDialogOpen(false);
          form.reset();
        },
      }
    );
  };

  function navigateBack() {
    setCurrentDate(viewMode === "month" ? subMonths(currentDate, 1) : subWeeks(currentDate, 1));
  }

  function navigateForward() {
    setCurrentDate(viewMode === "month" ? addMonths(currentDate, 1) : addWeeks(currentDate, 1));
  }

  function goToToday() {
    setCurrentDate(new Date());
  }

  function getEventsForDay(dateStr: string) {
    return entries?.filter((e) => e.date === dateStr) || [];
  }

  function handleDayClick(dateStr: string) {
    if (selectedDate === dateStr) {
      setSelectedDate(null);
    } else {
      setSelectedDate(dateStr);
    }
  }

  function addEventOnDate(dateStr: string) {
    form.reset({ title: "", date: dateStr, type: "job", crew: "" });
    setIsDialogOpen(true);
  }

  // A schedule entry maps to a real job we can move only when it came from a
  // job (fromJob) and we can find that job in the jobs list.
  function findJobForEntry(entry: { jobId?: number | null; fromJob?: boolean }) {
    if (!entry.fromJob || entry.jobId == null) return null;
    return jobs?.find((j) => j.id === entry.jobId) ?? null;
  }

  function handleEntryDragStart(entry: ScheduleEntry) {
    setDraggedEntry(entry);
  }

  function handleEntryDragEnd() {
    setDraggedEntry(null);
    setDragOverDate(null);
  }

  // Decide how a given entry should be rescheduled onto dateStr. Shared by the
  // mouse drag-and-drop path and the touch tap-to-move path so both honor the
  // same same-day no-op and startDate-only contract.
  function resolveReschedule(entry: ScheduleEntry, dateStr: string) {
    // Dropping onto the same day is a no-op.
    if ((entry.date ?? "").trim() === dateStr) return;
    // Job-derived entries move via the job's startDate; manually-created
    // schedule rows (deliveries, inspections, internal events) move via the
    // schedule entry's own date.
    const job = findJobForEntry(entry);
    if (job) {
      setPendingReschedule({ kind: "job", job, newDate: dateStr });
    } else {
      setPendingReschedule({ kind: "entry", entry, newDate: dateStr });
    }
  }

  function handleDayDrop(dateStr: string) {
    const entry = draggedEntry;
    setDraggedEntry(null);
    setDragOverDate(null);
    if (!entry) return;
    resolveReschedule(entry, dateStr);
  }

  // Touch entry point: arm an event so the next day tap reschedules it. Close
  // the selected-day panel so the calendar grid (the move targets) is visible.
  function beginMove(entry: ScheduleEntry) {
    setMovingEntry(entry);
    setSelectedDate(null);
  }

  function cancelMove() {
    setMovingEntry(null);
  }

  // Long-press gesture (touch only). Holding an event for ~450ms lifts it and
  // arms it for moving, the same outcome as a tap. A finger drag beyond a small
  // threshold (i.e. scrolling) or an early release cancels the press.
  function clearLongPress() {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    setLiftedEntryId(null);
    touchStartPosRef.current = null;
  }

  function handleEntryTouchStart(e: React.TouchEvent, entry: ScheduleEntry) {
    const touch = e.touches[0];
    touchStartPosRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
    longPressFiredRef.current = false;
    setLiftedEntryId(entry.id);
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      longPressFiredRef.current = true;
      setLiftedEntryId(null);
      beginMove(entry);
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        navigator.vibrate(30);
      }
    }, 450);
  }

  function handleEntryTouchMove(e: React.TouchEvent) {
    const start = touchStartPosRef.current;
    const touch = e.touches[0];
    if (!start || !touch) return;
    if (Math.abs(touch.clientX - start.x) > 10 || Math.abs(touch.clientY - start.y) > 10) {
      clearLongPress();
    }
  }

  // Tap-to-move handler. After a long-press has already armed the event, the
  // synthetic click that follows touchend is swallowed so it does not re-fire.
  function handleEntryClick(e: React.MouseEvent, entry: ScheduleEntry) {
    e.stopPropagation();
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      return;
    }
    beginMove(entry);
  }

  // A day tap either places an armed event (move mode) or opens the day panel.
  function handleDayTap(dateStr: string) {
    if (movingEntry) {
      const entry = movingEntry;
      setMovingEntry(null);
      resolveReschedule(entry, dateStr);
      return;
    }
    handleDayClick(dateStr);
  }

  // Confirming a drag (or click-driven prompt) reschedules the dragged item.
  // Job entries set startDate only — no schedule row — so the job yields exactly
  // one virtual calendar entry on the new day. Schedule entries update their own
  // date via the update-schedule-entry mutation.
  function confirmReschedule() {
    if (!pendingReschedule) return;
    if (pendingReschedule.kind === "job") {
      confirmRescheduleJob(pendingReschedule.job, pendingReschedule.newDate);
    } else {
      confirmRescheduleEntry(pendingReschedule.entry, pendingReschedule.newDate);
    }
  }

  function confirmRescheduleJob(job: Job, newDate: string) {
    updateJobMutation.mutate(
      {
        id: job.id,
        data: {
          title: job.title,
          clientId: job.clientId,
          // jobType and status MUST be echoed back: the update schema
          // defaults them ("concrete"/"pending") when omitted, which would
          // silently reset a scheduled job on drag-reschedule.
          // statusAfterReschedule keeps the badge in sync with the
          // date-driven Scheduled/In Progress split.
          jobType: job.jobType,
          status: statusAfterReschedule(job, newDate),
          startDate: newDate || null,
          expectedUpdatedAt: job.updatedAt,
        },
      },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
          queryClient.invalidateQueries({ queryKey: getListScheduleEntriesQueryKey() });
          setPendingReschedule(null);
          toast({
            title: t("jobspage.jobRescheduled"),
            description: t("schedule.jobRescheduledDesc", {
              title: job.title,
              date: formatDate(new Date(newDate + "T12:00:00"), { month: "short", day: "numeric" }),
            }),
          });
        },
        onError: (err) => {
          setPendingReschedule(null);
          if (err instanceof ApiError && err.status === 409) {
            const body = err.data as StaleWriteConflict | null;
            if (body?.code === "stale_write") {
              queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
              queryClient.invalidateQueries({ queryKey: getListScheduleEntriesQueryKey() });
            }
          }
          toast({
            title: t("jobspage.couldNotRescheduleJob"),
            description: err instanceof Error ? err.message : t("status.failed"),
            variant: "destructive",
          });
        },
      },
    );
  }

  function confirmRescheduleEntry(entry: ScheduleEntry, newDate: string) {
    updateEntryMutation.mutate(
      {
        id: entry.id,
        data: {
          jobId: entry.jobId ?? null,
          clientId: entry.clientId ?? null,
          title: entry.title,
          date: newDate,
          startTime: entry.startTime ?? null,
          endTime: entry.endTime ?? null,
          crew: entry.crew ?? null,
          notes: entry.notes ?? null,
          type: entry.type,
          expectedUpdatedAt: entry.updatedAt,
        },
      },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListScheduleEntriesQueryKey() });
          setPendingReschedule(null);
          toast({
            title: t("schedule.eventRescheduled"),
            description: t("schedule.eventRescheduledDesc", {
              title: entry.title,
              date: formatDate(new Date(newDate + "T12:00:00"), { month: "short", day: "numeric" }),
            }),
          });
        },
        onError: (err) => {
          setPendingReschedule(null);
          if (err instanceof ApiError && err.status === 409) {
            const body = err.data as StaleWriteConflict | null;
            if (body?.code === "stale_write") {
              queryClient.invalidateQueries({ queryKey: getListScheduleEntriesQueryKey() });
            }
          }
          toast({
            title: t("schedule.couldNotRescheduleEvent"),
            description: err instanceof Error ? err.message : t("status.failed"),
            variant: "destructive",
          });
        },
      },
    );
  }

  const monthStart = startOfMonth(currentDate);
  const monthEnd = endOfMonth(currentDate);
  const calendarStart = startOfWeek(monthStart);
  const calendarEnd = endOfWeek(monthEnd);
  const monthDays = eachDayOfInterval({ start: calendarStart, end: calendarEnd });

  const weekStart = startOfWeek(currentDate);
  const weekEnd = endOfWeek(currentDate);
  const weekDays = eachDayOfInterval({ start: weekStart, end: weekEnd });

  const headerLabel =
    viewMode === "month"
      ? formatDate(currentDate, { month: "long", year: "numeric" })
      : `${formatDate(weekStart, { month: "short", day: "numeric" })} - ${formatDate(weekEnd, { month: "short", day: "numeric", year: "numeric" })}`;

  const selectedEvents = selectedDate ? getEventsForDay(selectedDate) : [];

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full h-full flex flex-col">
      <PageHeader title={t("page.schedule.title")} description={t("page.schedule.desc")}>
        <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <DialogTrigger asChild>
            <Button onClick={() => form.reset()} className="bg-primary hover:bg-primary/90 text-white rounded-xl">
              <Plus className="mr-2 h-4 w-4" /> {t("schedule.addEvent")}
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-[500px] rounded-2xl p-6 border-border/50 shadow-2xl max-h-[90vh] overflow-y-auto">
            <DialogHeader className="mb-4">
              <DialogTitle className="text-2xl font-display">{t("schedule.newEvent")}</DialogTitle>
            </DialogHeader>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
              <div className="space-y-2">
                <label className="text-sm font-medium">{t("schedule.eventTitle")}</label>
                <Input {...form.register("title")} className="bg-background rounded-xl h-11" placeholder={t("schedule.titlePlaceholder")} />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">{t("schedule.linkToJob")}</label>
                <Select onValueChange={(val) => form.setValue("jobId", val === "__none__" ? null : Number(val))}>
                  <SelectTrigger className="bg-background rounded-xl h-11">
                    <SelectValue placeholder={t("schedule.selectJob")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">{t("schedule.noneInternal")}</SelectItem>
                    {jobs?.map((j) => (
                      <SelectItem key={j.id} value={String(j.id)}>
                        {j.title}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t("schedule.date")}</label>
                  <Input type="date" {...form.register("date")} className="bg-background rounded-xl h-11" />
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t("schedule.type")}</label>
                  <Select onValueChange={(val) => form.setValue("type", val)} defaultValue="job">
                    <SelectTrigger className="bg-background rounded-xl h-11">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="job">{t("schedule.typeJobWork")}</SelectItem>
                      <SelectItem value="delivery">{t("schedule.typeDelivery")}</SelectItem>
                      <SelectItem value="inspection">{t("schedule.typeInspection")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t("schedule.startTime")}</label>
                  <Input type="time" {...form.register("startTime")} className="bg-background rounded-xl h-11" />
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium">{t("schedule.crew")}</label>
                  <Input {...form.register("crew")} className="bg-background rounded-xl h-11" placeholder={t("schedule.crewPlaceholder")} />
                </div>
              </div>
              <DialogFooter className="pt-4">
                <Button type="submit" disabled={createMutation.isPending} className="w-full rounded-xl h-11 bg-primary">
                  {t("schedule.saveEvent")}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </PageHeader>

      <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Button variant="outline" size="icon" className="rounded-xl h-9 w-9" onClick={navigateBack}>
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button variant="outline" size="sm" className="rounded-xl h-9 px-4 font-medium" onClick={goToToday}>
            {t("common.today")}
          </Button>
          <Button variant="outline" size="icon" className="rounded-xl h-9 w-9" onClick={navigateForward}>
            <ChevronRight className="h-4 w-4" />
          </Button>
          <h2 className="text-lg font-display font-semibold ml-2">{headerLabel}</h2>
        </div>
        <div className="flex items-center bg-secondary/50 rounded-xl p-1 border border-border/50">
          <button
            onClick={() => setViewMode("month")}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium transition-all ${
              viewMode === "month" ? "bg-background shadow-sm text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <LayoutGrid className="h-3.5 w-3.5" /> {t("schedule.month")}
          </button>
          <button
            onClick={() => setViewMode("week")}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium transition-all ${
              viewMode === "week" ? "bg-background shadow-sm text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <CalendarDays className="h-3.5 w-3.5" /> {t("schedule.week")}
          </button>
        </div>
      </div>

      {movingEntry && (
        <div className="flex items-center justify-between gap-3 mb-3 px-4 py-2.5 rounded-xl bg-primary/10 border border-primary/30 text-sm">
          <span className="font-medium text-foreground truncate">
            {t("schedule.moveHint", { title: movingEntry.title })}
          </span>
          <Button variant="ghost" size="sm" className="rounded-lg h-7 px-3 shrink-0" onClick={cancelMove}>
            {t("common.cancel")}
          </Button>
        </div>
      )}

      <div className="flex gap-4 flex-1 min-h-0 relative">
        <AnimatePresence mode="wait">
          {viewMode === "month" && (
            <motion.div
              key={`month-${format(currentDate, "yyyy-MM")}`}
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -20 }}
              transition={{ duration: 0.15 }}
              className={`flex-1 bg-card rounded-2xl shadow-sm border border-border/50 overflow-hidden flex flex-col ${selectedDate ? "hidden md:flex" : ""}`}
            >
              <div className="grid grid-cols-7 border-b border-border/50 bg-secondary/30">
                {weekDays.map((day) => (
                  <div key={format(day, "yyyy-MM-dd")} className="p-2 text-center text-xs font-semibold text-muted-foreground uppercase tracking-wide border-r border-border/50 last:border-r-0">
                    {formatDate(day, { weekday: "short" })}
                  </div>
                ))}
              </div>
              <div className="flex-1 grid grid-cols-7 auto-rows-fr">
                {monthDays.map((day) => {
                  const dateStr = format(day, "yyyy-MM-dd");
                  const dayEvents = getEventsForDay(dateStr);
                  const inMonth = isSameMonth(day, currentDate);
                  const today = isToday(day);
                  const isSelected = selectedDate === dateStr;

                  const isDropTarget =
                    (draggedEntry != null && dragOverDate === dateStr) ||
                    (movingEntry != null && (movingEntry.date ?? "").trim() !== dateStr);

                  return (
                    <div
                      key={dateStr}
                      data-testid={`cal-day-${dateStr}`}
                      onClick={() => handleDayTap(dateStr)}
                      onDragOver={(e) => {
                        if (draggedEntry == null) return;
                        e.preventDefault();
                        if (dragOverDate !== dateStr) setDragOverDate(dateStr);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        handleDayDrop(dateStr);
                      }}
                      className={`border-r border-b border-border/30 last:border-r-0 p-1.5 cursor-pointer transition-colors min-h-[80px] ${
                        !inMonth ? "bg-muted/20" : ""
                      } ${
                        isDropTarget
                          ? "bg-primary/10 ring-2 ring-primary ring-inset"
                          : isSelected
                            ? "bg-primary/5 ring-2 ring-primary/30 ring-inset"
                            : "hover:bg-secondary/40"
                      }`}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span
                          className={`text-xs font-medium w-6 h-6 flex items-center justify-center rounded-full ${
                            today
                              ? "bg-primary text-primary-foreground"
                              : inMonth
                                ? "text-foreground"
                                : "text-muted-foreground/40"
                          }`}
                        >
                          {format(day, "d")}
                        </span>
                        {dayEvents.length > 0 && (
                          <div className="flex gap-0.5">
                            {dayEvents.slice(0, 3).map((e, i) => (
                              <div key={i} className={`w-1.5 h-1.5 rounded-full ${EVENT_DOTS[e.type || "job"] || EVENT_DOTS.job}`} />
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="space-y-0.5">
                        {dayEvents.slice(0, 2).map((event) => {
                          return (
                            <div
                              key={event.id}
                              data-testid={`cal-event-${event.id}`}
                              draggable
                              onDragStart={() => handleEntryDragStart(event)}
                              onDragEnd={handleEntryDragEnd}
                              onClick={(e) => handleEntryClick(e, event)}
                              onTouchStart={(e) => handleEntryTouchStart(e, event)}
                              onTouchMove={handleEntryTouchMove}
                              onTouchEnd={clearLongPress}
                              onTouchCancel={clearLongPress}
                              title={t("schedule.moveTitle")}
                              className={`px-1.5 py-0.5 rounded text-[10px] font-medium truncate border cursor-grab active:cursor-grabbing select-none transition-transform ${
                                liftedEntryId === event.id ? "scale-105 shadow-lg ring-2 ring-primary z-10 relative" : ""
                              } ${
                                movingEntry?.id === event.id ? "ring-2 ring-primary ring-inset" : ""
                              } ${EVENT_COLORS[event.type || "job"] || EVENT_COLORS.job}`}
                            >
                              {event.title}
                            </div>
                          );
                        })}
                        {dayEvents.length > 2 && (
                          <div className="text-[10px] text-muted-foreground pl-1">{t("schedule.moreEvents", { n: dayEvents.length - 2 })}</div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </motion.div>
          )}
          {viewMode === "week" && (
            <motion.div
              key={`week-${format(weekStart, "yyyy-MM-dd")}`}
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -20 }}
              transition={{ duration: 0.15 }}
              className={`flex-1 bg-card rounded-2xl shadow-sm border border-border/50 overflow-hidden flex flex-col ${selectedDate ? "hidden md:flex" : ""}`}
            >
              <div className="grid grid-cols-7 border-b border-border/50 bg-secondary/30">
                {weekDays.map((day) => {
                  const today = isToday(day);
                  return (
                    <div key={format(day, "yyyy-MM-dd")} className="p-3 text-center border-r border-border/50 last:border-r-0">
                      <div className="text-xs font-semibold text-muted-foreground uppercase">{formatDate(day, { weekday: "short" })}</div>
                      <div
                        className={`text-xl font-display mt-1 ${
                          today
                            ? "bg-primary text-primary-foreground w-8 h-8 rounded-full flex items-center justify-center mx-auto"
                            : "text-foreground"
                        }`}
                      >
                        {format(day, "d")}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="flex-1 grid grid-cols-7">
                {weekDays.map((day) => {
                  const dateStr = format(day, "yyyy-MM-dd");
                  const dayEvents = getEventsForDay(dateStr);
                  const isSelected = selectedDate === dateStr;

                  const isDropTarget =
                    (draggedEntry != null && dragOverDate === dateStr) ||
                    (movingEntry != null && (movingEntry.date ?? "").trim() !== dateStr);

                  return (
                    <div
                      key={dateStr}
                      data-testid={`cal-day-${dateStr}`}
                      onClick={() => handleDayTap(dateStr)}
                      onDragOver={(e) => {
                        if (draggedEntry == null) return;
                        e.preventDefault();
                        if (dragOverDate !== dateStr) setDragOverDate(dateStr);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        handleDayDrop(dateStr);
                      }}
                      className={`border-r border-border/50 last:border-r-0 p-2 space-y-2 min-h-[200px] cursor-pointer transition-colors ${
                        isDropTarget
                          ? "bg-primary/10 ring-2 ring-primary ring-inset"
                          : isSelected
                            ? "bg-primary/5 ring-2 ring-primary/30 ring-inset"
                            : "hover:bg-secondary/30"
                      }`}
                    >
                      {dayEvents.map((event) => {
                        return (
                          <div
                            key={event.id}
                            data-testid={`cal-event-${event.id}`}
                            draggable
                            onDragStart={() => handleEntryDragStart(event)}
                            onDragEnd={handleEntryDragEnd}
                            onClick={(e) => handleEntryClick(e, event)}
                            onTouchStart={(e) => handleEntryTouchStart(e, event)}
                            onTouchMove={handleEntryTouchMove}
                            onTouchEnd={clearLongPress}
                            onTouchCancel={clearLongPress}
                            title={t("schedule.moveTitle")}
                            className={`p-2 rounded-lg text-xs border shadow-sm cursor-grab active:cursor-grabbing select-none transition-transform ${
                              liftedEntryId === event.id ? "scale-105 shadow-lg ring-2 ring-primary z-10 relative" : ""
                            } ${
                              movingEntry?.id === event.id ? "ring-2 ring-primary ring-inset" : ""
                            } ${EVENT_COLORS[event.type || "job"] || EVENT_COLORS.job}`}
                          >
                            <div className="font-bold truncate">{event.title}</div>
                            {event.startTime && (
                              <div className="mt-1 flex items-center opacity-80">
                                <Clock className="w-3 h-3 mr-1" />
                                {event.startTime}
                              </div>
                            )}
                            {event.clientName && <div className="mt-0.5 truncate opacity-80">{event.clientName}</div>}
                          </div>
                        );
                      })}
                      {dayEvents.length === 0 && (
                        <div className="h-full flex items-center justify-center">
                          <span className="text-[10px] text-muted-foreground/30">{t("table.noEvents")}</span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {selectedDate && (
            <motion.div
              initial={{ opacity: 0, width: 0 }}
              animate={{ opacity: 1, width: "auto" }}
              exit={{ opacity: 0, width: 0 }}
              transition={{ duration: 0.2 }}
              className="overflow-hidden md:w-auto w-full absolute md:relative inset-0 md:inset-auto z-10"
            >
              <div className="w-full md:w-[320px] bg-card rounded-2xl shadow-sm border border-border/50 p-4 h-full flex flex-col">
                <div className="flex items-center justify-between mb-4">
                  <div className="flex items-center gap-2">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="rounded-lg h-8 w-8 md:hidden"
                      onClick={() => setSelectedDate(null)}
                    >
                      <ArrowLeft className="h-4 w-4" />
                    </Button>
                    <h3 className="font-display font-semibold text-lg">
                      {formatDate(new Date(selectedDate + "T12:00:00"), { weekday: "long", month: "short", day: "numeric" })}
                    </h3>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="rounded-lg h-7 px-2 text-xs"
                      onClick={() => addEventOnDate(selectedDate)}
                    >
                      <Plus className="h-3 w-3 mr-1" /> {t("btn.add")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="rounded-lg h-7 w-7 hidden md:flex"
                      onClick={() => setSelectedDate(null)}
                    >
                      <XIcon className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                {selectedEvents.length === 0 ? (
                  <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground">
                    <CalendarDays className="h-10 w-10 mb-3 opacity-20" />
                    <p className="text-sm">{t("table.noEventsScheduled")}</p>
                    <Button
                      variant="outline"
                      size="sm"
                      className="mt-3 rounded-xl"
                      onClick={() => addEventOnDate(selectedDate)}
                    >
                      <Plus className="h-3.5 w-3.5 mr-1.5" /> {t("schedule.addEvent")}
                    </Button>
                  </div>
                ) : (
                  <div className="flex-1 overflow-y-auto space-y-3">
                    {selectedEvents.map((event) => (
                      <div
                        key={event.id}
                        className={`p-3 rounded-xl border ${EVENT_COLORS[event.type || "job"] || EVENT_COLORS.job}`}
                      >
                        <div className="font-semibold text-sm">{event.title}</div>
                        {event.startTime && (
                          <div className="mt-1.5 flex items-center text-xs opacity-70">
                            <Clock className="w-3 h-3 mr-1.5" />
                            {event.startTime}
                            {event.endTime && ` - ${event.endTime}`}
                          </div>
                        )}
                        {event.clientName && (
                          <div className="mt-1 text-xs opacity-70">{event.clientName}</div>
                        )}
                        {event.notes && (
                          <div className="mt-2 text-xs opacity-60 line-clamp-2">{event.notes}</div>
                        )}
                        {event.crew && (
                          <div className="mt-1 text-xs opacity-70">{t("schedule.crewLabel", { crew: event.crew })}</div>
                        )}
                        <div className="mt-2 flex items-center gap-1.5 flex-wrap">
                          <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium ${
                            event.type === "delivery"
                              ? "bg-red-100 text-red-900 dark:bg-red-900/30 dark:text-red-300"
                              : event.type === "inspection"
                                ? "bg-rose-100 text-rose-800 dark:bg-rose-900/30 dark:text-rose-300"
                                : event.type === "site_visit"
                                  ? "bg-violet-100 text-violet-900 dark:bg-violet-900/30 dark:text-violet-300"
                                  : "bg-primary/10 text-primary"
                          }`}>
                            {event.type === "delivery" ? t("schedule.badgeDelivery") : event.type === "inspection" ? t("schedule.typeInspection") : event.type === "site_visit" ? t("schedule.typeSiteVisit") : t("schedule.typeJobWork")}
                          </span>
                          {event.fromJob && (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300">
                              {t("schedule.scheduledJob")}
                            </span>
                          )}
                          {event.jobStatus && (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300">
                              {event.jobStatus}
                            </span>
                          )}
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          className="mt-3 w-full rounded-lg h-8 text-xs"
                          onClick={() => beginMove(event)}
                        >
                          <CalendarDays className="h-3.5 w-3.5 mr-1.5" /> {t("schedule.move")}
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <AlertDialog open={!!pendingReschedule} onOpenChange={(open) => { if (!open) setPendingReschedule(null); }}>
        <AlertDialogContent className="rounded-2xl">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingReschedule?.kind === "entry" ? t("schedule.confirmRescheduleEvent") : t("schedule.confirmReschedule")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingReschedule &&
                t("schedule.confirmRescheduleDesc", {
                  title: pendingReschedule.kind === "job" ? pendingReschedule.job.title : pendingReschedule.entry.title,
                  date: formatDate(new Date(pendingReschedule.newDate + "T12:00:00"), { weekday: "long", month: "short", day: "numeric" }),
                })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-xl" disabled={isReschedulePending}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              className="rounded-xl bg-primary"
              disabled={isReschedulePending}
              onClick={(e) => { e.preventDefault(); confirmReschedule(); }}
            >
              {isReschedulePending ? t("jobspage.reschedulingJob") : t("jobspage.reschedule")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </motion.div>
  );
}
