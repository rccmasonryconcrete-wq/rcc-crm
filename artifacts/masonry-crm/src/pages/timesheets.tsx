import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useT, getCurrentLocale, translate } from "@/lib/i18n";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { Clock, AlertTriangle, CheckCircle2, ChevronLeft, ChevronRight, Pencil, Undo2 } from "lucide-react";

// Admin timesheet review (task #566): per-worker weekly totals with
// anomaly flags, inline audited corrections, and approve/unapprove per
// worker-week. Approved weeks feed W2 payroll pre-fill.

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}/api${path}`, {
    headers: { "Content-Type": "application/json", ...(options?.headers ?? {}) },
    credentials: "include",
    ...options,
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : translate("ts.requestFailed", { status: res.status }));
  return body;
}

interface WorkerWeekRow {
  workerId: number;
  workerName: string;
  classification: string | null;
  entryCount: number;
  flaggedCount: number;
  totalMinutes: number;
  regularHours: number;
  overtimeHours: number;
  totalHours: number;
  approved: boolean;
}

interface EntryRow {
  id: number;
  jobId: number;
  jobTitle: string | null;
  clockInAt: string;
  clockOutAt: string | null;
  breakMinutes: number;
  status: string;
  flagReason: string | null;
  editNote: string | null;
  editedBy: string | null;
  paidMinutes: number;
  flags: string[];
  workClassification: string | null;
}

function currentWeekStart(): string {
  // Server treats missing weekStart as "this week"; we mirror it lazily by
  // reading the server response's weekStart.
  return "";
}

function fmtHm(mins: number): string {
  const h = Math.floor(mins / 60);
  return `${h}h ${String(mins % 60).padStart(2, "0")}m`;
}

const fmtDT = (iso: string) =>
  new Date(iso).toLocaleString(getCurrentLocale(), { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

// datetime-local input value (local timezone)
function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function TimesheetsPage() {
  const t = useT();
  const { toast } = useToast();
  const qc = useQueryClient();
  const [weekStart, setWeekStart] = useState<string>(currentWeekStart());
  const [expandedWorker, setExpandedWorker] = useState<number | null>(null);
  const [editing, setEditing] = useState<EntryRow | null>(null);
  const [editIn, setEditIn] = useState("");
  const [editOut, setEditOut] = useState("");
  const [editBreak, setEditBreak] = useState("0");
  const [editNote, setEditNote] = useState("");
  const [editWorkClassification, setEditWorkClassification] = useState("");

  const listPath = weekStart ? `/timesheets?weekStart=${weekStart}` : "/timesheets";
  const { data, isLoading } = useQuery<{ weekStart: string; weekEnd: string; workers: WorkerWeekRow[] }>({
    queryKey: ["timesheets", weekStart],
    queryFn: () => apiFetch(listPath) as never,
  });

  const entriesPath = expandedWorker && data ? `/timesheets/entries?workerId=${expandedWorker}&weekStart=${data.weekStart}` : null;
  const { data: detail } = useQuery<{ entries: EntryRow[] }>({
    queryKey: ["timesheet-entries", expandedWorker, data?.weekStart],
    queryFn: () => apiFetch(entriesPath!) as never,
    enabled: Boolean(entriesPath),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["timesheets"] });
    qc.invalidateQueries({ queryKey: ["timesheet-entries"] });
  };

  const approveMutation = useMutation({
    mutationFn: (vars: { workerId: number; approve: boolean }) =>
      apiFetch(`/timesheets/${vars.approve ? "approve" : "unapprove"}`, {
        method: "POST",
        body: JSON.stringify({ workerId: vars.workerId, weekStart: data?.weekStart }),
      }),
    onSuccess: (_r, vars) => { refresh(); toast({ title: t(vars.approve ? "ts.approvedToast" : "ts.unapprovedToast") }); },
    onError: (e: Error) => toast({ title: e.message, variant: "destructive" }),
  });

  const editMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/timesheets/entries/${editing!.id}`, {
        method: "PUT",
        body: JSON.stringify({
          clockInAt: new Date(editIn).toISOString(),
          clockOutAt: editOut ? new Date(editOut).toISOString() : null,
          breakMinutes: Number(editBreak) || 0,
          editNote,
          workClassification: editWorkClassification.trim() || null,
        }),
      }),
    onSuccess: () => { setEditing(null); refresh(); toast({ title: t("ts.entrySaved") }); },
    onError: (e: Error) => toast({ title: e.message, variant: "destructive" }),
  });

  const shiftWeek = (dir: -1 | 1) => {
    const base = data?.weekStart ?? new Date().toISOString().slice(0, 10);
    const d = new Date(`${base}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + dir * 7);
    setWeekStart(d.toISOString().slice(0, 10));
  };

  const openEdit = (e: EntryRow) => {
    setEditing(e);
    setEditIn(toLocalInput(e.clockInAt));
    setEditOut(toLocalInput(e.clockOutAt));
    setEditBreak(String(e.breakMinutes ?? 0));
    setEditNote("");
    setEditWorkClassification(e.workClassification ?? "");
  };

  return (
    <div className="p-4 md:p-6 max-w-5xl mx-auto space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h1 className="text-xl font-bold flex items-center gap-2"><Clock className="h-5 w-5" /> {t("ts.title")}</h1>
        <div className="flex items-center gap-1">
          <Button variant="outline" size="icon" onClick={() => shiftWeek(-1)} data-testid="button-ts-week-prev"><ChevronLeft className="h-4 w-4" /></Button>
          <span className="text-sm font-medium px-2 tabular-nums">{data ? `${data.weekStart} – ${data.weekEnd}` : ""}</span>
          <Button variant="outline" size="icon" onClick={() => shiftWeek(1)} data-testid="button-ts-week-next"><ChevronRight className="h-4 w-4" /></Button>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">{t("ts.subtitle")}</p>

      {isLoading && <Skeleton className="h-48 w-full" />}

      <div className="space-y-3">
        {(data?.workers ?? []).map((w) => (
          <Card key={w.workerId} data-testid={`card-timesheet-worker-${w.workerId}`}>
            <CardContent className="p-4 space-y-3">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <button
                  type="button"
                  className="text-left"
                  onClick={() => setExpandedWorker(expandedWorker === w.workerId ? null : w.workerId)}
                  data-testid={`button-expand-worker-${w.workerId}`}
                >
                  <p className="font-semibold">{w.workerName} {w.classification && <span className="text-xs text-muted-foreground uppercase">({w.classification})</span>}</p>
                  <p className="text-xs text-muted-foreground">
                    {t("ts.entryCount", { count: w.entryCount })} · {t("ts.regular")} {w.regularHours}h · {t("ts.overtime")} {w.overtimeHours}h · {t("ts.total")} {fmtHm(w.totalMinutes)}
                  </p>
                </button>
                <div className="flex items-center gap-2">
                  {w.flaggedCount > 0 && (
                    <Badge variant="destructive"><AlertTriangle className="h-3 w-3 mr-1" />{t("ts.flaggedCount", { count: w.flaggedCount })}</Badge>
                  )}
                  {w.approved ? (
                    <>
                      <Badge variant="secondary"><CheckCircle2 className="h-3 w-3 mr-1" />{t("ts.approved")}</Badge>
                      <Button size="sm" variant="outline" onClick={() => approveMutation.mutate({ workerId: w.workerId, approve: false })} data-testid={`button-unapprove-${w.workerId}`}>
                        <Undo2 className="h-4 w-4 mr-1" /> {t("ts.unapprove")}
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      onClick={() => approveMutation.mutate({ workerId: w.workerId, approve: true })}
                      disabled={w.entryCount === 0 || approveMutation.isPending}
                      data-testid={`button-approve-${w.workerId}`}
                    >
                      <CheckCircle2 className="h-4 w-4 mr-1" /> {t("ts.approve")}
                    </Button>
                  )}
                </div>
              </div>

              {expandedWorker === w.workerId && (
                <div className="space-y-2 border-t border-border/50 pt-3">
                  {(detail?.entries ?? []).map((e) => (
                    <div key={e.id} className="flex items-center justify-between gap-2 text-sm border border-border/50 rounded-md p-2" data-testid={`row-ts-entry-${e.id}`}>
                      <div className="min-w-0">
                        <p className="font-medium truncate">{e.jobTitle ?? `#${e.jobId}`}</p>
                        <p className="text-xs text-muted-foreground">
                          {fmtDT(e.clockInAt)} – {e.clockOutAt ? fmtDT(e.clockOutAt) : t("ts.stillOpen")} · {t("ts.breakMins", { mins: e.breakMinutes })}
                        </p>
                        {e.editNote && <p className="text-xs text-muted-foreground italic">{t("ts.editedNote", { by: e.editedBy ?? "?", note: e.editNote })}</p>}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {e.flags.length > 0 && <Badge variant="destructive"><AlertTriangle className="h-3 w-3 mr-1" />{e.flags.map((f) => t(`ts.flag.${f}`)).join(", ")}</Badge>}
                        <span className="font-semibold tabular-nums">{fmtHm(e.paidMinutes)}</span>
                        {!w.approved && (
                          <Button size="icon" variant="ghost" onClick={() => openEdit(e)} aria-label={t("ts.edit")} data-testid={`button-edit-entry-${e.id}`}>
                            <Pencil className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    </div>
                  ))}
                  {(detail?.entries ?? []).length === 0 && <p className="text-sm text-muted-foreground text-center py-2">{t("ts.noEntries")}</p>}
                </div>
              )}
            </CardContent>
          </Card>
        ))}
        {!isLoading && (data?.workers ?? []).length === 0 && (
          <p className="text-sm text-muted-foreground text-center py-8">{t("ts.noWorkers")}</p>
        )}
      </div>

      <Dialog open={Boolean(editing)} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <DialogContent>
          <DialogTitle>{t("ts.editTitle")}</DialogTitle>
          <div className="space-y-3">
            <div>
              <label className="text-sm font-medium">{t("ts.clockIn")}</label>
              <Input type="datetime-local" value={editIn} onChange={(e) => setEditIn(e.target.value)} data-testid="input-edit-clock-in" />
            </div>
            <div>
              <label className="text-sm font-medium">{t("ts.clockOut")}</label>
              <Input type="datetime-local" value={editOut} onChange={(e) => setEditOut(e.target.value)} data-testid="input-edit-clock-out" />
            </div>
            <div>
              <label className="text-sm font-medium">{t("ts.breakMinutes")}</label>
              <Input type="number" min={0} value={editBreak} onChange={(e) => setEditBreak(e.target.value)} data-testid="input-edit-break" />
            </div>
            <div>
              <label className="text-sm font-medium">{t("certifiedPayroll.ts.workClassification")}</label>
              <Input value={editWorkClassification} onChange={(e) => setEditWorkClassification(e.target.value)} placeholder={t("certifiedPayroll.ts.workClassificationPlaceholder")} data-testid="input-edit-work-classification" />
            </div>
            <div>
              <label className="text-sm font-medium">{t("ts.auditNote")}</label>
              <Input value={editNote} onChange={(e) => setEditNote(e.target.value)} placeholder={t("ts.auditNotePlaceholder")} data-testid="input-edit-note" />
              <p className="text-xs text-muted-foreground mt-1">{t("ts.auditNoteHelp")}</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>{t("common.cancel")}</Button>
            <Button onClick={() => editMutation.mutate()} disabled={!editIn || !editNote.trim() || editMutation.isPending} data-testid="button-save-entry">
              {t("ts.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
