import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, MapPin, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { PMPageShell, pmFetch } from "./worker-pm-shared";
import { useLocaleFormatters, useT } from "@/lib/i18n";

interface CalendarLead {
  id: number;
  firstName: string;
  lastName: string;
  rccNumber: string | null;
  address: string | null;
  projectType: string | null;
  projectedStartDate: string | null;
  stage: string;
  assignedWorkerId: number | null;
  assignedWorkerName: string | null;
}

// Full company calendar — month grid keyed by projectedStartDate. PMs
// can see every scheduled job across all crews. Tap a day to drill in.
export default function WorkerPMCalendar() {
  const t = useT();
  const { locale } = useLocaleFormatters();
  const [month, setMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const [selectedDay, setSelectedDay] = useState<string | null>(null);

  const { data: leads, isLoading } = useQuery<CalendarLead[]>({
    queryKey: ["pm-calendar"],
    queryFn: () => pmFetch<CalendarLead[]>("/worker-portal/pm/calendar"),
  });

  const byDay = new Map<string, CalendarLead[]>();
  const undated: CalendarLead[] = [];
  for (const lead of leads ?? []) {
    if (lead.projectedStartDate) {
      const key = lead.projectedStartDate.slice(0, 10);
      const arr = byDay.get(key) ?? [];
      arr.push(lead);
      byDay.set(key, arr);
    } else {
      undated.push(lead);
    }
  }

  const year = month.getFullYear();
  const monthIdx = month.getMonth();
  const startWeekday = new Date(year, monthIdx, 1).getDay();
  const daysInMonth = new Date(year, monthIdx + 1, 0).getDate();
  const todayKey = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  })();

  const cells: (number | null)[] = [];
  for (let i = 0; i < startWeekday; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);
  while (cells.length % 7 !== 0) cells.push(null);

  const monthLabel = month.toLocaleDateString(locale, { month: "long", year: "numeric" });
  const dayKey = (d: number) =>
    `${year}-${String(monthIdx + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const selectedLeads = selectedDay ? (byDay.get(selectedDay) ?? []) : [];

  return (
    <PMPageShell title={t("pmCal.title")}>
      <div className="space-y-3">
        <div className="flex items-center justify-between py-2">
          <div>
            <h2 className="text-lg font-bold text-foreground font-display" data-testid="text-pm-cal-month">
              {monthLabel}
            </h2>
            <p className="text-sm text-muted-foreground">{t("pmCal.subtitle")}</p>
          </div>
          <div className="flex items-center gap-1">
            <Button variant="outline" size="icon" className="h-9 w-9 rounded-xl" data-testid="button-pm-cal-prev"
              onClick={() => setMonth(new Date(year, monthIdx - 1, 1))}>
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button variant="outline" size="sm" className="h-9 rounded-xl text-xs px-3" data-testid="button-pm-cal-today"
              onClick={() => { const d = new Date(); setMonth(new Date(d.getFullYear(), d.getMonth(), 1)); }}>
              {t("common.today")}
            </Button>
            <Button variant="outline" size="icon" className="h-9 w-9 rounded-xl" data-testid="button-pm-cal-next"
              onClick={() => setMonth(new Date(year, monthIdx + 1, 1))}>
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>

        <div className="bg-card rounded-2xl border border-border/50 shadow-sm overflow-hidden">
          <div className="grid grid-cols-7 text-[11px] font-semibold text-muted-foreground bg-muted/40 border-b border-border/50">
            {t("common.weekdayShort").split(",").map((d, i) => (
              <div key={i} className="py-2 text-center">{d}</div>
            ))}
          </div>
          <div className="grid grid-cols-7">
            {cells.map((d, i) => {
              if (d === null) {
                return <div key={i} className="aspect-square border-t border-r border-border/30 last:border-r-0" />;
              }
              const key = dayKey(d);
              const dayLeads = byDay.get(key);
              const count = dayLeads?.length ?? 0;
              const isToday = key === todayKey;
              const isSelected = key === selectedDay;
              return (
                <button
                  key={i}
                  type="button"
                  onClick={() => setSelectedDay(isSelected ? null : key)}
                  disabled={count === 0}
                  data-testid={`pm-cell-day-${d}`}
                  className={[
                    "aspect-square border-t border-r border-border/30 last:border-r-0",
                    "flex flex-col items-center justify-center gap-1 text-xs transition-colors",
                    count > 0 ? "hover:bg-yellow-50 dark:hover:bg-yellow-950/30 cursor-pointer" : "cursor-default",
                    isSelected ? "bg-yellow-100 dark:bg-yellow-950/50" : "",
                  ].filter(Boolean).join(" ")}
                >
                  <span
                    className={[
                      "inline-flex items-center justify-center h-6 w-6 rounded-full text-xs font-semibold",
                      isToday ? "bg-primary text-primary-foreground" : "text-foreground",
                    ].join(" ")}
                  >
                    {d}
                  </span>
                  {count > 0 && (
                    <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-yellow-500 text-white text-[10px] font-semibold leading-none">
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {isLoading ? (
          <Skeleton className="h-24 rounded-2xl" />
        ) : selectedDay ? (
          <div className="space-y-2">
            <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
              {new Date(selectedDay + "T00:00:00").toLocaleDateString(locale, { weekday: "long", month: "long", day: "numeric" })}
            </div>
            {selectedLeads.length === 0 ? (
              <p className="text-sm text-muted-foreground italic">{t("wd.cal.noJobsDay")}</p>
            ) : (
              selectedLeads.map(lead => <CalendarLeadCard key={lead.id} lead={lead} />)
            )}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground text-center py-2">
            {t("common.tapDayHintPM")}
          </p>
        )}

        {undated.length > 0 && (
          <div className="space-y-2 pt-2">
            <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
              {t("pmCal.noDate")} ({undated.length})
            </div>
            {undated.map(lead => <CalendarLeadCard key={lead.id} lead={lead} />)}
          </div>
        )}
      </div>
    </PMPageShell>
  );
}

function CalendarLeadCard({ lead }: { lead: CalendarLead }) {
  const t = useT();
  const fullName = `${lead.firstName} ${lead.lastName}`.trim() || t("common.noName");
  return (
    <div
      data-testid={`pm-cal-lead-${lead.id}`}
      className="bg-yellow-50 dark:bg-yellow-950/30 border border-yellow-200 dark:border-yellow-800 rounded-xl px-3 py-2 text-sm space-y-1"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          {lead.rccNumber && <div className="text-[10px] font-mono text-yellow-800 dark:text-yellow-400">{lead.rccNumber}</div>}
          <div className="font-semibold text-foreground truncate">{fullName}</div>
        </div>
        {lead.projectType && (
          <Badge variant="outline" className="text-[10px] px-1.5 py-0 shrink-0">{lead.projectType}</Badge>
        )}
      </div>
      {lead.address && (
        <div className="text-xs text-muted-foreground truncate flex items-center gap-1">
          <MapPin className="h-3 w-3 shrink-0" /> {lead.address}
        </div>
      )}
      <div className="text-xs text-muted-foreground flex items-center gap-1">
        <User className="h-3 w-3 shrink-0" />
        {lead.assignedWorkerName ?? <span className="italic">{t("common.unassigned")}</span>}
      </div>
    </div>
  );
}
