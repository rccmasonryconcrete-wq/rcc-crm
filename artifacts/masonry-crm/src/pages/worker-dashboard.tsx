import { useState, useRef, useEffect } from "react";
import { Link, useLocation } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import WorkerTimeTab from "./worker-time-tab";
import {
  LogOut, Camera, Receipt, Upload, ChevronDown, ChevronRight,
  MapPin, Image as ImageIcon, DollarSign, Loader2, X, Check,
  Folder, Phone, CalendarDays, Send, ChevronLeft,
  FileText, ExternalLink, Trash2, AlertTriangle, ScanLine, RefreshCw,
  CheckCircle2, XCircle, Clock3,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useT, getCurrentLocale } from "@/lib/i18n";
import { useListWorkerOpenJobs } from "@workspace/api-client-react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

function authHeaders(): HeadersInit {
  const token = localStorage.getItem("workerToken") ?? "";
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}/api${path}`, {
    headers: authHeaders(),
    ...options,
  });
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `Request failed (${res.status})`);
  return body;
}

function workerFileUrl(driveFileId: string | null | undefined, objectPath: string | null | undefined): string {
  const token = localStorage.getItem("workerToken") ?? "";
  if (driveFileId) return `${BASE}/api/drive/files/${driveFileId}?token=${encodeURIComponent(token)}`;
  if (objectPath) return `${BASE}/api/storage/objects${objectPath}`;
  return "";
}

interface Job {
  id: number;
  title: string;
  status: string;
  address: string | null;
  city: string | null;
  state: string | null;
  phase: string | null;
  updatedAt: string;
  clientFirstName: string | null;
  clientLastName: string | null;
}

// A likely-duplicate expense returned by POST /ai/check-duplicate-expense.
interface DuplicateCandidate {
  id: number;
  jobId: number;
  jobTitle: string | null;
  date: string;
  amount: string;
  category: string;
  description: string;
  score: number;
}

// Subset of /worker-portal/me used to gate role-only UI. Kept narrow so a
// future field added on the backend can't accidentally break the page.
interface WorkerMe {
  id: number;
  name: string;
  email: string;
  status: string;
  role: "member" | "foreman" | "project_manager";
  classification?: "w2" | "1099";
  hourlyRate?: string | null;
  federalWithholdingPercent?: string | null;
  // Tax form metadata for the worker's OWN W-4 / W-9 file. The server
  // never returns another worker's file here.
  taxFormDriveFileId?: string | null;
  taxFormFileName?: string | null;
  taxFormMimeType?: string | null;
  taxFormKind?: "w4" | "w9" | null;
  taxFormUploadedAt?: string | null;
}

type WorkerTaxFormFields = Pick<
  WorkerMe,
  "taxFormDriveFileId" | "taxFormFileName" | "taxFormMimeType" | "taxFormKind" | "taxFormUploadedAt"
>;

interface WorkerStats {
  completedJobs: number;
  pendingJobs: number;
}
interface AssignedLead {
  id: number;
  firstName: string;
  lastName: string;
  rccNumber: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
  projectType: string | null;
  projectedStartDate: string | null;
  stage: string;
  lastReminderSentAt: string | null;
  // True when this worker is the lead's primary (foreman); false when
  // they're only a co-assigned crew member. The API surfaces this on
  // every assigned-leads row so the UI can label crew vs. foreman.
  isPrimary: boolean;
  // Members and co-assigned non-primaries never receive `payout` from the
  // API — leave it optional so the type accurately reflects the wire.
  payout?: number | null;
}

// Mirrors the helpers used on the admin Lead Pipeline so the
// "Reminder sent Xh ago · cooldown Xh" wording stays consistent.
const REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// Localised relative-time formatter. Takes the t() function so the
// caller stays a pure render component — passing t in keeps this
// helper free of React hook ordering rules.
function relativeTimeShort(iso: string, t: (key: string, vars?: Record<string, string | number>) => string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return t("wd.justNow");
  const minutes = Math.floor(diff / (1000 * 60));
  if (minutes < 1) return t("wd.justNow");
  if (minutes < 60) return t("wd.minutesAgo", { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("wd.hoursAgo", { n: hours });
  const days = Math.floor(hours / 24);
  return t("wd.daysAgo", { n: days });
}

function cooldownHoursLeft(iso: string): number {
  const elapsed = Date.now() - new Date(iso).getTime();
  const remaining = REMINDER_COOLDOWN_MS - elapsed;
  if (remaining <= 0) return 0;
  return Math.max(1, Math.ceil(remaining / (1000 * 60 * 60)));
}

interface PhotosResponse {
  photos: { id: number; objectPath: string | null; driveFileId: string | null; caption: string | null; createdAt: string }[];
  updatedAt: string;
}

interface ExpensesResponse {
  expenses: { id: number; category: string; description: string; amount: string; date: string }[];
  updatedAt: string;
}

// Expense category options. We pair each value with its dictionary key
// so the dropdown labels translate live whenever the language toggle
// flips — much simpler than mapping the value back to a label twice.
const EXPENSE_CATEGORIES = [
  { value: "materials", labelKey: "wd.cat.materials" },
  { value: "labor",     labelKey: "wd.cat.labor" },
  { value: "overhead",  labelKey: "wd.cat.overhead" },
  { value: "profit",    labelKey: "wd.cat.profit" },
  { value: "tax",       labelKey: "wd.cat.tax" },
];

type UploadTarget =
  | { jobId: number; type: "photo" | "receipt" }
  | null;

// Simple month-grid calendar built from the worker's assigned-leads list —
// we don't need a separate endpoint because /worker-portal/leads already
// scopes results to the authenticated worker. Each day-cell shows a count
// of jobs starting that day; tapping a cell expands a list of those jobs
// below the grid.
function CalendarView({
  month,
  onPrev,
  onNext,
  onToday,
  leads,
  loading,
}: {
  month: Date;
  onPrev: () => void;
  onNext: () => void;
  onToday: () => void;
  leads: AssignedLead[];
  loading: boolean;
}) {
  const t = useT();
  const locale = getCurrentLocale();
  const [selectedDay, setSelectedDay] = useState<string | null>(null);

  // Bucket assigned leads by their projectedStartDate (YYYY-MM-DD). Leads
  // without a date are surfaced separately so the worker still sees them.
  const byDay = new Map<string, AssignedLead[]>();
  const undated: AssignedLead[] = [];
  for (const lead of leads) {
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
  const firstOfMonth = new Date(year, monthIdx, 1);
  const startWeekday = firstOfMonth.getDay(); // 0 = Sun
  const daysInMonth = new Date(year, monthIdx + 1, 0).getDate();
  const todayKey = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  })();

  // Build a 6x7 grid of day cells (some leading/trailing nulls for padding).
  const cells: (number | null)[] = [];
  for (let i = 0; i < startWeekday; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);
  while (cells.length % 7 !== 0) cells.push(null);

  const monthLabel = month.toLocaleDateString(locale, { month: "long", year: "numeric" });
  const dayKey = (d: number) =>
    `${year}-${String(monthIdx + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

  const selectedLeads = selectedDay ? (byDay.get(selectedDay) ?? []) : [];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between py-2">
        <div>
          <h2 className="text-lg font-bold text-foreground font-display" data-testid="text-calendar-month">
            {monthLabel}
          </h2>
          <p className="text-sm text-muted-foreground">{t("wd.cal.scheduled")}</p>
        </div>
        <div className="flex items-center gap-1">
          <Button variant="outline" size="icon" className="h-9 w-9 rounded-xl" onClick={onPrev} data-testid="button-cal-prev">
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button variant="outline" size="sm" className="h-9 rounded-xl text-xs px-3" onClick={onToday} data-testid="button-cal-today">
            {t("common.today")}
          </Button>
          <Button variant="outline" size="icon" className="h-9 w-9 rounded-xl" onClick={onNext} data-testid="button-cal-next">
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
                data-testid={`cell-day-${d}`}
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

      {loading ? (
        <Skeleton className="h-24 rounded-2xl" />
      ) : selectedDay ? (
        <div className="space-y-2">
          <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
            {new Date(selectedDay + "T00:00:00").toLocaleDateString(locale, { weekday: "long", month: "long", day: "numeric" })}
          </div>
          {selectedLeads.length === 0 ? (
            <p className="text-sm text-muted-foreground italic">{t("wd.cal.noJobsDay")}</p>
          ) : (
            selectedLeads.map(lead => (
              <Link
                key={lead.id}
                href={`/worker-portal/leads/${lead.id}`}
                data-testid={`cal-lead-${lead.id}`}
                className="block bg-yellow-50 dark:bg-yellow-950/30 border border-yellow-200 dark:border-yellow-800 rounded-xl px-3 py-2 text-sm hover:bg-yellow-100/70 transition-colors"
              >
                <div className="font-semibold text-foreground truncate">
                  {`${lead.firstName} ${lead.lastName}`.trim() || t("common.noName")}
                </div>
                {lead.address && (
                  <div className="text-xs text-muted-foreground truncate flex items-center gap-1 mt-0.5">
                    <MapPin className="h-3 w-3 shrink-0" /> {lead.address}
                  </div>
                )}
              </Link>
            ))
          )}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground text-center py-2">
          {t("common.tapDayHint")}
        </p>
      )}

      {undated.length > 0 && (
        <div className="space-y-2 pt-2">
          <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
            {t("common.noDateSet")}
          </div>
          {undated.map(lead => (
            <Link
              key={lead.id}
              href={`/worker-portal/leads/${lead.id}`}
              className="block bg-card border border-border/50 rounded-xl px-3 py-2 text-sm hover:bg-muted/40 transition-colors"
            >
              <div className="font-semibold text-foreground truncate">
                {`${lead.firstName} ${lead.lastName}`.trim() || t("common.noName")}
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

// Worker self-service W-4 / W-9 upload. Mirrors the admin-side TaxFormSection
// in pages/workers.tsx but talks to the worker-portal endpoints so workers
// can only ever see/replace/remove their OWN file. The admin UI continues
// to manage every worker's tax form as before.
function WorkerTaxFormCard({ me }: { me: WorkerMe | undefined }) {
  const t = useT();
  const { toast } = useToast();
  const qc = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [removing, setRemoving] = useState(false);
  // Remember the file from the last failed upload so the worker can retry the
  // exact same file with one tap. While this is set we show a persistent
  // "upload failed — retry" banner instead of relying on the transient toast,
  // so a compliance-critical W-4/W-9 can't quietly go missing after a blip.
  const [failedFile, setFailedFile] = useState<File | null>(null);

  if (!me) return <Skeleton className="h-40 rounded-2xl" />;

  const classification = me.classification;
  const formLabel = classification === "1099" ? "W-9" : classification === "w2" ? "W-4" : null;
  const disabled = !classification;
  const hasForm = !!me.taxFormDriveFileId;
  const uploadCopy = formLabel ? t("wd.tax.uploadForm", { form: formLabel }) : t("wd.tax.uploadGeneric");

  // Mirror workerFileUrl: append the bearer token in the query string so a
  // plain <a target="_blank"> can be authorized without a custom fetcher.
  const token = localStorage.getItem("workerToken") ?? "";
  const viewUrl = me.taxFormDriveFileId
    ? `${BASE}/api/drive/files/${me.taxFormDriveFileId}?token=${encodeURIComponent(token)}`
    : null;
  const uploadedDate = me.taxFormUploadedAt
    ? new Date(me.taxFormUploadedAt).toLocaleDateString(getCurrentLocale())
    : null;

  const handleSelect = () => fileInputRef.current?.click();

  const uploadFile = async (file: File) => {
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`${BASE}/api/worker-portal/me/tax-form/upload`, {
        method: "POST",
        body: fd,
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? t("wd.err.uploadFailed", { status: res.status }));
      }
      const updated = await res.json() as WorkerTaxFormFields;
      // Patch the cached /worker-portal/me so the section reflects the new
      // state immediately without waiting for a refetch round-trip.
      qc.setQueryData<WorkerMe | undefined>(["worker-me"], (prev) =>
        prev ? { ...prev, ...updated } : prev,
      );
      qc.invalidateQueries({ queryKey: ["worker-me"] });
      // The upload succeeded, so clear any prior failure banner.
      setFailedFile(null);
      toast({ title: t("wd.tax.uploaded", { form: formLabel ?? t("wd.tax.title") }) });
    } catch (err) {
      // Persist the failed file so the worker can retry the exact same upload
      // from the banner — a transient toast alone would leave the form missing.
      setFailedFile(file);
      toast({
        title: t("wd.tax.uploadFailed"),
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setUploading(false);
    }
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    await uploadFile(file);
  };

  const handleRetry = async () => {
    if (!failedFile || uploading) return;
    await uploadFile(failedFile);
  };

  const handleRemove = async () => {
    if (!hasForm) return;
    setRemoving(true);
    try {
      const res = await fetch(`${BASE}/api/worker-portal/me/tax-form`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? t("wd.err.removeFailed", { status: res.status }));
      }
      qc.setQueryData<WorkerMe | undefined>(["worker-me"], (prev) =>
        prev
          ? {
              ...prev,
              taxFormDriveFileId: null,
              taxFormFileName: null,
              taxFormMimeType: null,
              taxFormKind: null,
              taxFormUploadedAt: null,
            }
          : prev,
      );
      qc.invalidateQueries({ queryKey: ["worker-me"] });
      toast({ title: t("wd.tax.removed") });
    } catch (err) {
      toast({
        title: t("wd.tax.removeFailed"),
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="rounded-2xl border border-border/50 bg-card p-5 space-y-3" data-testid="profile-tax-form">
      <div>
        <h2 className="text-lg font-bold text-foreground font-display">{t("wd.tax.title")}</h2>
        <p className="text-xs text-muted-foreground mt-1">
          {classification === "1099"
            ? t("wd.tax.helpW9")
            : classification === "w2"
              ? t("wd.tax.helpW4")
              : t("wd.tax.helpNoClass")}
        </p>
      </div>
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf,image/png,image/jpeg"
        className="hidden"
        onChange={handleUpload}
        data-testid="profile-tax-form-input"
      />
      {failedFile && (
        <div
          className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 space-y-2"
          data-testid="profile-tax-form-error"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 text-destructive shrink-0 mt-0.5" />
            <div className="text-sm text-destructive min-w-0">
              <div className="font-medium">{t("wd.tax.uploadFailedBanner")}</div>
              <div className="text-xs text-destructive/80 truncate">{failedFile.name}</div>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={uploading}
            onClick={handleRetry}
            className="rounded-lg border-destructive/40 text-destructive hover:text-destructive"
            data-testid="profile-tax-form-retry"
          >
            {uploading ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 mr-1.5" />}
            {t("wd.tax.retry")}
          </Button>
        </div>
      )}
      {hasForm ? (
        <div className="rounded-xl border border-border/50 bg-muted/30 p-3 space-y-2">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium truncate">{me.taxFormFileName}</div>
              <div className="text-xs text-muted-foreground">
                {(me.taxFormKind === "w9" ? "W-9" : "W-4")}
                {uploadedDate ? ` • ${t("wd.tax.uploadedOn", { date: uploadedDate })}` : ""}
              </div>
            </div>
            {viewUrl && (
              <a
                href={viewUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs text-primary hover:underline shrink-0"
                data-testid="profile-tax-form-view"
              >
                {t("btn.view")} <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || uploading || removing}
              onClick={handleSelect}
              className="rounded-lg"
              data-testid="profile-tax-form-replace"
            >
              {uploading ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Upload className="h-3.5 w-3.5 mr-1.5" />}
              {t("wd.tax.replace")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={removing || uploading}
              onClick={handleRemove}
              className="rounded-lg text-destructive hover:text-destructive"
              data-testid="profile-tax-form-remove"
            >
              {removing ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5 mr-1.5" />}
              {t("wd.tax.remove")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-1">
          <Button
            type="button"
            variant="outline"
            disabled={disabled || uploading}
            onClick={handleSelect}
            className="rounded-xl h-11 w-full justify-start"
            data-testid="profile-tax-form-upload"
          >
            {uploading ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Upload className="h-4 w-4 mr-2" />}
            {uploadCopy}
          </Button>
          <p className="text-xs text-muted-foreground">{t("wd.tax.fileHint")}</p>
        </div>
      )}
    </div>
  );
}

function PayrollProfileCard({ me }: { me: WorkerMe | undefined }) {
  const t = useT();
  const { toast } = useToast();
  const qc = useQueryClient();
  // Classification (W2 vs 1099) is read-only here — only admins can change
  // it, from the office's Workers screen.
  const [hourlyRate, setHourlyRate] = useState<string>(me?.hourlyRate ?? "");
  const [fedPct, setFedPct] = useState<string>(me?.federalWithholdingPercent ?? "");

  useEffect(() => {
    setHourlyRate(me?.hourlyRate ?? "");
    setFedPct(me?.federalWithholdingPercent ?? "");
  }, [me?.hourlyRate, me?.federalWithholdingPercent]);

  const mutation = useMutation({
    mutationFn: (body: { hourlyRate?: number; federalWithholdingPercent?: number }) =>
      apiFetch("/worker-portal/me", { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["worker-me"] });
      toast({ title: t("wd.profile.saved") });
    },
    onError: (err: Error) => toast({ title: t("wd.profile.saveFailed"), description: err.message, variant: "destructive" }),
  });

  const profileRate = me?.hourlyRate ?? "";
  const profileFed = me?.federalWithholdingPercent ?? "";
  const rateChanged = hourlyRate.trim() !== "" && hourlyRate !== profileRate;
  const fedChanged = fedPct.trim() !== "" && fedPct !== profileFed;
  const dirty = rateChanged || fedChanged;

  function save() {
    const body: { hourlyRate?: number; federalWithholdingPercent?: number } = {};
    if (rateChanged) {
      const n = parseFloat(hourlyRate);
      if (isNaN(n) || n < 0) {
        toast({ title: t("wd.profile.saveFailed"), description: t("wd.profile.invalidRate"), variant: "destructive" });
        return;
      }
      body.hourlyRate = n;
    }
    if (fedChanged) {
      const n = parseFloat(fedPct);
      if (isNaN(n) || n < 0 || n > 100) {
        toast({ title: t("wd.profile.saveFailed"), description: t("wd.profile.invalidFed"), variant: "destructive" });
        return;
      }
      body.federalWithholdingPercent = n;
    }
    if (Object.keys(body).length === 0) return;
    mutation.mutate(body);
  }

  if (!me) return <Skeleton className="h-40 rounded-2xl" />;

  return (
    <div className="rounded-2xl border border-border/50 bg-card p-5 space-y-4">
      <h2 className="text-lg font-bold text-foreground font-display">{t("wd.profile.title")}</h2>

      <div className="space-y-2">
        <label className="text-sm font-medium">{t("wd.profile.classification")}</label>
        <div
          className="rounded-xl border border-border/50 bg-muted/30 px-4 py-3 text-sm font-medium"
          data-testid="profile-classification-readonly"
        >
          {me.classification === "1099" ? "1099" : "W2"}
        </div>
        <p className="text-xs text-muted-foreground">{t("wd.profile.classificationReadOnly")}</p>
      </div>

      {/* Hourly rate and federal withholding only apply to W2 workers
          — 1099 contractors are paid per-job gross with no deductions,
          so we hide the inputs entirely for 1099. */}
      {me.classification === "w2" && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
          <div className="rounded-xl border border-border/50 bg-muted/30 p-3">
            <label className="text-xs text-muted-foreground block mb-1">{t("wd.profile.rate")}</label>
            <Input
              type="number"
              step="0.01"
              min="0"
              value={hourlyRate}
              onChange={(e) => setHourlyRate(e.target.value)}
              placeholder="0.00"
              className="h-9 rounded-lg tabular-nums"
              data-testid="profile-hourly-rate"
            />
          </div>
          <div className="rounded-xl border border-border/50 bg-muted/30 p-3">
            <label className="text-xs text-muted-foreground block mb-1">{t("wd.profile.fed")} (%)</label>
            <Input
              type="number"
              step="0.01"
              min="0"
              max="100"
              value={fedPct}
              onChange={(e) => setFedPct(e.target.value)}
              placeholder="0.00"
              className="h-9 rounded-lg tabular-nums"
              data-testid="profile-fed-pct"
            />
          </div>
        </div>
      )}

      <Button
        onClick={save}
        disabled={mutation.isPending || !dirty}
        className="w-full rounded-xl h-11 bg-primary"
        data-testid="profile-save"
      >
        {mutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : t("btn.saveChanges")}
      </Button>
    </div>
  );
}

function ChangePasswordCard() {
  const t = useT();
  const { toast } = useToast();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");

  const mutation = useMutation({
    mutationFn: (body: { currentPassword: string; newPassword: string }) =>
      apiFetch("/worker-portal/change-password", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => {
      toast({ title: t("wd.password.changed") });
      setCurrent("");
      setNext("");
    },
    onError: (err: Error) =>
      toast({ title: t("wd.password.changeFailed"), description: err.message, variant: "destructive" }),
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!current || next.length < 8) return;
    mutation.mutate({ currentPassword: current, newPassword: next });
  };

  return (
    <div className="rounded-2xl border border-border/50 bg-card p-5 space-y-4" data-testid="profile-change-password">
      <h2 className="text-lg font-bold text-foreground font-display">{t("wd.password.title")}</h2>
      <p className="text-sm text-muted-foreground">{t("wd.password.desc")}</p>
      <form onSubmit={submit} className="space-y-3">
        <div className="rounded-xl border border-border/50 bg-muted/30 p-3">
          <label className="text-xs text-muted-foreground block mb-1">{t("wd.password.currentLabel")}</label>
          <Input
            type="password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            required
            autoComplete="current-password"
            className="h-9 rounded-lg"
            data-testid="input-current-password"
          />
        </div>
        <div className="rounded-xl border border-border/50 bg-muted/30 p-3">
          <label className="text-xs text-muted-foreground block mb-1">{t("wd.password.newLabel")}</label>
          <Input
            type="password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            placeholder={t("alogin.passwordMinHint")}
            required
            minLength={8}
            autoComplete="new-password"
            className="h-9 rounded-lg"
            data-testid="input-new-password"
          />
        </div>
        <Button
          type="submit"
          disabled={mutation.isPending || !current || next.length < 8}
          className="w-full rounded-xl h-11 bg-primary"
          data-testid="button-change-password"
        >
          {mutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : t("wd.password.submit")}
        </Button>
      </form>
    </div>
  );
}

export type WorkerSection = "jobs" | "time" | "calendar" | "active" | "profile";
export default function WorkerDashboard({ section }: { section: WorkerSection }) {
  const [, navigate] = useLocation();
  const t = useT();
  const { toast } = useToast();
  const locale = getCurrentLocale();
  const [expandedJob, setExpandedJob] = useState<number | null>(null);
  const [uploadTarget, setUploadTarget] = useState<UploadTarget>(null);
  const [photoCaption, setPhotoCaption] = useState("");
  const [expenseForm, setExpenseForm] = useState({ category: "materials", description: "", amount: "", date: new Date().toISOString().slice(0, 10), notes: "" });
  const [uploading, setUploading] = useState(false);
  // Receipt is held in component state until the worker hits Save — the
  // Drive upload is deferred to the atomic POST /worker-portal/jobs/:jobId/expenses
  // request so dialog cancels and navigation can't leak orphan files.
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  // Remember the file from the last failed photo upload so the worker can
  // retry the exact same file with one tap. While this is set the photo
  // dialog shows a persistent "upload failed — retry" banner instead of
  // relying only on the transient alert, so a progress photo can't quietly
  // stay unsaved after a blip. Mirrors WorkerTaxFormCard's failedFile.
  const [failedPhotoFile, setFailedPhotoFile] = useState<File | null>(null);
  // Same idea for the expense/receipt submit: the form + receipt file stay in
  // state after a failure, so retrying is just re-running submitExpense —
  // this flag keeps a persistent retry banner visible until it succeeds.
  const [expenseSubmitFailed, setExpenseSubmitFailed] = useState(false);
  // True while the AI receipt scanner is analyzing the attached file.
  // Kept separate from `uploading` so the scan button shows its own spinner
  // and Save stays enabled while we're scanning.
  const [scanning, setScanning] = useState(false);
  // Fuzzy duplicate matches surfaced after a scan (task-429). Non-empty means
  // the just-scanned receipt looks like an expense already on file; the dialog
  // shows them and lets the worker "Save anyway" or "Skip — already entered".
  const [dupCandidates, setDupCandidates] = useState<DuplicateCandidate[]>([]);
  const [checkingDup, setCheckingDup] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const receiptInputRef = useRef<HTMLInputElement>(null);
  const qc = useQueryClient();

  // Latest known job updatedAt per job id, used as the optimistic-concurrency
  // token on photo uploads so a worker upload doesn't silently clobber an
  // admin edit. JobRow rolls this forward whenever its photos query loads
  // and we roll it forward again on every successful mutation response.
  const photoUpdatedAtsRef = useRef<Map<number, string>>(new Map());

  // Same idea as photoUpdatedAtsRef but for expenses. Two crew members
  // logging expenses on the same job at the same time would otherwise
  // race each other; this lets the API reject the second write with a
  // 409 stale_write so the user sees the latest list before retrying.
  const expenseUpdatedAtsRef = useRef<Map<number, string>>(new Map());

  useEffect(() => {
    if (!localStorage.getItem("workerToken")) navigate("/worker-portal");
  }, [navigate]);

  const { data: jobs, isLoading } = useQuery<Job[]>({
    queryKey: ["worker-jobs"],
    queryFn: () => apiFetch("/worker-portal/jobs") as unknown as Promise<Job[]>,
  });

  const { data: assignedLeads, isLoading: leadsLoading } = useQuery<AssignedLead[]>({
    queryKey: ["worker-assigned-leads"],
    queryFn: () => apiFetch("/worker-portal/leads") as unknown as Promise<AssignedLead[]>,
  });

  // Pull the worker's own profile so we can branch the UI by role. We don't
  // strictly need this on the dashboard today (the only role-gated bits
  // live on the lead detail page), but loading it here means the value is
  // already cached when the user taps into a lead.
  const { data: me } = useQuery<WorkerMe>({
    queryKey: ["worker-me"],
    queryFn: () => apiFetch("/worker-portal/me") as unknown as Promise<WorkerMe>,
  });

  // Completed vs pending assigned-job counts for the stat cards on the
  // Jobs section.
  const { data: stats, isLoading: statsLoading } = useQuery<WorkerStats>({
    queryKey: ["worker-stats"],
    queryFn: () => apiFetch("/worker-portal/stats") as unknown as Promise<WorkerStats>,
  });

  const {
    data: openJobs,
    isLoading: openJobsLoading,
    isError: openJobsError,
  } = useListWorkerOpenJobs({
    query: { enabled: section === "jobs", staleTime: 30_000 },
    request: { headers: authHeaders() },
  });

  // Jump the worker to the Profile section's Tax form card. Shared by the
  // missing-tax-form banner and the red "Not Ready to Work" indicator so
  // both land on the exact same section.
  const jumpToTaxForm = () => {
    navigate("/worker-portal/profile");
    // After the Profile section mounts, scroll the Tax form card into view
    // so the worker lands on the section they were pointed at, not at the
    // top of the payroll fields above it.
    setTimeout(() => {
      const el = document.querySelector<HTMLElement>('[data-testid="profile-tax-form"]');
      el?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 300);
  };

  // Project Managers can also work jobs themselves, so they're allowed
  // to land on the regular dashboard. We surface a quick link back to the
  // PM hub so they can jump to company-wide views without retyping the
  // URL. Members and Foremen never see this.
  useEffect(() => {
    if (me?.role === "project_manager") {
      // Cache the role so a hard refresh sends them straight to /pm.
      localStorage.setItem("workerRole", me.role);
    }
  }, [me]);

  // Month being shown in the Calendar tab. Members use this to plan around
  // their own assigned jobs without having to scroll a flat list.
  const [calendarMonth, setCalendarMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });

  useEffect(() => {
    if (!jobs) return;
    for (const job of jobs) {
      if (job.updatedAt && !photoUpdatedAtsRef.current.has(job.id)) {
        photoUpdatedAtsRef.current.set(job.id, job.updatedAt);
      }
      if (job.updatedAt && !expenseUpdatedAtsRef.current.has(job.id)) {
        expenseUpdatedAtsRef.current.set(job.id, job.updatedAt);
      }
    }
  }, [jobs]);

  // The time clock is W2-only — 1099 contractors are paid per job (the API
  // also rejects them), so a deep link to /worker-portal/time bounces them
  // to the Jobs section once the profile has loaded.
  useEffect(() => {
    if (section === "time" && me && me.classification !== "w2") {
      navigate("/worker-portal/jobs", { replace: true });
    }
  }, [section, me, navigate]);

  // Core photo upload used by both the file-picker path and the retry banner,
  // so a retry re-attempts the exact same File the worker originally chose.
  const uploadPhoto = async (file: File) => {
    if (!uploadTarget || uploadTarget.type !== "photo") return;
    const expectedUpdatedAt = photoUpdatedAtsRef.current.get(uploadTarget.jobId);
    if (!expectedUpdatedAt) {
      alert(t("wd.alert.notLoaded"));
      if (photoInputRef.current) photoInputRef.current.value = "";
      return;
    }
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      if (photoCaption) formData.append("caption", photoCaption);
      formData.append("expectedUpdatedAt", expectedUpdatedAt);
      const token = localStorage.getItem("workerToken") ?? "";
      const res = await fetch(`${BASE}/api/worker-portal/jobs/${uploadTarget.jobId}/photos/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: formData,
      });
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (res.status === 409 && body?.code === "stale_write") {
        const cur = (body as { current?: { updatedAt?: string } }).current;
        if (typeof cur?.updatedAt === "string") {
          photoUpdatedAtsRef.current.set(uploadTarget.jobId, cur.updatedAt);
          // Both concurrency tokens key off jobs.updatedAt, so a fresh
          // value here also makes the expense token current.
          expenseUpdatedAtsRef.current.set(uploadTarget.jobId, cur.updatedAt);
        }
        qc.invalidateQueries({ queryKey: ["worker-photos", uploadTarget.jobId] });
        qc.invalidateQueries({ queryKey: ["worker-jobs"] });
        // The conflict path refreshed the token, so a stale-retry banner
        // would be misleading — the worker should re-pick after reviewing.
        setFailedPhotoFile(null);
        alert(t("wd.alert.photosChanged"));
        return;
      }
      if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : t("wd.err.uploadFailed", { status: res.status }));
      if (typeof body.updatedAt === "string") {
        photoUpdatedAtsRef.current.set(uploadTarget.jobId, body.updatedAt);
        expenseUpdatedAtsRef.current.set(uploadTarget.jobId, body.updatedAt);
      }
      qc.invalidateQueries({ queryKey: ["worker-photos", uploadTarget.jobId] });
      qc.invalidateQueries({ queryKey: ["worker-jobs"] });
      setFailedPhotoFile(null);
      setUploadTarget(null);
      setPhotoCaption("");
    } catch (err: unknown) {
      // Persist the failed file so the worker can retry the exact same upload
      // from the banner — the transient alert alone would leave it unsaved.
      setFailedPhotoFile(file);
      alert(err instanceof Error ? err.message : t("wd.alert.uploadFailed"));
    } finally {
      setUploading(false);
      if (photoInputRef.current) photoInputRef.current.value = "";
    }
  };

  const handlePhotoSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!uploadTarget || uploadTarget.type !== "photo") return;
    const file = e.target.files?.[0];
    if (!file) return;
    await uploadPhoto(file);
  };

  const retryPhotoUpload = async () => {
    if (!failedPhotoFile || uploading) return;
    await uploadPhoto(failedPhotoFile);
  };

  const handleReceiptSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!uploadTarget || uploadTarget.type !== "receipt") return;
    const file = e.target.files?.[0];
    if (receiptInputRef.current) receiptInputRef.current.value = "";
    if (!file) return;
    // Stage the file in memory only — the Drive upload happens atomically as
    // part of the submit request, so closing the dialog or navigating away
    // can't leak files into Drive.
    setReceiptFile(file);
  };

  // Convert a File to base64 (without the `data:...;base64,` prefix) so the
  // AI scan endpoint can ingest it the same way the admin dashboard does.
  const fileToBase64 = (file: File): Promise<string> => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

  // Worker-side "Scan with AI" — mirrors the admin's Import Document flow
  // on the main dashboard. Only image receipts are scannable; PDFs fall back
  // to manual entry the same way they do for admins.
  const scanReceipt = async () => {
    if (!receiptFile) return;
    const scanTypes = ["image/jpeg", "image/png", "image/gif", "image/webp"];
    if (!scanTypes.includes(receiptFile.type)) {
      toast({
        title: t("wd.expense.scanUnsupportedTitle"),
        description: t("wd.expense.scanUnsupportedDesc"),
        variant: "destructive",
      });
      return;
    }
    setScanning(true);
    try {
      const base64 = await fileToBase64(receiptFile);
      const token = localStorage.getItem("workerToken") ?? "";
      const res = await fetch(`${BASE}/api/ai/scan-receipt`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ image: base64, mimeType: receiptFile.type }),
      });
      if (!res.ok) throw new Error("scan failed");
      const data = await res.json() as {
        vendor: string | null; total: number | null; tax: number | null;
        date: string | null; suggestedCategory: string | null;
      };
      const validCats = new Set(["materials", "labor", "overhead"]);
      const scannedCategory = data.suggestedCategory && validCats.has(data.suggestedCategory)
        ? data.suggestedCategory
        : expenseForm.category;
      const scannedDescription = data.vendor || expenseForm.description;
      const scannedAmount = data.total != null ? String(data.total) : expenseForm.amount;
      const scannedDate = data.date || expenseForm.date;
      setExpenseForm(f => ({
        ...f,
        category: scannedCategory,
        description: scannedDescription,
        amount: scannedAmount,
        date: scannedDate,
      }));
      toast({
        title: t("wd.expense.scanDoneTitle"),
        description: t("wd.expense.scanDoneDesc"),
      });
      // Cross-reference the freshly scanned values against existing expenses
      // and surface likely duplicates before the worker saves.
      void checkDuplicates({
        category: scannedCategory,
        description: scannedDescription,
        amount: scannedAmount,
        date: scannedDate,
      });
    } catch {
      toast({
        title: t("wd.expense.scanFailedTitle"),
        description: t("wd.expense.scanFailedDesc"),
        variant: "destructive",
      });
    } finally {
      setScanning(false);
    }
  };

  // Ask the backend whether this receipt looks like an expense already on
  // file. Read-only; failures are swallowed so a hiccup never blocks saving.
  const checkDuplicates = async (input: { category: string; description: string; amount: string; date: string }) => {
    const amountNum = Number(input.amount);
    if (!Number.isFinite(amountNum) || !input.date) {
      setDupCandidates([]);
      return;
    }
    setCheckingDup(true);
    try {
      const token = localStorage.getItem("workerToken") ?? "";
      const res = await fetch(`${BASE}/api/ai/check-duplicate-expense`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          amount: amountNum,
          date: input.date,
          category: input.category,
          description: input.description,
        }),
      });
      if (!res.ok) throw new Error("check failed");
      const body = await res.json() as { candidates?: DuplicateCandidate[] };
      setDupCandidates(Array.isArray(body.candidates) ? body.candidates : []);
    } catch {
      setDupCandidates([]);
    } finally {
      setCheckingDup(false);
    }
  };

  const submitExpense = async () => {
    if (!uploadTarget || uploadTarget.type !== "receipt") return;
    if (!expenseForm.description || !expenseForm.amount || !expenseForm.date) {
      alert(t("wd.alert.fillFields"));
      return;
    }
    const jobId = uploadTarget.jobId;
    const expectedUpdatedAt = expenseUpdatedAtsRef.current.get(jobId);
    if (!expectedUpdatedAt) {
      alert(t("wd.alert.notLoaded"));
      return;
    }
    setUploading(true);
    try {
      const token = localStorage.getItem("workerToken") ?? "";
      const formData = new FormData();
      formData.append("category", expenseForm.category);
      formData.append("description", expenseForm.description);
      formData.append("amount", String(Number(expenseForm.amount)));
      formData.append("date", expenseForm.date);
      if (expenseForm.notes) formData.append("notes", expenseForm.notes);
      formData.append("expectedUpdatedAt", expectedUpdatedAt);
      if (receiptFile) formData.append("file", receiptFile);
      const res = await fetch(`${BASE}/api/worker-portal/jobs/${jobId}/expenses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: formData,
      });
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (res.status === 409 && body?.code === "stale_write") {
        const cur = (body as { current?: { updatedAt?: string } }).current;
        if (typeof cur?.updatedAt === "string") {
          expenseUpdatedAtsRef.current.set(jobId, cur.updatedAt);
        }
        qc.invalidateQueries({ queryKey: ["worker-expenses", jobId] });
        qc.invalidateQueries({ queryKey: ["worker-jobs"] });
        // Conflict, not failure — the worker should review the fresh list
        // before saving again, so don't show the retry banner here.
        setExpenseSubmitFailed(false);
        alert(t("wd.alert.expensesChanged"));
        return;
      }
      if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : t("wd.err.logExpenseFailed", { status: res.status }));
      // Duplicate-receipt short-circuit: the server returns 200 with
      // `skipped: "duplicate"` when the (company, date, amount, materials)
      // tuple already matches an existing expense. Surface that as an
      // informational alert (not an error) and reset the form like a
      // normal successful submit — the duplicate's already on file, so
      // there's nothing the worker needs to retry.
      if (body?.skipped === "duplicate") {
        if (typeof body.updatedAt === "string") {
          expenseUpdatedAtsRef.current.set(jobId, body.updatedAt);
        }
        const dupDate = typeof body.date === "string" ? body.date : expenseForm.date;
        const dupAmount = typeof body.amount === "string" ? body.amount : expenseForm.amount;
        alert(t("wd.duplicateReceipt", { date: dupDate, amount: dupAmount }));
        setExpenseSubmitFailed(false);
        setUploadTarget(null);
        setExpenseForm({ category: "materials", description: "", amount: "", date: new Date().toISOString().slice(0, 10), notes: "" });
        setReceiptFile(null);
        setDupCandidates([]);
        return;
      }
      if (typeof body.updatedAt === "string") {
        expenseUpdatedAtsRef.current.set(jobId, body.updatedAt);
        // The job's updatedAt also moved forward — keep the photo concurrency
        // token in sync so a follow-up photo upload doesn't see a stale view.
        photoUpdatedAtsRef.current.set(jobId, body.updatedAt);
      }
      qc.invalidateQueries({ queryKey: ["worker-expenses", jobId] });
      qc.invalidateQueries({ queryKey: ["worker-jobs"] });
      setExpenseSubmitFailed(false);
      setUploadTarget(null);
      setExpenseForm({ category: "materials", description: "", amount: "", date: new Date().toISOString().slice(0, 10), notes: "" });
      setReceiptFile(null);
      setDupCandidates([]);
    } catch (err: unknown) {
      // Keep a persistent retry banner up — the form + receipt file are still
      // in state, so retrying just re-runs this submit with the same data.
      setExpenseSubmitFailed(true);
      alert(err instanceof Error ? err.message : t("wd.alert.expenseFailed"));
    } finally {
      setUploading(false);
    }
  };

  // Pressable client-info card. Tapping it routes to /worker-portal/leads/:id
  // where the worker can see scope of work, payout, files, and pressable
  // contact actions. We deliberately keep this card tight — just enough
  // info to recognise the job at a glance.
  const AssignedLeadCard = ({ lead }: { lead: AssignedLead }) => {
    const fullName = `${lead.firstName} ${lead.lastName}`.trim();
    return (
      <Link
        href={`/worker-portal/leads/${lead.id}`}
        data-testid={`card-assigned-lead-${lead.id}`}
        className="block bg-yellow-50 border border-yellow-300 dark:bg-yellow-950/30 dark:border-yellow-800 rounded-2xl p-4 shadow-sm space-y-2 hover:bg-yellow-100/70 dark:hover:bg-yellow-950/50 active:scale-[0.99] transition-all"
      >
        <div className="flex items-start gap-2">
          <Folder className="h-5 w-5 text-yellow-700 dark:text-yellow-500 shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            {lead.rccNumber && (
              <div className="text-xs font-mono text-yellow-800 dark:text-yellow-400">{lead.rccNumber}</div>
            )}
            <div className="font-semibold text-foreground truncate">{fullName || t("common.noName")}</div>
          </div>
          <div className="flex flex-col items-end gap-1 shrink-0">
            <Badge className="bg-yellow-500 hover:bg-yellow-500 text-white text-[10px]">{t("wd.scheduled")}</Badge>
            {lead.isPrimary === false && (
              <Badge
                variant="outline"
                className="text-[9px] px-1 py-0 border-blue-300 text-blue-700 dark:text-blue-300"
                data-testid={`badge-crew-member-${lead.id}`}
              >
                {t("wd.crew")}
              </Badge>
            )}
          </div>
        </div>

        {lead.address && (
          <p className="text-xs text-muted-foreground flex items-center gap-1">
            <MapPin className="h-3 w-3 shrink-0" /> {lead.address}
          </p>
        )}
        {lead.phone && (
          <p className="text-xs text-muted-foreground flex items-center gap-1">
            <Phone className="h-3 w-3 shrink-0" /> {lead.phone}
          </p>
        )}

        {(lead.projectType || lead.projectedStartDate) && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {lead.projectType && (
              <Badge variant="outline" className="text-[10px] px-1.5 py-0">{lead.projectType}</Badge>
            )}
            {lead.projectedStartDate && (
              <span className="text-[11px] text-muted-foreground flex items-center gap-1">
                <CalendarDays className="h-3 w-3 text-blue-500" />
                {t("wd.start")} {new Date(lead.projectedStartDate + "T00:00:00").toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" })}
              </span>
            )}
          </div>
        )}

        {lead.lastReminderSentAt && (() => {
          const reminderIso = lead.lastReminderSentAt;
          const cooldownLeft = cooldownHoursLeft(reminderIso);
          const inCooldown = cooldownLeft > 0;
          return (
            <p
              className={`text-[11px] flex items-center gap-1 ${
                inCooldown
                  ? "text-amber-700 dark:text-amber-400 font-medium"
                  : "text-muted-foreground"
              }`}
              title={
                inCooldown
                  ? t("wd.cooldownTitle", { n: cooldownLeft })
                  : t("wd.eligibleTitle")
              }
              data-testid={`text-reminder-sent-${lead.id}`}
            >
              <Send className="h-3 w-3 shrink-0" />
              <span className="truncate">
                {t("wd.reminderSent")} {relativeTimeShort(reminderIso, t)}
                {inCooldown ? ` · ${t("wd.cooldown")} ${cooldownLeft}h` : ""}
              </span>
            </p>
          );
        })()}

        <div className="pt-2 border-t border-yellow-200 dark:border-yellow-900 flex items-center justify-end">
          <span className="text-[11px] font-medium text-yellow-800 dark:text-yellow-300 flex items-center gap-1">
            {t("wd.viewDetails")} <ChevronRight className="h-3 w-3" />
          </span>
        </div>
      </Link>
    );
  };

  const JobRow = ({ job }: { job: Job }) => {
    const isOpen = expandedJob === job.id;

    const { data: photosData } = useQuery<PhotosResponse>({
      queryKey: ["worker-photos", job.id],
      queryFn: () => apiFetch(`/worker-portal/jobs/${job.id}/photos`) as unknown as Promise<PhotosResponse>,
      enabled: isOpen,
    });
    const photos = photosData?.photos;
    useEffect(() => {
      if (photosData?.updatedAt) {
        photoUpdatedAtsRef.current.set(job.id, photosData.updatedAt);
      }
    }, [photosData?.updatedAt, job.id]);

    const { data: expensesData } = useQuery<ExpensesResponse>({
      queryKey: ["worker-expenses", job.id],
      queryFn: () => apiFetch(`/worker-portal/jobs/${job.id}/expenses`) as unknown as Promise<ExpensesResponse>,
      enabled: isOpen,
    });
    const expenses = expensesData?.expenses;
    useEffect(() => {
      if (expensesData?.updatedAt) {
        expenseUpdatedAtsRef.current.set(job.id, expensesData.updatedAt);
      }
    }, [expensesData?.updatedAt, job.id]);

    return (
      <div className="bg-card rounded-2xl border border-border/50 shadow-sm overflow-hidden">
        <button
          onClick={() => setExpandedJob(isOpen ? null : job.id)}
          className="w-full text-left p-4 flex items-center gap-3 hover:bg-muted/30 transition-colors"
        >
          <div className="flex-1 min-w-0">
            <div className="font-semibold text-foreground">{job.title}</div>
            <div className="text-xs text-muted-foreground flex items-center gap-1 mt-0.5">
              <MapPin className="h-3 w-3" />
              {[job.address, job.city, job.state].filter(Boolean).join(", ") || t("wd.noAddress")}
            </div>
          </div>
          <Badge variant="outline" className="text-xs shrink-0">{job.status.replace("_", " ")}</Badge>
          {isOpen ? <ChevronDown className="h-4 w-4 text-muted-foreground shrink-0" /> : <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />}
        </button>

        {isOpen && (
          <div className="border-t border-border/50 p-4 space-y-4">
            {/* Progress Photos */}
            <div>
              <div className="flex items-center justify-between mb-3">
                <h3 className="font-semibold text-sm text-foreground flex items-center gap-2">
                  <Camera className="h-4 w-4 text-primary" /> {t("wd.progressPhotos")}
                </h3>
                <Button
                  size="sm"
                  variant="outline"
                  className="rounded-lg text-xs"
                  onClick={() => { setUploadTarget({ jobId: job.id, type: "photo" }); setPhotoCaption(""); }}
                >
                  <Upload className="h-3 w-3 mr-1" /> {t("wd.uploadPhoto")}
                </Button>
              </div>
              {!photos?.length ? (
                <p className="text-xs text-muted-foreground italic">{t("wd.noPhotosYet")}</p>
              ) : (
                <div className="grid grid-cols-3 gap-2">
                  {photos.map(p => (
                    <div key={p.id} className="aspect-square rounded-xl overflow-hidden bg-muted border border-border/50 relative">
                      <img
                        src={workerFileUrl(p.driveFileId, p.objectPath)}
                        alt={p.caption ?? t("wd.photoAlt")}
                        className="w-full h-full object-cover"
                        onError={e => { (e.target as HTMLImageElement).style.display = "none"; }}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Expenses */}
            <div>
              <div className="flex items-center justify-between mb-3">
                <h3 className="font-semibold text-sm text-foreground flex items-center gap-2">
                  <Receipt className="h-4 w-4 text-primary" /> {t("wd.expensesReceipts")}
                </h3>
                <Button
                  size="sm"
                  variant="outline"
                  className="rounded-lg text-xs"
                  onClick={() => { setUploadTarget({ jobId: job.id, type: "receipt" }); setReceiptFile(null); }}
                >
                  <DollarSign className="h-3 w-3 mr-1" /> {t("wd.logExpense")}
                </Button>
              </div>
              {!expenses?.length ? (
                <p className="text-xs text-muted-foreground italic">{t("wd.noExpensesYet")}</p>
              ) : (
                <div className="space-y-1">
                  {expenses.map(ex => {
                    const catKey = EXPENSE_CATEGORIES.find(c => c.value === ex.category)?.labelKey;
                    const amt = Number(ex.amount).toLocaleString(locale, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    });
                    return (
                      <div key={ex.id} className="flex items-center gap-2 text-xs py-1.5 border-b border-border/30 last:border-0">
                        <span className="text-muted-foreground w-20 shrink-0">{ex.date}</span>
                        <Badge variant="outline" className="text-[10px] shrink-0">{catKey ? t(catKey) : ex.category}</Badge>
                        <span className="flex-1 text-foreground truncate">{ex.description}</span>
                        <span className="font-semibold text-foreground shrink-0">${amt}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="max-w-2xl mx-auto">
      {/* Sections are routed (sidebar links), not tabbed — only the active
          one renders. The W2 gate on Time mirrors the sidebar's. */}
      {section === "time" && me?.classification === "w2" && (
        <div className="space-y-3">
          <WorkerTimeTab />
        </div>
      )}

      {section === "jobs" && (
        <div className="space-y-3">
            <div
              className="rounded-2xl border border-primary/20 bg-gradient-to-br from-primary/10 via-card to-card p-4 shadow-sm"
              data-testid="open-jobs-dashboard-box"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Folder className="h-5 w-5 text-primary shrink-0" aria-hidden />
                    <h2 className="font-display text-base font-bold text-foreground">
                      {t("openJobs.dashboard.title")}
                    </h2>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t("openJobs.dashboard.subtitle")}
                  </p>
                </div>
                {!openJobsLoading && !openJobsError && (
                  <Badge className="rounded-full bg-primary/15 text-primary hover:bg-primary/15">
                    {openJobs?.length ?? 0}
                  </Badge>
                )}
              </div>
              {openJobsLoading ? (
                <div className="mt-3 space-y-2">
                  <Skeleton className="h-10 rounded-xl" />
                  <Skeleton className="h-10 rounded-xl" />
                </div>
              ) : openJobsError ? (
                <p className="mt-3 text-sm text-destructive">{t("openJobs.loadFailed")}</p>
              ) : !openJobs?.length ? (
                <p className="mt-3 text-sm text-muted-foreground">{t("openJobs.empty.body")}</p>
              ) : (
                <div className="mt-3 space-y-2">
                  {openJobs.slice(0, 3).map((job) => (
                    <Link
                      key={job.id}
                      href={`/worker-portal/open-jobs/${job.id}`}
                      className="flex items-center justify-between gap-3 rounded-xl border border-border/60 bg-background/70 px-3 py-2 text-sm transition-colors hover:bg-background"
                    >
                      <span className="min-w-0">
                        <span className="block truncate font-medium capitalize">
                          {t("openJobs.jobLabel", { id: job.id, type: job.jobType })}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {[job.city, job.state].filter(Boolean).join(", ") || t("openJobs.locationNotSet")}
                        </span>
                      </span>
                      <ChevronRight className="h-4 w-4 shrink-0 text-primary" aria-hidden />
                    </Link>
                  ))}
                </div>
              )}
              <Button asChild variant="outline" className="mt-3 w-full rounded-xl border-primary/25">
                <Link href="/worker-portal/open-jobs">
                  {t("openJobs.dashboard.viewAll")}
                  <ChevronRight className="ml-1 h-4 w-4" aria-hidden />
                </Link>
              </Button>
            </div>
            {/* Job stat cards — completed vs pending assigned jobs */}
            <div className="grid grid-cols-2 gap-3">
              {statsLoading ? (
                <>
                  <Skeleton className="h-24 rounded-2xl" />
                  <Skeleton className="h-24 rounded-2xl" />
                </>
              ) : (
                <>
                  <div
                    className="rounded-2xl border border-border/50 bg-card p-4 shadow-sm"
                    data-testid="stat-completed-jobs"
                  >
                    <div className="flex items-center gap-2">
                      <div className="h-8 w-8 rounded-full bg-emerald-500/10 flex items-center justify-center shrink-0">
                        <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden />
                      </div>
                      <span
                        className="text-2xl font-bold text-foreground font-display"
                        data-testid="stat-completed-jobs-count"
                      >
                        {stats?.completedJobs ?? 0}
                      </span>
                    </div>
                    <div className="text-xs text-muted-foreground mt-2">
                      {t("wd.stats.completed")}
                    </div>
                  </div>
                  <div
                    className="rounded-2xl border border-border/50 bg-card p-4 shadow-sm"
                    data-testid="stat-pending-jobs"
                  >
                    <div className="flex items-center gap-2">
                      <div className="h-8 w-8 rounded-full bg-amber-500/10 flex items-center justify-center shrink-0">
                        <Clock3 className="h-4 w-4 text-amber-600" aria-hidden />
                      </div>
                      <span
                        className="text-2xl font-bold text-foreground font-display"
                        data-testid="stat-pending-jobs-count"
                      >
                        {stats?.pendingJobs ?? 0}
                      </span>
                    </div>
                    <div className="text-xs text-muted-foreground mt-2">
                      {t("wd.stats.pending")}
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* Ready-to-work indicator, driven by the worker's tax form
                (W-9 for 1099, W-4 for W-2). Green = form on file; red taps
                through to the Profile section's upload card. */}
            {me && (me.taxFormDriveFileId ? (
              <div
                className="rounded-2xl border border-emerald-300 bg-emerald-50 dark:bg-emerald-950/30 dark:border-emerald-800 p-4 flex items-center gap-3"
                data-testid="readiness-ready"
              >
                <CheckCircle2 className="h-6 w-6 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden />
                <div className="min-w-0">
                  <div className="font-semibold text-sm text-emerald-800 dark:text-emerald-300">
                    {t("wd.ready.ready")}
                  </div>
                  <div className="text-xs text-emerald-700/80 dark:text-emerald-400/80">
                    {t("wd.ready.readyDesc", {
                      form: me.taxFormKind === "w9" ? "W-9" : me.taxFormKind === "w4" ? "W-4" : t("wd.ready.formFallback"),
                    })}
                  </div>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={jumpToTaxForm}
                data-testid="readiness-not-ready"
                className="w-full text-left rounded-2xl border border-red-300 bg-red-50 dark:bg-red-950/30 dark:border-red-800 p-4 flex items-center gap-3 hover:bg-red-100/70 dark:hover:bg-red-950/50 transition-colors"
              >
                <XCircle className="h-6 w-6 text-red-600 dark:text-red-400 shrink-0" aria-hidden />
                <div className="flex-1 min-w-0">
                  <div className="font-semibold text-sm text-red-800 dark:text-red-300">
                    {t("wd.ready.notReady")}
                  </div>
                  <div className="text-xs text-red-700/80 dark:text-red-400/80">
                    {t("wd.ready.notReadyDesc", {
                      form: me.classification === "1099" ? "W-9" : me.classification === "w2" ? "W-4" : t("wd.ready.formFallback"),
                    })}
                  </div>
                </div>
                <ChevronRight className="h-4 w-4 text-red-600 dark:text-red-400 shrink-0" aria-hidden />
              </button>
            ))}

            {me && !me.taxFormDriveFileId && (
              <button
                type="button"
                onClick={jumpToTaxForm}
                data-testid="banner-missing-tax-form"
                className="w-full text-left rounded-2xl border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 p-4 flex items-start gap-3 hover:bg-amber-100/70 dark:hover:bg-amber-950/50 transition-colors"
              >
                <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="flex-1 min-w-0">
                  <div className="font-semibold text-sm text-foreground">
                    {t("wd.taxNudge.title", {
                      form: me.classification === "1099" ? "W-9" : me.classification === "w2" ? "W-4" : t("wd.taxNudge.formGeneric"),
                    })}
                  </div>
                  <div className="text-xs text-muted-foreground mt-0.5">
                    {me.classification
                      ? t("wd.taxNudge.body", {
                          form: me.classification === "1099" ? "W-9" : "W-4",
                        })
                      : t("wd.taxNudge.bodyNoClass")}
                  </div>
                </div>
                <span className="text-xs font-semibold text-amber-700 dark:text-amber-300 shrink-0 flex items-center gap-1">
                  {t("wd.taxNudge.cta")} <ChevronRight className="h-3.5 w-3.5" />
                </span>
              </button>
            )}
            <div className="py-2">
              <h2 className="text-lg font-bold text-foreground font-display">{t("wd.assignedTitle")}</h2>
              <p className="text-sm text-muted-foreground">{t("wd.assignedSubtitle")}</p>
            </div>
            {leadsLoading ? (
              Array(2).fill(0).map((_, i) => <Skeleton key={i} className="h-32 rounded-2xl" />)
            ) : !assignedLeads?.length ? (
              <div className="text-center py-12 text-muted-foreground" data-testid="text-no-assigned-jobs">
                {t("wd.noAssigned")}
              </div>
            ) : (
              assignedLeads.map(lead => <AssignedLeadCard key={lead.id} lead={lead} />)
            )}
        </div>
      )}

      {section === "calendar" && (
        <div className="space-y-3">
          <CalendarView
            month={calendarMonth}
            onPrev={() => setCalendarMonth(m => new Date(m.getFullYear(), m.getMonth() - 1, 1))}
            onNext={() => setCalendarMonth(m => new Date(m.getFullYear(), m.getMonth() + 1, 1))}
            onToday={() => {
              const d = new Date();
              setCalendarMonth(new Date(d.getFullYear(), d.getMonth(), 1));
            }}
            leads={assignedLeads ?? []}
            loading={leadsLoading}
          />
        </div>
      )}

      {section === "active" && (
        <div className="space-y-3">
          <div className="py-2">
            <h2 className="text-lg font-bold text-foreground font-display">{t("wd.activeTitle")}</h2>
            <p className="text-sm text-muted-foreground">{t("wd.activeSubtitle")}</p>
          </div>
          {isLoading ? (
            Array(3).fill(0).map((_, i) => <Skeleton key={i} className="h-20 rounded-2xl" />)
          ) : !jobs?.length ? (
            <div className="text-center py-12 text-muted-foreground">{t("wd.noActive")}</div>
          ) : (
            jobs.map(job => <JobRow key={job.id} job={job} />)
          )}
        </div>
      )}

      {section === "profile" && (
        <div className="space-y-3">
          <PayrollProfileCard me={me} />
          <ChangePasswordCard />
          <WorkerTaxFormCard me={me} />
        </div>
      )}

      {/* Hidden file inputs */}
      <input ref={photoInputRef} type="file" accept="image/*" className="hidden" onChange={handlePhotoSelect} />
      <input ref={receiptInputRef} type="file" accept="image/*,.pdf" className="hidden" onChange={handleReceiptSelect} />

      {/* Photo upload modal */}
      <Dialog open={uploadTarget?.type === "photo"} onOpenChange={open => { if (!open) { setUploadTarget(null); setFailedPhotoFile(null); } }}>
        <DialogContent className="sm:max-w-sm rounded-2xl p-0 overflow-hidden border-border/50 shadow-2xl flex flex-col max-h-[90vh]">
          <div className="bg-secondary/50 p-5 border-b border-border/50 shrink-0">
            <DialogTitle className="text-lg font-display flex items-center gap-2"><Camera className="h-4 w-4 text-primary" /> {t("wd.uploadProgressPhotoTitle")}</DialogTitle>
          </div>
          <div className="p-5 space-y-4 overflow-y-auto min-h-0 flex-1">
            <div className="space-y-2">
              <label className="text-sm font-medium">{t("wd.captionLabel")}</label>
              <Input value={photoCaption} onChange={e => setPhotoCaption(e.target.value)} className="rounded-xl bg-background" placeholder={t("wd.captionPlaceholder")} />
            </div>
            {failedPhotoFile && (
              <div
                className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 space-y-2"
                data-testid="photo-upload-error"
              >
                <div className="flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 text-destructive shrink-0 mt-0.5" />
                  <div className="text-sm text-destructive min-w-0">
                    <div className="font-medium">{t("wd.photo.uploadFailedBanner")}</div>
                    <div className="text-xs text-destructive/80 truncate">{failedPhotoFile.name}</div>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={uploading}
                  onClick={retryPhotoUpload}
                  className="rounded-lg border-destructive/40 text-destructive hover:text-destructive"
                  data-testid="photo-upload-retry"
                >
                  {uploading ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 mr-1.5" />}
                  {t("wd.photo.retry")}
                </Button>
              </div>
            )}
          </div>
          <DialogFooter className="p-5 border-t border-border/50 bg-background gap-2 shrink-0">
            <Button variant="outline" onClick={() => { setUploadTarget(null); setFailedPhotoFile(null); }} className="rounded-xl">{t("common.cancel")}</Button>
            <Button
              disabled={uploading}
              className="rounded-xl bg-primary"
              onClick={() => photoInputRef.current?.click()}
            >
              {uploading ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <ImageIcon className="h-4 w-4 mr-1" />}
              {uploading ? t("common.uploading") : t("wd.choosePhoto")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Expense log modal */}
      <Dialog open={uploadTarget?.type === "receipt"} onOpenChange={open => { if (!open) { setUploadTarget(null); setReceiptFile(null); setScanning(false); setDupCandidates([]); setExpenseSubmitFailed(false); setExpenseForm({ category: "materials", description: "", amount: "", date: new Date().toISOString().slice(0, 10), notes: "" }); } }}>
        <DialogContent className="sm:max-w-sm rounded-2xl p-0 overflow-hidden border-border/50 shadow-2xl max-h-[90vh] overflow-y-auto">
          <div className="bg-secondary/50 p-5 border-b border-border/50">
            <DialogTitle className="text-lg font-display flex items-center gap-2"><Receipt className="h-4 w-4 text-primary" /> {t("wd.expense.title")}</DialogTitle>
          </div>
          <div className="p-5 space-y-4">
            <div className="space-y-2">
              <label className="text-sm font-medium">{t("wd.expense.category")} *</label>
              <select
                value={expenseForm.category}
                onChange={e => setExpenseForm(f => ({ ...f, category: e.target.value }))}
                className="w-full h-10 rounded-xl border border-input bg-background px-3 text-sm"
              >
                {EXPENSE_CATEGORIES.map(c => <option key={c.value} value={c.value}>{t(c.labelKey)}</option>)}
              </select>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t("wd.expense.description")} *</label>
              <Input value={expenseForm.description} onChange={e => setExpenseForm(f => ({ ...f, description: e.target.value }))} className="rounded-xl bg-background" placeholder={t("wd.expense.descriptionPlaceholder")} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-2">
                <label className="text-sm font-medium">{t("wd.expense.amount")} *</label>
                <Input type="number" step="0.01" value={expenseForm.amount} onChange={e => setExpenseForm(f => ({ ...f, amount: e.target.value }))} className="rounded-xl bg-background" placeholder={t("wd.expense.amountPlaceholder")} />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium">{t("wd.expense.date")} *</label>
                <Input type="date" value={expenseForm.date} onChange={e => setExpenseForm(f => ({ ...f, date: e.target.value }))} className="rounded-xl bg-background" />
              </div>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t("wd.expense.notes")}</label>
              <Input value={expenseForm.notes} onChange={e => setExpenseForm(f => ({ ...f, notes: e.target.value }))} className="rounded-xl bg-background" placeholder={t("wd.expense.notesPlaceholder")} />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t("wd.expense.receipt")}</label>
              {receiptFile ? (
                <div className="space-y-2">
                  <div className="flex items-center gap-2 p-2 rounded-xl bg-green-500/10 border border-green-200 text-green-700 text-sm">
                    <Check className="h-4 w-4" /> {t("wd.expense.receiptAttached")}
                    <button onClick={() => { setReceiptFile(null); setDupCandidates([]); }} disabled={uploading || scanning} className="ml-auto"><X className="h-3 w-3" /></button>
                  </div>
                  {receiptFile.type.startsWith("image/") && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={uploading || scanning}
                      className="rounded-xl w-full"
                      onClick={scanReceipt}
                    >
                      {scanning
                        ? <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                        : <ScanLine className="h-4 w-4 mr-1" />}
                      {scanning ? t("wd.expense.scanning") : t("wd.expense.scanWithAi")}
                    </Button>
                  )}
                </div>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={uploading}
                  className="rounded-xl w-full"
                  onClick={() => receiptInputRef.current?.click()}
                >
                  <Upload className="h-4 w-4 mr-1" />
                  {t("wd.expense.attachReceipt")}
                </Button>
              )}
            </div>
            {checkingDup && (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin" /> {t("dupCheck.checking")}
              </p>
            )}
            {expenseSubmitFailed && (
              <div
                className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 space-y-2"
                data-testid="expense-submit-error"
              >
                <div className="flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 text-destructive shrink-0 mt-0.5" />
                  <div className="text-sm text-destructive min-w-0">
                    <div className="font-medium">{t("wd.expense.submitFailedBanner")}</div>
                    {receiptFile && <div className="text-xs text-destructive/80 truncate">{receiptFile.name}</div>}
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={uploading}
                  onClick={submitExpense}
                  className="rounded-lg border-destructive/40 text-destructive hover:text-destructive"
                  data-testid="expense-submit-retry"
                >
                  {uploading ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5 mr-1.5" />}
                  {t("wd.expense.retry")}
                </Button>
              </div>
            )}
            {dupCandidates.length > 0 && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-2">
                <div className="flex items-center gap-1.5 text-sm font-semibold text-amber-800">
                  <AlertTriangle className="h-4 w-4" /> {t("dupCheck.title")}
                </div>
                <p className="text-xs text-amber-700">{t("dupCheck.desc")}</p>
                <ul className="space-y-1">
                  {dupCandidates.map(c => {
                    const scannedAmt = Number.parseFloat(expenseForm.amount);
                    const candAmt = Number.parseFloat(c.amount);
                    const diff = Number.isFinite(scannedAmt) && Number.isFinite(candAmt) ? Math.abs(candAmt - scannedAmt) : NaN;
                    return (
                      <li key={c.id} className="text-xs text-amber-900">
                        {c.jobTitle
                          ? t("dupCheck.lineWithJob", { description: c.description, amount: c.amount, date: c.date, job: c.jobTitle })
                          : t("dupCheck.line", { description: c.description, amount: c.amount, date: c.date })}
                        {Number.isFinite(diff) && (
                          <span className="font-semibold"> · {diff < 0.005 ? t("dupCheck.amountExact") : t("dupCheck.amountDiff", { diff: diff.toFixed(2) })}</span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
          <DialogFooter className="p-5 border-t border-border/50 bg-background gap-2">
            {dupCandidates.length > 0 ? (
              <>
                <Button variant="outline" disabled={uploading} onClick={() => { setUploadTarget(null); setReceiptFile(null); setDupCandidates([]); setExpenseSubmitFailed(false); setExpenseForm({ category: "materials", description: "", amount: "", date: new Date().toISOString().slice(0, 10), notes: "" }); }} className="rounded-xl">{t("dupCheck.skip")}</Button>
                <Button disabled={uploading} onClick={() => { setDupCandidates([]); void submitExpense(); }} className="rounded-xl bg-primary">
                  {uploading ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : null}
                  {t("dupCheck.saveAnyway")}
                </Button>
              </>
            ) : (
              <>
                <Button variant="outline" onClick={() => { setUploadTarget(null); setExpenseSubmitFailed(false); }} className="rounded-xl">{t("common.cancel")}</Button>
                <Button disabled={uploading} onClick={submitExpense} className="rounded-xl bg-primary">
                  {uploading ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : null}
                  {t("wd.expense.save")}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </div>
  );
}
