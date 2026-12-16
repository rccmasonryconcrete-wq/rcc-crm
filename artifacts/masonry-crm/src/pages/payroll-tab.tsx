import { useState, useMemo } from "react";
import { useQuery, useMutation, useQueryClient, useInfiniteQuery } from "@tanstack/react-query";
import { useT, useLocaleFormatters, getCurrentLocale, translate } from "@/lib/i18n";
import { suggestedWorkerPayout } from "@/lib/payout";
import { useSubPayoutPercent } from "@/hooks/use-sub-payout-percent";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { DollarSign, FileText, Loader2, Plus, ExternalLink, Briefcase, Clock, AlertTriangle, Trash2, Send, Save, Sparkles } from "lucide-react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
// Tax constants live in the shared @workspace/api-zod package so the
// frontend preview, the api-server calculator (lib/payrollTax.ts) and
// the PDF receipt all derive from one source of truth.
import {
  IL_STATE_TAX_PERCENT as IL_STATE,
  SOCIAL_SECURITY_PERCENT as SS,
  MEDICARE_PERCENT as MED,
} from "@workspace/api-zod";

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}/api${path}`, {
    headers: { "Content-Type": "application/json", ...(options?.headers ?? {}) },
    credentials: "include",
    ...options,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error ?? translate("payroll.requestFailed", { status: res.status }));
  }
  return res.json();
}

const fmt = (n: number) =>
  new Intl.NumberFormat(getCurrentLocale(), { style: "currency", currency: "USD" }).format(n);

interface PayrollJob {
  id: number;
  title: string;
  totalValue: string | null;
}

interface PayrollWorker {
  id: number;
  name: string;
  email: string;
  status: string;
  classification: "w2" | "1099";
  hourlyRate: string | null;
  federalWithholdingPercent: string | null;
  // Worker-specific unpaid 1099 jobs sourced from /payroll/workers.
  // Empty for W2 workers.
  unpaidJobs: PayrollJob[];
  // Tax-form presence — surfaced so the payroll dialog can warn admins
  // when they're about to pay a worker who's still missing a W-4
  // (W2) or W-9 (1099) on file. The viewer/uploader lives on the
  // workers page; payroll only needs to know whether one exists.
  taxFormKind: "w4" | "w9" | null;
  taxFormUploadedAt: string | null;
}

interface PayrollRun {
  id: number;
  workerId: number;
  workerName: string | null;
  classification: "w2" | "1099";
  jobId: number | null;
  jobTitle: string | null;
  hours: string | null;
  hourlyRate: string | null;
  gross: string;
  federalWithholdingPercent: string | null;
  federalAmount: string;
  stateAmount: string;
  socialSecurityAmount: string;
  medicareAmount: string;
  net: string;
  notes: string | null;
  driveFileId: string | null;
  driveWebViewLink: string | null;
  // payDate is the accounting date for this run (may differ from
  // createdAt when the office backdates a paycheck). We render this
  // in history so YTD / month buckets line up with what's shown.
  payDate: string | null;
  createdAt: string;
}

interface PayrollSummary {
  ytd: { gross: number; net: number; count: number };
  month: { gross: number; net: number; count: number };
}

interface PayrollRunsPage {
  rows: PayrollRun[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  asOf: string;
}

interface PayrollDraft {
  id: number;
  workerId: number;
  workerName: string | null;
  classification: "w2" | "1099";
  hours: string | null;
  hourlyRate: string | null;
  gross: string;
  federalWithholdingPercent: string | null;
  federalAmount: string;
  stateAmount: string;
  socialSecurityAmount: string;
  medicareAmount: string;
  net: string;
  notes: string | null;
  payDate: string | null;
  createdAt: string;
}

export default function PayrollTab() {
  const t = useT();
  const { formatDate } = useLocaleFormatters();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [dialogMode, setDialogMode] = useState<null | "w2" | "1099">(null);
  const [selectedWorker, setSelectedWorker] = useState<PayrollWorker | null>(null);
  const [hours, setHours] = useState("");
  // Per-run hourly rate, editable in the W2 dialog. Prefilled from the
  // worker's profile but can be overridden for this specific run only.
  const [rateOverride, setRateOverride] = useState("");
  const [selectedJobId, setSelectedJobId] = useState<string>("");
  const [gross1099, setGross1099] = useState("");
  const subPayoutPercent = useSubPayoutPercent();
  const [payDate, setPayDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [notes, setNotes] = useState("");

  // History filters. All optional; empty string = no filter. Filters
  // are applied server-side and reset paging to the first page.
  const [filterFrom, setFilterFrom] = useState("");
  const [filterTo, setFilterTo] = useState("");
  const [filterWorkerId, setFilterWorkerId] = useState("");
  const [filterClassification, setFilterClassification] = useState<"" | "w2" | "1099">("");

  const { data: workers, isLoading: workersLoading } = useQuery<PayrollWorker[]>({
    queryKey: ["payroll-workers"],
    queryFn: () => apiFetch("/payroll/workers"),
  });
  // Page-based infinite query. Backend returns { rows, total, page,
  // pageSize, hasMore }. Summary totals come from /payroll/summary
  // (aggregated server-side over ALL runs, not just this page).
  const RUNS_PAGE_SIZE = 50;
  const {
    data: runsPages,
    isLoading: runsLoading,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery<PayrollRunsPage>({
    // Filters are part of the queryKey so changing any filter resets
    // to page 1 (react-query treats it as a new query) and "Load more"
    // continues to paginate within the active filter set.
    queryKey: ["payroll-runs", { from: filterFrom, to: filterTo, workerId: filterWorkerId, classification: filterClassification }],
    initialPageParam: { page: 1, asOf: undefined as string | undefined },
    // Echo back the server's asOf snapshot on subsequent pages so newly
    // created runs (e.g. while the user is paging) don't shift offsets.
    queryFn: ({ pageParam }) => {
      const p = pageParam as { page: number; asOf?: string };
      const qs = new URLSearchParams({ page: String(p.page), pageSize: String(RUNS_PAGE_SIZE) });
      if (p.asOf) qs.set("asOf", p.asOf);
      if (filterFrom) qs.set("from", filterFrom);
      if (filterTo) qs.set("to", filterTo);
      if (filterWorkerId) qs.set("workerId", filterWorkerId);
      if (filterClassification) qs.set("classification", filterClassification);
      return apiFetch(`/payroll/runs?${qs.toString()}`);
    },
    getNextPageParam: (last) =>
      last.hasMore ? { page: last.page + 1, asOf: last.asOf } : undefined,
  });
  const runs = useMemo<PayrollRun[]>(
    () => runsPages?.pages.flatMap((p) => p.rows) ?? [],
    [runsPages],
  );
  const { data: summary } = useQuery<PayrollSummary>({
    queryKey: ["payroll-summary"],
    queryFn: () => apiFetch("/payroll/summary"),
  });
  // 1099 jobs come from the worker's own `unpaidJobs` (returned by
  // /payroll/workers) — they're already filtered to jobs assigned to
  // this specific worker that have not yet been paid out. No global
  // jobs list is needed.
  const w2Workers = useMemo(() => (workers ?? []).filter((w) => w.classification === "w2" && w.status === "active"), [workers]);
  const c1099Workers = useMemo(() => (workers ?? []).filter((w) => w.classification === "1099" && w.status === "active"), [workers]);

  // The dialog warning + per-row badge both key off the same rule:
  // a W2 worker is "missing" a tax form when there's no W-4 on file
  // and a 1099 worker is missing one when there's no W-9 on file.
  // Helpers below keep the JSX readable.
  function expectedFormLabel(w: PayrollWorker): "W-4" | "W-9" {
    return w.classification === "w2" ? "W-4" : "W-9";
  }
  // "Missing" means either no form is on file at all, OR the form on
  // file is the wrong kind for the worker's current classification
  // (e.g. a W-9 was uploaded but the worker was later reclassified
  // as W2). Without the kind check we'd silently suppress the warning
  // after a reclassification, which is exactly when admins most need
  // it.
  function isMissingTaxForm(w: PayrollWorker): boolean {
    if (!w.taxFormUploadedAt || !w.taxFormKind) return true;
    const expectedKind = w.classification === "w2" ? "w4" : "w9";
    return w.taxFormKind !== expectedKind;
  }

  const w2Mutation = useMutation({
    // W2 runs are not job-scoped, so payroll-workers cache doesn't strictly
    // need invalidation here — but it's cheap and keeps any future
    // worker-level computed fields fresh.
    mutationFn: (body: { workerId: number; hours: number; hourlyRate?: number; payDate: string; notes: string }) =>
      apiFetch("/payroll/runs/w2", { method: "POST", body: JSON.stringify(body) }),
    // The route now treats the Drive upload as required and returns
    // HTTP 502 on failure — `apiFetch` rejects on non-OK responses, so
    // a Drive failure lands in `onError`, never here.
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["payroll-runs"] });
      queryClient.invalidateQueries({ queryKey: ["payroll-summary"] });
      queryClient.invalidateQueries({ queryKey: ["payroll-workers"] });
      toast({
        title: t("payroll.toast.w2Saved"),
        description: t("payroll.toast.savedToDrive"),
      });
      closeDialog();
    },
    onError: (err: Error) => toast({ title: t("payroll.toast.failed"), description: err.message, variant: "destructive" }),
  });

  const c1099Mutation = useMutation({
    mutationFn: (body: { workerId: number; jobId: number; gross: number; payDate: string; notes: string }) =>
      apiFetch("/payroll/runs/1099", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["payroll-runs"] });
      queryClient.invalidateQueries({ queryKey: ["payroll-summary"] });
      queryClient.invalidateQueries({ queryKey: ["payroll-workers"] });
      toast({
        title: t("payroll.toast.c1099Saved"),
        description: t("payroll.toast.savedToDrive"),
      });
      closeDialog();
    },
    onError: (err: Error) => toast({ title: t("payroll.toast.failed"), description: err.message, variant: "destructive" }),
  });

  // --- Payroll drafts (W2 pre-payroll review) ---------------------------
  // Local override of each draft's hours while the office edits before
  // saving. Keyed by draft id; falls back to the persisted value.
  const [draftHours, setDraftHours] = useState<Record<number, string>>({});

  const { data: drafts, isLoading: draftsLoading } = useQuery<PayrollDraft[]>({
    queryKey: ["payroll-drafts"],
    queryFn: () => apiFetch("/payroll/drafts").then((r) => r.drafts as PayrollDraft[]),
  });

  const invalidateDrafts = () => {
    queryClient.invalidateQueries({ queryKey: ["payroll-drafts"] });
  };

  const generateDraftsMutation = useMutation({
    mutationFn: () => apiFetch("/payroll/drafts/generate", { method: "POST", body: "{}" }),
    onSuccess: (res: { created: number; skipped: string[] }) => {
      invalidateDrafts();
      if (res.created > 0) {
        toast({
          title: t("payroll.drafts.generated", { count: res.created }),
          description: res.skipped.length ? t("payroll.drafts.skipped", { names: res.skipped.join(", ") }) : undefined,
        });
      } else {
        toast({
          title: t("payroll.drafts.noneGenerated"),
          description: res.skipped.length ? t("payroll.drafts.skipped", { names: res.skipped.join(", ") }) : undefined,
        });
      }
    },
    onError: (err: Error) => toast({ title: t("payroll.toast.failed"), description: err.message, variant: "destructive" }),
  });

  // "Use approved timesheet hours" pre-fill (task #566): pick a week-start
  // Sunday + span and the server builds W2 drafts from APPROVED timesheets
  // with the regular/OT split baked into gross. Drafts stay editable.
  const [tsDialogOpen, setTsDialogOpen] = useState(false);
  const [tsWeekStart, setTsWeekStart] = useState("");
  const [tsWeeks, setTsWeeks] = useState("1");
  const fromTimesheetsMutation = useMutation({
    mutationFn: () =>
      apiFetch("/payroll/drafts/from-timesheets", {
        method: "POST",
        body: JSON.stringify({ weekStart: tsWeekStart, weeks: Number(tsWeeks) || 1 }),
      }),
    onSuccess: (res: { created: number; skipped: { name: string; reason: string }[] }) => {
      invalidateDrafts();
      setTsDialogOpen(false);
      toast({
        title: t("payroll.ts.created", { count: res.created }),
        description: res.skipped.length
          ? t("payroll.ts.skipped", { names: res.skipped.map((s) => s.name).join(", ") })
          : undefined,
      });
    },
    onError: (err: Error) => toast({ title: t("payroll.toast.failed"), description: err.message, variant: "destructive" }),
  });

  const editDraftMutation = useMutation({
    mutationFn: ({ id, hours }: { id: number; hours: number }) =>
      apiFetch(`/payroll/drafts/${id}`, { method: "PUT", body: JSON.stringify({ hours }) }),
    onSuccess: () => {
      invalidateDrafts();
      toast({ title: t("payroll.drafts.saved") });
    },
    onError: (err: Error) => toast({ title: t("payroll.toast.failed"), description: err.message, variant: "destructive" }),
  });

  const deleteDraftMutation = useMutation({
    mutationFn: (id: number) => apiFetch(`/payroll/drafts/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      invalidateDrafts();
      toast({ title: t("payroll.drafts.deleted") });
    },
    onError: (err: Error) => toast({ title: t("payroll.toast.failed"), description: err.message, variant: "destructive" }),
  });

  const publishDraftMutation = useMutation({
    mutationFn: (id: number) => apiFetch(`/payroll/drafts/${id}/publish`, { method: "POST", body: "{}" }),
    onSuccess: () => {
      invalidateDrafts();
      queryClient.invalidateQueries({ queryKey: ["payroll-runs"] });
      queryClient.invalidateQueries({ queryKey: ["payroll-summary"] });
      toast({ title: t("payroll.drafts.published") });
    },
    onError: (err: Error) => toast({ title: t("payroll.toast.failed"), description: err.message, variant: "destructive" }),
  });

  function saveDraft(d: PayrollDraft) {
    const raw = draftHours[d.id] ?? d.hours ?? "";
    const h = parseFloat(raw);
    if (isNaN(h) || h <= 0) {
      toast({ title: t("payroll.drafts.invalidHours"), variant: "destructive" });
      return;
    }
    editDraftMutation.mutate({ id: d.id, hours: h });
  }

  function openW2(w: PayrollWorker) {
    setSelectedWorker(w);
    setHours("");
    setRateOverride(w.hourlyRate ?? "");
    setNotes("");
    setPayDate(new Date().toISOString().slice(0, 10));
    setDialogMode("w2");
  }
  function open1099(w: PayrollWorker) {
    setSelectedWorker(w);
    setSelectedJobId("");
    setGross1099("");
    setNotes("");
    setPayDate(new Date().toISOString().slice(0, 10));
    setDialogMode("1099");
  }
  function closeDialog() {
    setDialogMode(null);
    setSelectedWorker(null);
  }

  // W2 live preview — uses the editable rate override from the dialog,
  // falling back to the worker's profile rate when blank.
  const w2Preview = useMemo(() => {
    if (!selectedWorker || dialogMode !== "w2") return null;
    const rate = parseFloat(rateOverride) || Number(selectedWorker.hourlyRate ?? 0);
    const fedPct = Number(selectedWorker.federalWithholdingPercent ?? 0);
    const h = parseFloat(hours);
    if (!rate || isNaN(h) || h <= 0) return null;
    const gross = Math.round(h * rate * 100) / 100;
    // Each constant is a *percent* value (e.g. 4.95 for 4.95%), so divide
    // by 100 before applying. Mirrors `calculateW2Payroll` exactly so the
    // dialog preview, the persisted run, and the PDF receipt agree.
    const fed = Math.round(gross * (fedPct / 100) * 100) / 100;
    const st = Math.round(gross * (IL_STATE / 100) * 100) / 100;
    const ss = Math.round(gross * (SS / 100) * 100) / 100;
    const md = Math.round(gross * (MED / 100) * 100) / 100;
    const total = Math.round((fed + st + ss + md) * 100) / 100;
    return { gross, fed, fedPct, st, ss, md, total, rate, net: Math.round((gross - total) * 100) / 100 };
  }, [selectedWorker, dialogMode, hours, rateOverride]);

  function submitW2() {
    if (!selectedWorker) return;
    const h = parseFloat(hours);
    if (isNaN(h) || h <= 0) {
      toast({ title: t("payroll.err.invalidHours"), variant: "destructive" });
      return;
    }
    // Only send the override when the user typed a value different
    // from the profile rate — otherwise let the server use the profile.
    const overrideNum = parseFloat(rateOverride);
    const profileRate = Number(selectedWorker.hourlyRate ?? 0);
    const sendOverride = !isNaN(overrideNum) && overrideNum > 0 && overrideNum !== profileRate;
    w2Mutation.mutate({
      workerId: selectedWorker.id,
      hours: h,
      ...(sendOverride ? { hourlyRate: overrideNum } : {}),
      payDate,
      notes,
    });
  }
  function submit1099() {
    if (!selectedWorker) return;
    const jId = parseInt(selectedJobId, 10);
    const g = parseFloat(gross1099);
    if (!jId || isNaN(g) || g <= 0) {
      toast({ title: t("payroll.err.fillJobAndGross"), variant: "destructive" });
      return;
    }
    c1099Mutation.mutate({ workerId: selectedWorker.id, jobId: jId, gross: g, payDate, notes });
  }

  return (
    <Tabs defaultValue="run" className="space-y-6">
      <TabsList className="rounded-xl bg-muted/60 p-1">
        <TabsTrigger value="run" className="rounded-lg gap-2 text-sm data-[state=active]:bg-background data-[state=active]:shadow-sm" data-testid="tab-payroll-run">
          <DollarSign className="h-4 w-4" /> {t("payroll.tab.run")}
        </TabsTrigger>
        <TabsTrigger value="drafts" className="rounded-lg gap-2 text-sm data-[state=active]:bg-background data-[state=active]:shadow-sm" data-testid="tab-payroll-drafts">
          <FileText className="h-4 w-4" /> {t("payroll.tab.drafts")}
          {(drafts?.length ?? 0) > 0 && (
            <Badge variant="secondary" className="rounded-full text-xs">{drafts?.length}</Badge>
          )}
        </TabsTrigger>
      </TabsList>

      <TabsContent value="run" className="space-y-6 mt-0">
      {/* Summary cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <Card className="border-border/50"><CardContent className="p-4">
          <p className="text-xs text-muted-foreground mb-1">{t("payroll.kpi.ytdGross")}</p>
          <p className="text-lg font-bold tabular-nums text-foreground">{fmt(summary?.ytd.gross ?? 0)}</p>
        </CardContent></Card>
        <Card className="border-border/50"><CardContent className="p-4">
          <p className="text-xs text-muted-foreground mb-1">{t("payroll.kpi.ytdNet")}</p>
          <p className="text-lg font-bold tabular-nums text-green-600">{fmt(summary?.ytd.net ?? 0)}</p>
        </CardContent></Card>
        <Card className="border-border/50"><CardContent className="p-4">
          <p className="text-xs text-muted-foreground mb-1">{t("payroll.kpi.monthGross")}</p>
          <p className="text-lg font-bold tabular-nums text-foreground">{fmt(summary?.month.gross ?? 0)}</p>
        </CardContent></Card>
        <Card className="border-border/50"><CardContent className="p-4">
          <p className="text-xs text-muted-foreground mb-1">{t("payroll.kpi.runs")}</p>
          <p className="text-lg font-bold tabular-nums text-foreground">{summary?.ytd.count ?? 0}</p>
        </CardContent></Card>
      </div>

      {/* W2 workers */}
      <div>
        <h3 className="text-sm font-semibold text-foreground mb-3 flex items-center gap-2">
          <Clock className="h-4 w-4 text-primary" /> {t("payroll.w2.title")}
          <Badge variant="secondary" className="rounded-full text-xs">{w2Workers.length}</Badge>
        </h3>
        {workersLoading ? (
          <div className="space-y-2">{[1,2].map(i => <Skeleton key={i} className="h-16 rounded-xl" />)}</div>
        ) : w2Workers.length === 0 ? (
          <p className="text-sm text-muted-foreground italic">{t("payroll.w2.empty")}</p>
        ) : (
          <div className="space-y-2">
            {w2Workers.map(w => {
              const rate = Number(w.hourlyRate ?? 0);
              const fedPct = Number(w.federalWithholdingPercent ?? 0);
              const canRun = rate > 0;
              const missingForm = isMissingTaxForm(w);
              return (
                <Card key={w.id} className="border-border/50">
                  <CardContent className="p-4 flex items-center gap-3 flex-wrap">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="font-semibold text-foreground">{w.name}</p>
                        {missingForm && (
                          <Badge
                            variant="outline"
                            className="bg-amber-500/10 text-amber-700 border-amber-200 gap-1"
                            data-testid={`badge-payroll-missing-tax-form-${w.id}`}
                          >
                            <AlertTriangle className="h-3 w-3" />
                            {t("payroll.missingForm", { form: expectedFormLabel(w) })}
                          </Badge>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground truncate">{w.email}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-muted-foreground">{t("payroll.w2.rate")}</p>
                      <p className="font-semibold tabular-nums text-foreground">{rate > 0 ? `${fmt(rate)}${t("payroll.perHour")}` : t("payroll.w2.notSet")}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-muted-foreground">{t("payroll.w2.fed")}</p>
                      <p className="font-semibold tabular-nums text-foreground">{fedPct.toFixed(2)}%</p>
                    </div>
                    <Button size="sm" disabled={!canRun} onClick={() => openW2(w)} className="rounded-xl gap-1.5">
                      <Plus className="h-4 w-4" /> {t("payroll.runPay")}
                    </Button>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>

      {/* 1099 contractors */}
      <div>
        <h3 className="text-sm font-semibold text-foreground mb-3 flex items-center gap-2">
          <Briefcase className="h-4 w-4 text-primary" /> {t("payroll.c1099.title")}
          <Badge variant="secondary" className="rounded-full text-xs">{c1099Workers.length}</Badge>
        </h3>
        {workersLoading ? (
          <div className="space-y-2">{[1,2].map(i => <Skeleton key={i} className="h-16 rounded-xl" />)}</div>
        ) : c1099Workers.length === 0 ? (
          <p className="text-sm text-muted-foreground italic">{t("payroll.c1099.empty")}</p>
        ) : (
          <div className="space-y-2">
            {c1099Workers.map(w => (
              <Card key={w.id} className="border-border/50">
                <CardContent className="p-4 flex items-center gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="font-semibold text-foreground">{w.name}</p>
                      {isMissingTaxForm(w) && (
                        <Badge
                          variant="outline"
                          className="bg-amber-500/10 text-amber-700 border-amber-200 gap-1"
                          data-testid={`badge-payroll-missing-tax-form-${w.id}`}
                        >
                          <AlertTriangle className="h-3 w-3" />
                          {t("payroll.missingForm", { form: expectedFormLabel(w) })}
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground truncate">{w.email}</p>
                  </div>
                  <Button size="sm" onClick={() => open1099(w)} className="rounded-xl gap-1.5">
                    <Plus className="h-4 w-4" /> {t("payroll.payForJob")}
                  </Button>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </div>

      {/* Recent runs */}
      <div>
        <h3 className="text-sm font-semibold text-foreground mb-3 flex items-center gap-2">
          <DollarSign className="h-4 w-4 text-primary" /> {t("payroll.runs.title")}
        </h3>
        {/* History filters — server-side; changing any field resets paging */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 mb-3">
          <div>
            <label className="text-xs font-medium text-muted-foreground">{t("payroll.filters.from")}</label>
            <Input
              type="date"
              value={filterFrom}
              onChange={e => setFilterFrom(e.target.value)}
              className="rounded-xl mt-1 h-9"
              data-testid="input-payroll-filter-from"
            />
          </div>
          <div>
            <label className="text-xs font-medium text-muted-foreground">{t("payroll.filters.to")}</label>
            <Input
              type="date"
              value={filterTo}
              onChange={e => setFilterTo(e.target.value)}
              className="rounded-xl mt-1 h-9"
              data-testid="input-payroll-filter-to"
            />
          </div>
          <div>
            <label className="text-xs font-medium text-muted-foreground">{t("payroll.filters.worker")}</label>
            <select
              value={filterWorkerId}
              onChange={e => setFilterWorkerId(e.target.value)}
              className="rounded-xl mt-1 h-9 w-full border border-input bg-background px-2 text-sm"
              data-testid="select-payroll-filter-worker"
            >
              <option value="">{t("payroll.filters.allWorkers")}</option>
              {(workers ?? []).map(w => (
                <option key={w.id} value={String(w.id)}>{w.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-xs font-medium text-muted-foreground">{t("payroll.filters.classification")}</label>
            <select
              value={filterClassification}
              onChange={e => setFilterClassification(e.target.value as "" | "w2" | "1099")}
              className="rounded-xl mt-1 h-9 w-full border border-input bg-background px-2 text-sm"
              data-testid="select-payroll-filter-classification"
            >
              <option value="">{t("payroll.filters.allClassifications")}</option>
              <option value="w2">W2</option>
              <option value="1099">1099</option>
            </select>
          </div>
          <div className="flex items-end">
            <Button
              variant="outline"
              size="sm"
              className="rounded-xl h-9 w-full"
              onClick={() => {
                setFilterFrom("");
                setFilterTo("");
                setFilterWorkerId("");
                setFilterClassification("");
              }}
              disabled={!filterFrom && !filterTo && !filterWorkerId && !filterClassification}
              data-testid="button-payroll-filter-clear"
            >
              {t("payroll.filters.clear")}
            </Button>
          </div>
        </div>
        {runsLoading ? (
          <div className="space-y-2">{[1,2,3].map(i => <Skeleton key={i} className="h-16 rounded-xl" />)}</div>
        ) : !runs?.length ? (
          <Card><CardContent className="py-10 text-center">
            <FileText className="h-10 w-10 text-muted-foreground/30 mx-auto mb-2" />
            <p className="text-sm text-muted-foreground">{t("payroll.runs.empty")}</p>
          </CardContent></Card>
        ) : (
          <div className="space-y-2">
            {runs.map(r => (
              <Card key={r.id} className="border-border/50">
                <CardContent className="p-4 flex items-center gap-3 flex-wrap">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="font-semibold text-foreground">{r.workerName ?? "—"}</p>
                      <Badge variant="outline" className={r.classification === "w2" ? "text-xs bg-blue-50 text-blue-700 border-blue-200" : "text-xs bg-purple-50 text-purple-700 border-purple-200"}>
                        {r.classification === "w2" ? "W2" : "1099"}
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground truncate">
                      {r.jobTitle ? `${r.jobTitle} · ` : ""}
                      {formatDate(new Date((r.payDate ?? r.createdAt) + (r.payDate ? "T00:00:00" : "")))}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-muted-foreground">{t("payroll.runs.gross")}</p>
                    <p className="text-sm font-semibold tabular-nums text-foreground">{fmt(Number(r.gross))}</p>
                  </div>
                  {r.classification === "w2" && (
                    <>
                      <div className="text-right">
                        <p className="text-xs text-muted-foreground">{t("payroll.preview.fed")}</p>
                        <p className="text-sm tabular-nums text-red-600">−{fmt(Number(r.federalAmount))}</p>
                      </div>
                      <div className="text-right">
                        <p className="text-xs text-muted-foreground">{t("payroll.preview.state")}</p>
                        <p className="text-sm tabular-nums text-red-600">−{fmt(Number(r.stateAmount))}</p>
                      </div>
                      <div className="text-right">
                        <p className="text-xs text-muted-foreground">{t("payroll.preview.ss")}</p>
                        <p className="text-sm tabular-nums text-red-600">−{fmt(Number(r.socialSecurityAmount))}</p>
                      </div>
                      <div className="text-right">
                        <p className="text-xs text-muted-foreground">{t("payroll.preview.medicare")}</p>
                        <p className="text-sm tabular-nums text-red-600">−{fmt(Number(r.medicareAmount))}</p>
                      </div>
                    </>
                  )}
                  <div className="text-right">
                    <p className="text-xs text-muted-foreground">{t("payroll.runs.net")}</p>
                    <p className="text-sm font-bold tabular-nums text-green-600">{fmt(Number(r.net))}</p>
                  </div>
                  {r.driveWebViewLink && (
                    <a href={r.driveWebViewLink} target="_blank" rel="noopener noreferrer">
                      <Button variant="outline" size="sm" className="rounded-xl gap-1.5">
                        <ExternalLink className="h-3.5 w-3.5" /> PDF
                      </Button>
                    </a>
                  )}
                </CardContent>
              </Card>
            ))}
            {hasNextPage && (
              <div className="flex justify-center pt-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="rounded-xl"
                  onClick={() => fetchNextPage()}
                  disabled={isFetchingNextPage}
                  data-testid="button-payroll-load-more"
                >
                  {isFetchingNextPage ? (
                    <><Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> {t("payroll.runs.loading")}</>
                  ) : (
                    t("payroll.runs.loadMore")
                  )}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* W2 Dialog */}
      <Dialog open={dialogMode === "w2"} onOpenChange={(o) => !o && closeDialog()}>
        <DialogContent className="sm:max-w-md rounded-2xl max-h-[90vh] overflow-y-auto">
          <DialogTitle>{t("payroll.dialog.w2Title")} — {selectedWorker?.name}</DialogTitle>
          <div className="space-y-4 pt-2">
            {selectedWorker && isMissingTaxForm(selectedWorker) && (
              <div
                className="rounded-xl border border-amber-200 bg-amber-50 text-amber-900 p-3 flex items-start gap-2 text-sm"
                data-testid="banner-payroll-missing-tax-form"
              >
                <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-amber-600" />
                <div>
                  <p className="font-medium">{t("payroll.noFormOnFile", { form: expectedFormLabel(selectedWorker), name: selectedWorker.name })}</p>
                  <p className="text-xs">{t("payroll.w2.formRecommend")}</p>
                </div>
              </div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="text-xs font-medium text-muted-foreground">{t("payroll.dialog.hours")} *</label>
                <Input type="number" step="0.25" min="0" value={hours} onChange={e => setHours(e.target.value)} className="rounded-xl mt-1" />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">{t("payroll.dialog.hourlyRate")} *</label>
                <Input type="number" step="0.01" min="0" value={rateOverride} onChange={e => setRateOverride(e.target.value)} className="rounded-xl mt-1" />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">{t("payroll.dialog.payDate")}</label>
                <Input type="date" value={payDate} onChange={e => setPayDate(e.target.value)} className="rounded-xl mt-1" />
              </div>
            </div>
            <div>
              <label className="text-xs font-medium text-muted-foreground">{t("payroll.dialog.notes")}</label>
              <Input value={notes} onChange={e => setNotes(e.target.value)} className="rounded-xl mt-1" />
            </div>
            {w2Preview && (
              <div className="rounded-xl border border-border/50 bg-muted/30 p-3 space-y-1 text-sm tabular-nums">
                <div className="flex justify-between font-semibold"><span>{t("payroll.preview.gross")}</span><span>{fmt(w2Preview.gross)}</span></div>
                <div className="flex justify-between text-red-600"><span>{t("payroll.preview.fed")} ({w2Preview.fedPct.toFixed(2)}%)</span><span>−{fmt(w2Preview.fed)}</span></div>
                <div className="flex justify-between text-red-600"><span>{t("payroll.preview.state")} ({IL_STATE}%)</span><span>−{fmt(w2Preview.st)}</span></div>
                <div className="flex justify-between text-red-600"><span>{t("payroll.preview.ss")} ({SS}%)</span><span>−{fmt(w2Preview.ss)}</span></div>
                <div className="flex justify-between text-red-600"><span>{t("payroll.preview.medicare")} ({MED}%)</span><span>−{fmt(w2Preview.md)}</span></div>
                <div className="flex justify-between font-bold text-foreground border-t border-border/50 pt-1 mt-1"><span>{t("payroll.preview.net")}</span><span className="text-green-600">{fmt(w2Preview.net)}</span></div>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={closeDialog} className="rounded-xl">{t("common.cancel")}</Button>
            <Button onClick={submitW2} disabled={w2Mutation.isPending} className="rounded-xl bg-primary gap-1.5">
              {w2Mutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <DollarSign className="h-4 w-4" />}
              {t("payroll.dialog.savePay")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 1099 Dialog */}
      <Dialog open={dialogMode === "1099"} onOpenChange={(o) => !o && closeDialog()}>
        <DialogContent className="sm:max-w-md rounded-2xl max-h-[90vh] overflow-y-auto">
          <DialogTitle>{t("payroll.dialog.c1099Title")} — {selectedWorker?.name}</DialogTitle>
          <div className="space-y-4 pt-2">
            {selectedWorker && isMissingTaxForm(selectedWorker) && (
              <div
                className="rounded-xl border border-amber-200 bg-amber-50 text-amber-900 p-3 flex items-start gap-2 text-sm"
                data-testid="banner-payroll-missing-tax-form-1099"
              >
                <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-amber-600" />
                <div>
                  <p className="font-medium">{t("payroll.noFormOnFile", { form: expectedFormLabel(selectedWorker), name: selectedWorker.name })}</p>
                  <p className="text-xs">{t("payroll.c1099.formRecommend")}</p>
                </div>
              </div>
            )}
            <div>
              <label className="text-xs font-medium text-muted-foreground">{t("payroll.dialog.job")} *</label>
              <select
                value={selectedJobId}
                onChange={e => {
                  setSelectedJobId(e.target.value);
                  // Suggest the contractor payout (see @/lib/payout) — but
                  // leave the field editable so the office can override.
                  const j = selectedWorker?.unpaidJobs.find(x => String(x.id) === e.target.value);
                  const tv = j?.totalValue ? parseFloat(j.totalValue) : 0;
                  if (tv > 0) setGross1099(suggestedWorkerPayout(tv, subPayoutPercent).toFixed(2));
                  else setGross1099("");
                }}
                className="mt-1 w-full h-10 rounded-xl border border-input bg-background px-3 text-sm"
              >
                <option value="">
                  {(selectedWorker?.unpaidJobs.length ?? 0) === 0
                    ? t("payroll.dialog.noUnpaidJobs")
                    : t("payroll.dialog.selectJob")}
                </option>
                {selectedWorker?.unpaidJobs.map(j => (
                  <option key={j.id} value={j.id}>
                    {j.title}
                    {j.totalValue ? ` — ${fmt(parseFloat(j.totalValue))}` : ""}
                  </option>
                ))}
              </select>
              {selectedJobId && (
                <p className="text-[11px] text-muted-foreground mt-1">{t("payroll.dialog.suggested60")}</p>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-muted-foreground">{t("payroll.dialog.grossAmount")} *</label>
                <Input type="number" step="0.01" min="0" value={gross1099} onChange={e => setGross1099(e.target.value)} className="rounded-xl mt-1" />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-foreground">{t("payroll.dialog.payDate")}</label>
                <Input type="date" value={payDate} onChange={e => setPayDate(e.target.value)} className="rounded-xl mt-1" />
              </div>
            </div>
            <div>
              <label className="text-xs font-medium text-muted-foreground">{t("payroll.dialog.notes")}</label>
              <Input value={notes} onChange={e => setNotes(e.target.value)} className="rounded-xl mt-1" />
            </div>
            <p className="text-xs text-muted-foreground italic">{t("payroll.c1099.taxNote")}</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={closeDialog} className="rounded-xl">{t("common.cancel")}</Button>
            <Button onClick={submit1099} disabled={c1099Mutation.isPending} className="rounded-xl bg-primary gap-1.5">
              {c1099Mutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <DollarSign className="h-4 w-4" />}
              {t("payroll.dialog.savePay")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      </TabsContent>

      <TabsContent value="drafts" className="space-y-4 mt-0">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
              <FileText className="h-4 w-4 text-primary" /> {t("payroll.drafts.title")}
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">{t("payroll.drafts.subtitle")}</p>
          </div>
          <Button
            size="sm"
            className="rounded-xl gap-1.5"
            onClick={() => generateDraftsMutation.mutate()}
            disabled={generateDraftsMutation.isPending}
            data-testid="button-generate-drafts"
          >
            {generateDraftsMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
            {t("payroll.drafts.generate")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="rounded-xl gap-1.5"
            onClick={() => setTsDialogOpen(true)}
            data-testid="button-drafts-from-timesheets"
          >
            <Clock className="h-4 w-4" />
            {t("payroll.ts.button")}
          </Button>
        </div>

        <Dialog open={tsDialogOpen} onOpenChange={setTsDialogOpen}>
          <DialogContent>
            <DialogTitle>{t("payroll.ts.title")}</DialogTitle>
            <p className="text-sm text-muted-foreground">{t("payroll.ts.help")}</p>
            <div className="space-y-3">
              <div>
                <label className="text-sm font-medium">{t("payroll.ts.weekStart")}</label>
                <Input type="date" value={tsWeekStart} onChange={(e) => setTsWeekStart(e.target.value)} data-testid="input-ts-week-start" />
                <p className="text-xs text-muted-foreground mt-1">{t("payroll.ts.weekStartHelp")}</p>
              </div>
              <div>
                <label className="text-sm font-medium">{t("payroll.ts.weeks")}</label>
                <Input type="number" min={1} max={6} value={tsWeeks} onChange={(e) => setTsWeeks(e.target.value)} data-testid="input-ts-weeks" />
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setTsDialogOpen(false)}>{t("common.cancel")}</Button>
              <Button
                onClick={() => fromTimesheetsMutation.mutate()}
                disabled={!tsWeekStart || fromTimesheetsMutation.isPending}
                data-testid="button-ts-create-drafts"
              >
                {fromTimesheetsMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {t("payroll.ts.create")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {draftsLoading ? (
          <div className="space-y-2">{[1,2,3].map(i => <Skeleton key={i} className="h-20 rounded-xl" />)}</div>
        ) : !drafts?.length ? (
          <Card><CardContent className="py-10 text-center">
            <FileText className="h-10 w-10 text-muted-foreground/30 mx-auto mb-2" />
            <p className="text-sm text-muted-foreground">{t("payroll.drafts.empty")}</p>
          </CardContent></Card>
        ) : (
          <div className="space-y-2">
            {drafts.map(d => {
              const hoursVal = draftHours[d.id] ?? d.hours ?? "";
              const rate = Number(d.hourlyRate ?? 0);
              return (
                <Card key={d.id} className="border-border/50" data-testid={`draft-row-${d.id}`}>
                  <CardContent className="p-4 flex items-center gap-3 flex-wrap">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="font-semibold text-foreground">{d.workerName ?? "—"}</p>
                        <Badge variant="outline" className="text-xs bg-blue-50 text-blue-700 border-blue-200">W2</Badge>
                      </div>
                      <p className="text-xs text-muted-foreground truncate">
                        {rate > 0 ? `${fmt(rate)}${t("payroll.perHour")}` : ""}
                      </p>
                    </div>
                    <div>
                      <label className="text-xs text-muted-foreground">{t("payroll.drafts.hours")}</label>
                      <Input
                        type="number"
                        step="0.25"
                        min="0"
                        value={hoursVal}
                        onChange={e => setDraftHours(prev => ({ ...prev, [d.id]: e.target.value }))}
                        className="rounded-xl mt-1 h-9 w-24"
                        data-testid={`input-draft-hours-${d.id}`}
                      />
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-muted-foreground">{t("payroll.drafts.gross")}</p>
                      <p className="text-sm font-semibold tabular-nums text-foreground">{fmt(Number(d.gross))}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-muted-foreground">{t("payroll.drafts.net")}</p>
                      <p className="text-sm font-bold tabular-nums text-green-600">{fmt(Number(d.net))}</p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        className="rounded-xl gap-1.5"
                        onClick={() => saveDraft(d)}
                        disabled={editDraftMutation.isPending}
                        data-testid={`button-save-draft-${d.id}`}
                      >
                        <Save className="h-3.5 w-3.5" /> {t("payroll.drafts.save")}
                      </Button>
                      <Button
                        size="sm"
                        className="rounded-xl gap-1.5"
                        onClick={() => publishDraftMutation.mutate(d.id)}
                        disabled={publishDraftMutation.isPending}
                        data-testid={`button-publish-draft-${d.id}`}
                      >
                        {publishDraftMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                        {t("payroll.drafts.publish")}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="rounded-xl text-red-600 hover:text-red-700 hover:bg-red-50"
                        onClick={() => deleteDraftMutation.mutate(d.id)}
                        disabled={deleteDraftMutation.isPending}
                        data-testid={`button-delete-draft-${d.id}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </TabsContent>
    </Tabs>
  );
}
