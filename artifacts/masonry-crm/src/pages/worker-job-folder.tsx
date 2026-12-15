import { useEffect, useState } from "react";
import { useLocation, useParams, Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ArrowLeft,
  MapPin,
  Phone,
  Mail,
  CalendarDays,
  FileText,
  Image as ImageIcon,
  DollarSign,
  ClipboardCheck,
  Loader2,
  Eye,
  Briefcase,
} from "lucide-react";
import { useT, translate, getCurrentLocale } from "@/lib/i18n";
import { openServerDoc } from "@/lib/open-server-doc";
import { useToast } from "@/hooks/use-toast";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

function authHeaders(): HeadersInit {
  const token = localStorage.getItem("workerToken") ?? "";
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

async function apiFetch<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, { headers: authHeaders(), ...init });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(typeof body.error === "string" ? body.error : translate("wjf.loadFailed"));
  }
  return body as T;
}

// Worker-portal file URL: the worker token rides in the query string so the
// request authorizes without an ambient session; the actual open still goes
// through openServerDoc so the bytes are fetched in-context and the session
// can never be dropped across a new-tab/PWA boundary.
function workerFileUrl(driveFileId: string | null | undefined): string {
  const token = localStorage.getItem("workerToken") ?? "";
  if (driveFileId) return `${BASE}/api/drive/files/${driveFileId}?token=${encodeURIComponent(token)}`;
  return "";
}

