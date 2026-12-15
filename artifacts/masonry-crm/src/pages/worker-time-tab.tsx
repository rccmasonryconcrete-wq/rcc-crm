import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useT, getCurrentLocale } from "@/lib/i18n";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { Clock, Play, Square, Coffee, AlertTriangle, ChevronLeft, ChevronRight } from "lucide-react";

// Worker time clock tab (task #566). Clock in against a job, take unpaid
// breaks, clock out; shows the running timer, today's total, and the
// week's entries with the regular/overtime split. All week math comes
// from the server so this view always matches the admin Timesheets page.

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

function authHeaders(): HeadersInit {
  const token = localStorage.getItem("workerToken") ?? "";
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}/api${path}`, { headers: authHeaders(), ...options });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `Request failed (${res.status})`);
  return body;
}

interface TimeEntry {
  id: number;
  jobId: number;
  jobTitle?: string | null;
  clockInAt: string;
  clockOutAt: string | null;
  breakMinutes: number;
  breakStartedAt: string | null;
  status: string;
  flags?: string[];
  paidMinutes?: number;
}

interface ClockState {
  open: TimeEntry | null;
  todayMinutes: number;
  now: string;
}

interface WeekData {
  weekStart: string;
  weekEnd: string;
  approved: boolean;
  entries: TimeEntry[];
  totalMinutes: number;
  regularHours: number;
  overtimeHours: number;
  totalHours: number;
}

interface Job { id: number; title: string; status: string }

function fmtHm(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleTimeString(getCurrentLocale(), { hour: "numeric", minute: "2-digit" });
}

function fmtDay(iso: string): string {
  return new Date(iso).toLocaleDateString(getCurrentLocale(), { weekday: "short", month: "short", day: "numeric" });
}

export default function WorkerTimeTab() {
  const t = useT();
  const { toast } = useToast();
  const qc = useQueryClient();
  const [jobId, setJobId] = useState<number | null>(null);
  const [weekStart, setWeekStart] = useState<string>("");
  const [tick, setTick] = useState(0);

  const { data: clock, isLoading } = useQuery<ClockState>({
    queryKey: ["worker-time-clock"],
    queryFn: () => apiFetch("/worker-portal/time-clock") as unknown as Promise<ClockState>,
    refetchInterval: 60_000,
  });

  const { data: jobs } = useQuery<Job[]>({
    queryKey: ["worker-jobs"],
    queryFn: () => apiFetch("/worker-portal/jobs") as unknown as Promise<Job[]>,
  });

  const weekPath = weekStart ? `/worker-portal/time-clock/week?weekStart=${weekStart}` : "/worker-portal/time-clock/week";
  const { data: week } = useQuery<WeekData>({
    queryKey: ["worker-time-week", weekStart],
    queryFn: () => apiFetch(weekPath) as unknown as Promise<WeekData>,
  });

  // Re-render every 30s so the running timer advances without refetching.
  useEffect(() => {
    if (!clock?.open) return;
    const id = setInterval(() => setTick((v) => v + 1), 30_000);
    return () => clearInterval(id);
  }, [clock?.open]);
  void tick;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["worker-time-clock"] });
    qc.invalidateQueries({ queryKey: ["worker-time-week"] });
  };

  const act = (path: string, body?: unknown) =>
    apiFetch(`/worker-portal/time-clock/${path}`, { method: "POST", body: JSON.stringify(body ?? {}) });

  const clockIn = useMutation({
    mutationFn: () => act("clock-in", { jobId }),
    onSuccess: () => { refresh(); toast({ title: t("timeclock.clockedIn") }); },
    onError: (e: Error) => toast({ title: e.message, variant: "destructive" }),
  });
  const clockOut = useMutation({
    mutationFn: () => act("clock-out"),
    onSuccess: () => { refresh(); toast({ title: t("timeclock.clockedOut") }); },
    onError: (e: Error) => toast({ title: e.message, variant: "destructive" }),
  });
  const breakStart = useMutation({
    mutationFn: () => act("break/start"),
    onSuccess: refresh,
    onError: (e: Error) => toast({ title: e.message, variant: "destructive" }),
  });
  const breakEnd = useMutation({
    mutationFn: () => act("break/end"),
    onSuccess: refresh,
    onError: (e: Error) => toast({ title: e.message, variant: "destructive" }),
  });

  const open = clock?.open ?? null;
  const onBreak = Boolean(open?.breakStartedAt);
  const elapsedMin = open
    ? Math.max(0, Math.floor((Date.now() - new Date(open.clockInAt).getTime()) / 60000) - (open.breakMinutes ?? 0)
        - (open.breakStartedAt ? Math.floor((Date.now() - new Date(open.breakStartedAt).getTime()) / 60000) : 0))
    : 0;

  const shiftWeek = (dir: -1 | 1) => {
    const base = week?.weekStart ?? new Date().toISOString().slice(0, 10);
    const d = new Date(`${base}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + dir * 7);
    setWeekStart(d.toISOString().slice(0, 10));
  };

  if (isLoading) {
    return <div className="space-y-3"><Skeleton className="h-40 w-full" /><Skeleton className="h-40 w-full" /></div>;
  }

  return (
    <div className="space-y-4">
      {/* Clock card */}
      <Card>
        <CardContent className="p-4 space-y-3">
          {open ? (
            <>
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm text-muted-foreground">{t("timeclock.workingOn")}</p>
                  <p className="font-semibold">{jobs?.find((j) => j.id === open.jobId)?.title ?? `#${open.jobId}`}</p>
                  <p className="text-xs text-muted-foreground">{t("timeclock.since")} {fmtTime(open.clockInAt)}</p>
                </div>
                <div className="text-right">
                  <p className="text-2xl font-bold tabular-nums" data-testid="text-running-timer">{fmtHm(elapsedMin)}</p>
                  {onBreak && <Badge variant="secondary" className="mt-1"><Coffee className="h-3 w-3 mr-1" />{t("timeclock.onBreak")}</Badge>}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {onBreak ? (
                  <Button variant="secondary" onClick={() => breakEnd.mutate()} disabled={breakEnd.isPending} data-testid="button-break-end">
                    <Play className="h-4 w-4 mr-1" /> {t("timeclock.endBreak")}
                  </Button>
                ) : (
                  <Button variant="secondary" onClick={() => breakStart.mutate()} disabled={breakStart.isPending} data-testid="button-break-start">
                    <Coffee className="h-4 w-4 mr-1" /> {t("timeclock.startBreak")}
                  </Button>
                )}
                <Button variant="destructive" onClick={() => clockOut.mutate()} disabled={clockOut.isPending} data-testid="button-clock-out">
                  <Square className="h-4 w-4 mr-1" /> {t("timeclock.clockOut")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="text-sm font-medium">{t("timeclock.pickJob")}</p>
              <select
                className="w-full border border-input rounded-md h-10 px-3 bg-background text-sm"
                value={jobId ?? ""}
                onChange={(e) => setJobId(e.target.value ? Number(e.target.value) : null)}
                data-testid="select-clock-job"
              >
                <option value="">{t("timeclock.selectJobPlaceholder")}</option>
                {(jobs ?? []).map((j) => (
                  <option key={j.id} value={j.id}>{j.title}</option>
                ))}
              </select>
              <Button className="w-full" onClick={() => clockIn.mutate()} disabled={!jobId || clockIn.isPending} data-testid="button-clock-in">
                <Clock className="h-4 w-4 mr-1" /> {t("timeclock.clockIn")}
              </Button>
            </>
          )}
          <p className="text-xs text-muted-foreground text-center">
            {t("timeclock.todayTotal")}: <span className="font-semibold tabular-nums">{fmtHm((clock?.todayMinutes ?? 0) + (open ? 0 : 0))}</span>
          </p>
        </CardContent>
      </Card>

      {/* Week summary */}
      <Card>
        <CardContent className="p-4 space-y-3">
          <div className="flex items-center justify-between">
            <Button variant="ghost" size="icon" onClick={() => shiftWeek(-1)} aria-label={t("timeclock.prevWeek")} data-testid="button-week-prev">
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <div className="text-center">
              <p className="text-sm font-semibold">{week ? `${fmtDay(`${week.weekStart}T12:00:00Z`)} – ${fmtDay(`${week.weekEnd}T12:00:00Z`)}` : ""}</p>
              {week?.approved && <Badge variant="secondary" className="mt-0.5">{t("timeclock.approved")}</Badge>}
            </div>
            <Button variant="ghost" size="icon" onClick={() => shiftWeek(1)} aria-label={t("timeclock.nextWeek")} data-testid="button-week-next">
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="rounded-md bg-muted p-2">
              <p className="text-xs text-muted-foreground">{t("timeclock.regular")}</p>
              <p className="font-semibold tabular-nums">{week?.regularHours ?? 0}h</p>
            </div>
            <div className="rounded-md bg-muted p-2">
              <p className="text-xs text-muted-foreground">{t("timeclock.overtime")}</p>
              <p className="font-semibold tabular-nums">{week?.overtimeHours ?? 0}h</p>
            </div>
            <div className="rounded-md bg-muted p-2">
              <p className="text-xs text-muted-foreground">{t("timeclock.total")}</p>
              <p className="font-semibold tabular-nums">{week?.totalHours ?? 0}h</p>
            </div>
          </div>
          <div className="space-y-2">
            {(week?.entries ?? []).map((e) => (
              <div key={e.id} className="flex items-center justify-between border border-border/50 rounded-md p-2 text-sm" data-testid={`row-time-entry-${e.id}`}>
                <div className="min-w-0">
                  <p className="font-medium truncate">{fmtDay(e.clockInAt)} · {e.jobTitle ?? `#${e.jobId}`}</p>
                  <p className="text-xs text-muted-foreground">
                    {fmtTime(e.clockInAt)} – {e.clockOutAt ? fmtTime(e.clockOutAt) : t("timeclock.open")}
                    {e.breakMinutes > 0 && ` · ${t("timeclock.breakShort", { mins: e.breakMinutes })}`}
                  </p>
                </div>
                <div className="text-right shrink-0 ml-2">
                  <p className="font-semibold tabular-nums">{fmtHm(e.paidMinutes ?? 0)}</p>
                  {(e.flags ?? []).length > 0 && (
                    <Badge variant="destructive" className="mt-0.5"><AlertTriangle className="h-3 w-3 mr-1" />{t("timeclock.flagged")}</Badge>
                  )}
                </div>
              </div>
            ))}
            {(week?.entries ?? []).length === 0 && (
              <p className="text-sm text-muted-foreground text-center py-4">{t("timeclock.noEntries")}</p>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
