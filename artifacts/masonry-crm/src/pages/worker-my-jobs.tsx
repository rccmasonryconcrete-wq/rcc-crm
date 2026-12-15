import { useEffect } from "react";
import { useLocation, Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Briefcase,
  MapPin,
  CalendarDays,
  ChevronRight,
  DollarSign,
  CheckCircle2,
  FolderOpen,
} from "lucide-react";
import { useT, translate, getCurrentLocale } from "@/lib/i18n";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

function authHeaders(): HeadersInit {
  const token = localStorage.getItem("workerToken") ?? "";
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

async function apiFetch<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, { headers: authHeaders(), ...init });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(typeof body.error === "string" ? body.error : translate("wmj.loadFailed"));
  }
  return body as T;
}

// Same localized money formatting the lead detail page uses.
function formatPayout(payout: number | null | undefined, notSetLabel: string): string {
  if (payout == null) return notSetLabel;
  const locale = getCurrentLocale();
  return `$${payout.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export interface MyJob {
  leadId: number;
  firstName: string | null;
  lastName: string | null;
  rccNumber: string | null;
  address: string | null;
  projectType: string | null;
  projectedStartDate: string | null;
  stage: string;
  jobId: number | null;
  jobTitle: string | null;
  jobStatus: string | null;
  startDate: string | null;
  endDate: string | null;
  updatedAt: string;
  isPrimary: boolean;
  // Omitted by the API for non-primary (co-assigned) workers.
  payout?: number | null;
  paid: boolean;
}

// One display status per row: the linked job's status wins once a job
// exists; before that the lead stage tells the story.
function displayStatus(j: MyJob): string {
  return j.jobStatus ?? j.stage;
}

function statusLabel(t: (k: string) => string, status: string): string {
  const key = `wmj.st.${status}`;
  const label = t(key);
  // useT falls back to the key itself for unknown statuses; degrade to a
  // readable raw value instead of showing "wmj.st.foo".
  return label === key ? status.replace(/_/g, " ") : label;
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case "completed":
      return "bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-800";
    case "active":
    case "in_progress":
      return "bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-900/40 dark:text-amber-300 dark:border-amber-800";
    case "scheduled":
      return "bg-blue-100 text-blue-800 border-blue-200 dark:bg-blue-900/40 dark:text-blue-300 dark:border-blue-800";
    default:
      return "bg-muted text-muted-foreground border-transparent";
  }
}

function formatDate(value: string | null, locale: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" });
}

function JobCard({ job }: { job: MyJob }) {
  const t = useT();
  const locale = getCurrentLocale();
  const clientName = `${job.firstName ?? ""} ${job.lastName ?? ""}`.trim() || job.jobTitle || "—";
  const status = displayStatus(job);
  const when = formatDate(job.startDate ?? job.projectedStartDate, locale);

  const body = (
    <div
      className={`rounded-2xl border bg-card p-4 shadow-sm transition-colors ${
        job.jobId != null ? "active:bg-accent/50 hover:border-primary/40 cursor-pointer" : ""
      }`}
      data-testid={`card-myjob-${job.leadId}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-semibold leading-tight truncate">{clientName}</p>
          {job.rccNumber && (
            <p className="text-xs text-muted-foreground mt-0.5">{job.rccNumber}</p>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {job.paid && (
            <Badge
              className="bg-emerald-600 text-white border-transparent gap-1"
              data-testid={`badge-paid-${job.leadId}`}
            >
              <CheckCircle2 className="h-3 w-3" aria-hidden={true} />
              {t("wmj.paid")}
            </Badge>
          )}
          <Badge variant="outline" className={statusBadgeClass(status)} data-testid={`badge-status-${job.leadId}`}>
            {statusLabel(t, status)}
          </Badge>
        </div>
      </div>

      <div className="mt-3 space-y-1.5 text-sm text-muted-foreground">
        {job.address && (
          <p className="flex items-center gap-2 min-w-0">
            <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden={true} />
            <span className="truncate">{job.address}</span>
          </p>
        )}
        {when && (
          <p className="flex items-center gap-2">
            <CalendarDays className="h-3.5 w-3.5 shrink-0" aria-hidden={true} />
            <span>{when}</span>
          </p>
        )}
        {job.projectType && (
          <p className="flex items-center gap-2">
            <Briefcase className="h-3.5 w-3.5 shrink-0" aria-hidden={true} />
            <span className="capitalize">{job.projectType}</span>
          </p>
        )}
      </div>

      {/* Money rule: the API omits `payout` entirely for co-assigned
          (non-primary) workers, so this row only renders for primaries. */}
      {job.isPrimary && (
        <div className="mt-3 flex items-center gap-2 rounded-xl bg-primary/5 px-3 py-2">
          <DollarSign className="h-4 w-4 text-primary shrink-0" aria-hidden={true} />
          <span className="text-sm text-muted-foreground">{t("wmj.payout")}</span>
          <span className="ml-auto font-semibold" data-testid={`text-payout-${job.leadId}`}>
            {formatPayout(job.payout, t("wmj.notSet"))}
          </span>
        </div>
      )}

      <div className="mt-3 flex items-center justify-end gap-1 text-sm">
        {job.jobId != null ? (
          <span className="flex items-center gap-1 font-medium text-primary" data-testid={`link-folder-${job.leadId}`}>
            <FolderOpen className="h-4 w-4" aria-hidden={true} />
            {t("wmj.openFolder")}
            <ChevronRight className="h-4 w-4" aria-hidden={true} />
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">{t("wmj.noFolder")}</span>
        )}
      </div>
    </div>
  );

  return job.jobId != null ? (
    <Link href={`/worker-portal/my-jobs/${job.jobId}`} className="block">
      {body}
    </Link>
  ) : (
    body
  );
}

export default function WorkerMyJobs() {
  const [, navigate] = useLocation();
  const t = useT();

  // Same login gate the rest of the worker portal uses.
  useEffect(() => {
    if (!localStorage.getItem("workerToken")) navigate("/worker-portal");
  }, [navigate]);

  const { data: jobs, isLoading, error } = useQuery<MyJob[]>({
    queryKey: ["worker-my-jobs"],
    queryFn: () => apiFetch<MyJob[]>("/worker-portal/my-jobs"),
  });

  return (
    <div className="space-y-4 max-w-2xl mx-auto" data-testid="page-worker-my-jobs">
      <div>
        <h1 className="text-xl font-bold flex items-center gap-2">
          <Briefcase className="h-5 w-5 text-primary" aria-hidden={true} />
          {t("wmj.title")}
        </h1>
        <p className="text-sm text-muted-foreground mt-1">{t("wmj.subtitle")}</p>
      </div>

      {isLoading && (
        <div className="space-y-3">
          <Skeleton className="h-36 rounded-2xl" />
          <Skeleton className="h-36 rounded-2xl" />
          <Skeleton className="h-36 rounded-2xl" />
        </div>
      )}

      {!isLoading && error && (
        <div className="rounded-2xl border bg-card p-6 text-center text-sm text-destructive" data-testid="text-myjobs-error">
          {error instanceof Error ? error.message : t("wmj.loadFailed")}
        </div>
      )}

      {!isLoading && !error && (jobs?.length ?? 0) === 0 && (
        <div className="rounded-2xl border bg-card p-8 text-center" data-testid="empty-myjobs">
          <FolderOpen className="h-10 w-10 mx-auto text-muted-foreground/40" aria-hidden={true} />
          <p className="mt-3 font-medium">{t("wmj.empty.title")}</p>
          <p className="mt-1 text-sm text-muted-foreground">{t("wmj.empty.body")}</p>
        </div>
      )}

      {!isLoading && !error && (jobs?.length ?? 0) > 0 && (
        <div className="space-y-3">
          {jobs!.map((j) => (
            <JobCard key={j.leadId} job={j} />
          ))}
        </div>
      )}
    </div>
  );
}