function formatPayout(payout: number | null | undefined, notSetLabel: string): string {
  if (payout == null) return notSetLabel;
  const locale = getCurrentLocale();
  return `$${payout.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatDate(value: string | null | undefined, locale: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" });
}

interface FolderDoc {
  id: number;
  jobId: number;
  objectPath: string | null;
  driveFileId: string | null;
  fileName: string;
  fileType: string | null;
  category: string;
  notes: string | null;
  createdAt: string | null;
}

interface FolderPhoto {
  id: number;
  jobId: number;
  workerId: number | null;
  workerName: string | null;
  objectPath: string | null;
  driveFileId: string | null;
  caption: string | null;
  visibleToClient: boolean | null;
  createdAt: string | null;
}

interface WorkerFolder {
  job: {
    id: number;
    title: string;
    clientName: string | null;
    clientEmail: string | null;
    clientPhone: string | null;
    jobType: string | null;
    status: string;
    description: string | null;
    address: string | null;
    city: string | null;
    state: string | null;
    squareFootage: number | null;
    concreteDepth: number | null;
    concreteMix: string | null;
    estimatedYards: number | null;
    phase: string | null;
    startDate: string | null;
    endDate: string | null;
    permitNeeded: boolean;
    permitCompletedAt: string | null;
    createdAt: string | null;
    updatedAt: string;
  };
  lead: {
    id: number;
    rccNumber: string | null;
    company: string | null;
    address: string | null;
    phone: string | null;
    email: string | null;
    projectedStartDate: string | null;
  } | null;
  documents: FolderDoc[];
  photos: FolderPhoto[];
  isPrimary: boolean;
  myPayout: number | null;
  updatedAt: string;
}

function statusLabel(t: (k: string) => string, status: string): string {
  const key = `wmj.st.${status}`;
  const label = t(key);
  return label === key ? status.replace(/_/g, " ") : label;
}

function categoryLabel(t: (k: string) => string, category: string): string {
  const key = `wjf.cat.${category}`;
  const label = t(key);
  return label === key ? category.replace(/-/g, " ") : label;
}

function DocRow({ doc }: { doc: FolderDoc }) {
  const t = useT();
  const locale = getCurrentLocale();
  const { toast } = useToast();
  const [opening, setOpening] = useState(false);
  const canOpen = !!doc.driveFileId;

  const view = async () => {
    if (!canOpen || opening) return;
    setOpening(true);
    try {
      const result = await openServerDoc({ url: workerFileUrl(doc.driveFileId) });
      if (!result.ok) {
        toast({ variant: "destructive", description: result.message ?? t("wjf.loadFailed") });
      }
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="flex items-center gap-3 py-2.5" data-testid={`row-doc-${doc.id}`}>
      <FileText className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden={true} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium truncate">{doc.fileName}</p>
        <p className="text-xs text-muted-foreground">
          {categoryLabel(t, doc.category)}
          {doc.createdAt ? ` · ${formatDate(doc.createdAt, locale)}` : ""}
        </p>
      </div>
      {canOpen ? (
        <Button
          size="sm"
          variant="outline"
          className="rounded-xl shrink-0"
          onClick={view}
          disabled={opening}
          data-testid={`button-view-doc-${doc.id}`}
        >
          {opening ? <Loader2 className="h-4 w-4 animate-spin" /> : <Eye className="h-4 w-4" aria-hidden={true} />}
          <span className="ml-1">{t("wjf.view")}</span>
        </Button>
      ) : (
        <span className="text-xs text-muted-foreground shrink-0">{t("wjf.fileUnavailable")}</span>
      )}
    </div>
  );
}

function PhotoTile({ photo }: { photo: FolderPhoto }) {
  const t = useT();
  const locale = getCurrentLocale();
  const { toast } = useToast();
  const canOpen = !!photo.driveFileId;
  const url = workerFileUrl(photo.driveFileId);

  const view = async () => {
    if (!canOpen) return;
    const result = await openServerDoc({ url });
    if (!result.ok) {
      toast({ variant: "destructive", description: result.message ?? t("wjf.loadFailed") });
    }
  };

  return (
    <button
      type="button"
      onClick={view}
      className="text-left rounded-xl overflow-hidden border bg-muted/30 focus:outline-none focus:ring-2 focus:ring-primary"
      data-testid={`tile-photo-${photo.id}`}
    >
      {canOpen ? (
        <img src={url} alt={photo.caption ?? ""} loading="lazy" className="w-full aspect-square object-cover" />
      ) : (
        <div className="w-full aspect-square flex items-center justify-center">
          <ImageIcon className="h-8 w-8 text-muted-foreground/40" aria-hidden={true} />
        </div>
      )}
      {(photo.caption || photo.workerName || photo.createdAt) && (
        <div className="px-2 py-1.5">
          {photo.caption && <p className="text-xs font-medium truncate">{photo.caption}</p>}
          <p className="text-[11px] text-muted-foreground truncate">
            {[photo.workerName, formatDate(photo.createdAt, locale)].filter(Boolean).join(" · ")}
          </p>
        </div>
      )}
    </button>
  );
}

export default function WorkerJobFolder() {
  const params = useParams<{ jobId: string }>();
  const jobId = Number(params.jobId);
  const [, navigate] = useLocation();
  const t = useT();
  const locale = getCurrentLocale();

  useEffect(() => {
    if (!localStorage.getItem("workerToken")) navigate("/worker-portal");
  }, [navigate]);

  const { data: folder, isLoading, error } = useQuery<WorkerFolder>({
    queryKey: ["worker-job-folder", jobId],
    queryFn: () => apiFetch<WorkerFolder>(`/worker-portal/jobs/${jobId}/folder`),
    enabled: Number.isFinite(jobId),
  });

  const back = (
    <Link href="/worker-portal/my-jobs" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground" data-testid="link-back-my-jobs">
      <ArrowLeft className="h-4 w-4" aria-hidden={true} />
      {t("wjf.back")}
    </Link>
  );

  if (!Number.isFinite(jobId)) {
    return <div className="py-16 text-center text-muted-foreground">{t("wjf.loadFailed")}</div>;
  }

  if (isLoading) {
    return (
      <div className="space-y-4 max-w-2xl mx-auto" data-testid="page-worker-job-folder">
        {back}
        <Skeleton className="h-28 rounded-2xl" />
        <Skeleton className="h-48 rounded-2xl" />
        <Skeleton className="h-40 rounded-2xl" />
      </div>
    );
  }

  if (error || !folder) {
    return (
      <div className="space-y-4 max-w-2xl mx-auto" data-testid="page-worker-job-folder">
        {back}
        <div className="rounded-2xl border bg-card p-6 text-center text-sm text-destructive" data-testid="text-folder-error">
          {error instanceof Error ? error.message : t("wjf.loadFailed")}
        </div>
      </div>
    );
  }

  const { job, lead } = folder;
  const specs: Array<[string, string]> = [];
  if (job.squareFootage != null) specs.push([t("wjf.sqFt"), String(job.squareFootage)]);
  if (job.concreteDepth != null) specs.push([t("wjf.depth"), `${job.concreteDepth}"`]);
  if (job.concreteMix) specs.push([t("wjf.mix"), job.concreteMix]);
  if (job.estimatedYards != null) specs.push([t("wjf.yards"), String(job.estimatedYards)]);

  const address = job.address ?? lead?.address ?? null;
  const cityState = [job.city, job.state].filter(Boolean).join(", ");
  const phone = job.clientPhone ?? lead?.phone ?? null;
  const email = job.clientEmail ?? lead?.email ?? null;

  return (
    <div className="space-y-4 max-w-2xl mx-auto pb-8" data-testid="page-worker-job-folder">
      {back}

      {/* Header */}
      <div className="rounded-2xl border bg-card p-4 shadow-sm">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h1 className="text-lg font-bold leading-tight truncate" data-testid="text-folder-title">
              {job.clientName || job.title}
            </h1>
            {lead?.rccNumber && <p className="text-xs text-muted-foreground mt-0.5">{lead.rccNumber}</p>}
          </div>
          <Badge variant="outline" className="shrink-0" data-testid="badge-folder-status">
            {statusLabel(t, job.status)}
          </Badge>
        </div>
        {job.jobType && (
          <p className="mt-2 flex items-center gap-2 text-sm text-muted-foreground">
            <Briefcase className="h-3.5 w-3.5" aria-hidden={true} />
            <span className="capitalize">{job.jobType}</span>
            {job.phase ? <span>· {job.phase}</span> : null}
          </p>
        )}
      </div>

      {/* The one money card a worker sees: their own payout (primary only). */}
      {folder.isPrimary && (
        <div className="rounded-2xl border bg-card p-4 shadow-sm flex items-center gap-3" data-testid="card-my-payout">
          <div className="h-10 w-10 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
            <DollarSign className="h-5 w-5 text-primary" aria-hidden={true} />
          </div>
          <div className="min-w-0">
            <p className="text-sm text-muted-foreground">{t("wjf.payout")}</p>
            <p className="text-lg font-bold" data-testid="text-my-payout">
              {formatPayout(folder.myPayout, t("wjf.notSet"))}
            </p>
          </div>
        </div>
      )}

      {/* Client & job details */}
      <div className="rounded-2xl border bg-card p-4 shadow-sm space-y-2.5">
        <h2 className="font-semibold text-sm">{t("wjf.details")}</h2>
        {address && (
          <p className="flex items-start gap-2 text-sm">
            <MapPin className="h-4 w-4 text-muted-foreground shrink-0 mt-0.5" aria-hidden={true} />
            <span>
              {address}
              {cityState ? <span className="text-muted-foreground"> · {cityState}</span> : null}
            </span>
          </p>
        )}
        {phone && (
          <p className="flex items-center gap-2 text-sm">
            <Phone className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden={true} />
            <a href={`tel:${phone}`} className="text-primary underline-offset-2 hover:underline">{phone}</a>
          </p>
        )}
        {email && (
          <p className="flex items-center gap-2 text-sm">
            <Mail className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden={true} />
            <a href={`mailto:${email}`} className="text-primary underline-offset-2 hover:underline break-all">{email}</a>
          </p>
        )}
        {(job.startDate || job.endDate) && (
          <p className="flex items-center gap-2 text-sm">
            <CalendarDays className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden={true} />
            <span>
              {formatDate(job.startDate, locale) ?? "—"}
              {job.endDate ? ` → ${formatDate(job.endDate, locale)}` : ""}
            </span>
          </p>
        )}
        {specs.length > 0 && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1 text-sm text-muted-foreground">
            {specs.map(([label, value]) => (
              <span key={label}>
                {label}: <span className="text-foreground font-medium">{value}</span>
              </span>
            ))}
          </div>
        )}
        {job.description && (
          <div className="pt-1">
            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">{t("wjf.scope")}</p>
            <p className="mt-1 text-sm whitespace-pre-wrap">{job.description}</p>
          </div>
        )}
      </div>

      {/* Permit status — only when the source quote flagged a permit. */}
      {job.permitNeeded && (
        <div className="rounded-2xl border bg-card p-4 shadow-sm flex items-center gap-3" data-testid="card-permit">
          <ClipboardCheck className="h-5 w-5 text-muted-foreground shrink-0" aria-hidden={true} />
          <p className="text-sm font-medium flex-1">{t("wjf.permitRequired")}</p>
          {job.permitCompletedAt ? (
            <Badge className="bg-emerald-600 text-white border-transparent">{t("wjf.permitCompleted")}</Badge>
          ) : (
            <Badge variant="outline" className="text-amber-700 border-amber-300 dark:text-amber-300 dark:border-amber-700">
              {t("wjf.permitPending")}
            </Badge>
          )}
        </div>
      )}

      {/* Documents (financial categories are already stripped server-side). */}
      <div className="rounded-2xl border bg-card p-4 shadow-sm">
        <h2 className="font-semibold text-sm">{t("wjf.documents")}</h2>
        {folder.documents.length === 0 ? (
          <p className="mt-3 text-sm text-muted-foreground" data-testid="empty-folder-docs">{t("wjf.noDocuments")}</p>
        ) : (
          <div className="mt-1 divide-y">
            {folder.documents.map((d) => (
              <DocRow key={d.id} doc={d} />
            ))}
          </div>
        )}
      </div>

      {/* Photos */}
      <div className="rounded-2xl border bg-card p-4 shadow-sm">
        <h2 className="font-semibold text-sm">{t("wjf.photos")}</h2>
        {folder.photos.length === 0 ? (
          <p className="mt-3 text-sm text-muted-foreground" data-testid="empty-folder-photos">{t("wjf.noPhotos")}</p>
        ) : (
          <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 gap-2">
            {folder.photos.map((p) => (
              <PhotoTile key={p.id} photo={p} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
