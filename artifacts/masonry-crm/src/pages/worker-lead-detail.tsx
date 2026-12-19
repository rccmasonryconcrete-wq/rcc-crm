import { useEffect, useState } from "react";
import { useLocation, useParams, Link } from "wouter";
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  ArrowLeft,
  MapPin,
  Phone,
  Mail,
  CalendarDays,
  Loader2,
  DollarSign,
  ClipboardList,
  CheckCircle2,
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
    throw new Error(typeof body.error === "string" ? body.error : translate("lead.requestFailed", { status: res.status }));
  }
  return body as T;
}

// Localised payout formatter. Spanish locale uses "1.234,56" grouping
// while English uses "1,234.56"; both keep two fraction digits.
function formatPayout(
  payout: number | null | undefined,
  notSetLabel: string,
): string {
  if (payout == null) return notSetLabel;
  const locale = getCurrentLocale();
  return `$${payout.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

interface CoAssignedWorker {
  workerId: number;
  workerName: string | null;
  isPrimary: boolean;
}

interface LeadDetail {
  id: number;
  firstName: string | null;
  lastName: string | null;
  rccNumber: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
  projectType: string | null;
  projectedStartDate: string | null;
  notes: string | null;
  stage: string;
  // True when this worker is the primary (foreman) on this lead.
  // Pricing is surfaced iff isPrimary === true; role does not factor
  // in, so this flag is the full pricing gate.
  isPrimary: boolean;
  // Everyone else on the crew, sorted primary-first. The current
  // worker is not included.
  coAssignedWorkers: CoAssignedWorker[];
  // The API omits `payout` entirely for co-assigned (non-primary)
  // workers, so it's optional.
  payout?: number | null;
}

export default function WorkerLeadDetail() {
  const params = useParams<{ leadId: string }>();
  const leadId = Number(params.leadId);
  const [, navigate] = useLocation();
  const qc = useQueryClient();
  const t = useT();
  const locale = getCurrentLocale();

  // Send the worker back to the login page if their token has been
  // wiped (e.g. they logged out in another tab). Same gate the
  // dashboard uses.
  useEffect(() => {
    if (!localStorage.getItem("workerToken")) navigate("/worker-portal");
  }, [navigate]);

  const { data: lead, isLoading, error } = useQuery<LeadDetail>({
    queryKey: ["worker-lead", leadId],
    queryFn: () => apiFetch<LeadDetail>(`/worker-portal/leads/${leadId}`),
    enabled: Number.isFinite(leadId),
  });

  // The payout card is gated purely on `lead.isPrimary`. The server
  // already omits `payout` for non-primaries, so we don't need to
  // round-trip the worker role here.

  // POST /worker-portal/leads/:id/complete moves the lead to "completed"
  // server-side and fires the admin notification. On success we kick the
  // user back to the dashboard — the lead won't appear in their list any
  // more (it's no longer "scheduled"), so staying on this page would just
  // show a stale 404 next refresh.
  const completeMutation = useMutation<{ ok: true }, Error>({
    mutationFn: () =>
      apiFetch<{ ok: true }>(`/worker-portal/leads/${leadId}/complete`, {
        method: "POST",
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["worker-assigned-leads"] });
      qc.invalidateQueries({ queryKey: ["worker-lead", leadId] });
      navigate("/worker-portal/jobs");
    },
    onError: (err) => {
      alert(err.message || t("wld.alert.completeFailed"));
    },
  });

  const [confirmCompleteOpen, setConfirmCompleteOpen] = useState(false);

  if (!Number.isFinite(leadId)) {
    return (
      <div className="py-16 text-center text-muted-foreground">
        {t("wld.invalid")}
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="max-w-2xl mx-auto space-y-3">
        <Skeleton className="h-8 w-32" />
        <Skeleton className="h-32 rounded-2xl" />
        <Skeleton className="h-24 rounded-2xl" />
        <Skeleton className="h-24 rounded-2xl" />
      </div>
    );
  }

  if (error || !lead) {
    return (
      <div className="py-16 text-center">
        <p className="text-muted-foreground mb-4">
          {error instanceof Error ? error.message : t("wld.notFound")}
        </p>
        <Link href="/worker-portal/jobs">
          <Button variant="outline" className="rounded-xl">
            <ArrowLeft className="h-4 w-4 mr-1" /> {t("wld.backToJobs")}
          </Button>
        </Link>
      </div>
    );
  }

  const fullName = `${lead.firstName ?? ""} ${lead.lastName ?? ""}`.trim() || t("common.noName");
  const mapsUrl = lead.address
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(lead.address)}`
    : null;

  return (
    <div className="max-w-2xl mx-auto pb-12">
      {/* Page header — back link + lead identity. Language toggle and
          logout live in the shared sidebar now. */}
      <div className="bg-card border border-border/50 rounded-2xl px-4 py-3 flex items-center gap-3 mb-4">
        <Link href="/worker-portal/jobs">
          <Button variant="ghost" size="icon" className="h-9 w-9" data-testid="button-back-to-jobs">
            <ArrowLeft className="h-5 w-5" />
          </Button>
        </Link>
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-foreground truncate">{fullName}</div>
          {lead.rccNumber && (
            <div className="text-xs font-mono text-muted-foreground">RCC #{lead.rccNumber}</div>
          )}
        </div>
        <Badge className="bg-yellow-500 hover:bg-yellow-500 text-white text-[10px] shrink-0">
          {t("wd.scheduled")}
        </Badge>
      </div>

      <div className="space-y-4">
        {/* Client info card */}
        <section
          className="bg-card border border-border/50 rounded-2xl p-4 shadow-sm space-y-3"
          data-testid="card-client-info"
        >
          <h2 className="text-sm font-semibold text-foreground">{t("wld.client")}</h2>

          {lead.phone ? (
            <a
              href={`tel:${lead.phone.replace(/[^+0-9]/g, "")}`}
              className="flex items-center gap-3 p-3 -mx-1 rounded-xl bg-secondary/40 hover:bg-secondary/60 active:bg-secondary transition-colors"
              data-testid="link-phone"
            >
              <Phone className="h-4 w-4 text-primary shrink-0" />
              <span className="text-sm font-medium text-foreground">{lead.phone}</span>
              <span className="ml-auto text-xs text-muted-foreground">{t("wld.tapToCall")}</span>
            </a>
          ) : (
            <div className="flex items-center gap-3 p-3 -mx-1 rounded-xl bg-secondary/30 text-muted-foreground">
              <Phone className="h-4 w-4 shrink-0" />
              <span className="text-sm">{t("wld.noPhone")}</span>
            </div>
          )}

          {mapsUrl ? (
            <a
              href={mapsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-start gap-3 p-3 -mx-1 rounded-xl bg-secondary/40 hover:bg-secondary/60 active:bg-secondary transition-colors"
              data-testid="link-address"
            >
              <MapPin className="h-4 w-4 text-primary shrink-0 mt-0.5" />
              <span className="text-sm text-foreground flex-1">{lead.address}</span>
              <span className="text-xs text-muted-foreground self-center">{t("wld.openInMaps")}</span>
            </a>
          ) : (
            <div className="flex items-center gap-3 p-3 -mx-1 rounded-xl bg-secondary/30 text-muted-foreground">
              <MapPin className="h-4 w-4 shrink-0" />
              <span className="text-sm">{t("wld.noAddressFile")}</span>
            </div>
          )}

          {lead.email && (
            <a
              href={`mailto:${lead.email}`}
              className="flex items-center gap-3 p-3 -mx-1 rounded-xl bg-secondary/40 hover:bg-secondary/60 active:bg-secondary transition-colors"
              data-testid="link-email"
            >
              <Mail className="h-4 w-4 text-primary shrink-0" />
              <span className="text-sm text-foreground truncate">{lead.email}</span>
            </a>
          )}

          {(lead.projectType || lead.projectedStartDate) && (
            <div className="flex flex-wrap gap-2 pt-1">
              {lead.projectType && (
                <Badge variant="outline" className="text-[11px]">
                  {lead.projectType}
                </Badge>
              )}
              {lead.projectedStartDate && (
                <Badge
                  variant="outline"
                  className="text-[11px] gap-1 border-blue-300 text-blue-700 dark:text-blue-300"
                >
                  <CalendarDays className="h-3 w-3" />
                  {t("wd.start")} {new Date(lead.projectedStartDate + "T00:00:00").toLocaleDateString(locale, {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                  })}
                </Badge>
              )}
            </div>
          )}
        </section>

        {/* Co-assigned crew — show the rest of the workers on this job
            so everyone can see who else is on site. Primary (foreman) is
            sorted first and marked with a star. Hidden when the worker
            is solo on the job. */}
        {lead.coAssignedWorkers && lead.coAssignedWorkers.length > 0 && (
          <section
            className="bg-card border border-border/50 rounded-2xl p-4 shadow-sm space-y-2"
            data-testid="card-co-assigned-crew"
          >
            <h2 className="text-sm font-semibold text-foreground">
              {t("lead.crew")}
            </h2>
            <ul className="flex flex-wrap gap-1.5">
              {lead.coAssignedWorkers.map((c) => (
                <li key={c.workerId}>
                  <Badge
                    variant="outline"
                    className={`text-[11px] ${
                      c.isPrimary
                        ? "border-blue-300 text-blue-700 dark:text-blue-300"
                        : "text-muted-foreground"
                    }`}
                    data-testid={`badge-co-assigned-${c.workerId}`}
                  >
                    {c.workerName ?? `#${c.workerId}`}
                    {c.isPrimary && <span className="ml-1">★</span>}
                  </Badge>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Payout card — only the lead's primary sees pricing.
            Co-assigned crew see the same job card but no deal value.
            Role doesn't factor in; `isPrimary` is the full gate. */}
        {lead.isPrimary && (
          <section
            className="bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 rounded-2xl p-4 shadow-sm"
            data-testid="card-payout"
          >
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 rounded-full bg-emerald-500/15 flex items-center justify-center shrink-0">
                <DollarSign className="h-5 w-5 text-emerald-700 dark:text-emerald-300" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-xs uppercase tracking-wide text-emerald-700/80 dark:text-emerald-300/80 font-semibold">
                  {t("wld.payoutLabel")}
                </div>
                <div
                  className="text-2xl font-bold text-emerald-800 dark:text-emerald-200 leading-tight"
                  data-testid="text-payout"
                >
                  {formatPayout(lead.payout, t("wld.payoutNotSet"))}
                </div>
              </div>
            </div>
          </section>
        )}

        {/* Scope of work */}
        <section
          className="bg-card border border-border/50 rounded-2xl p-4 shadow-sm"
          data-testid="card-scope-of-work"
        >
          <h2 className="text-sm font-semibold text-foreground flex items-center gap-2 mb-2">
            <ClipboardList className="h-4 w-4 text-primary" /> {t("wld.scopeOfWork")}
          </h2>
          {lead.notes ? (
            <p className="text-sm text-foreground/90 whitespace-pre-wrap break-words">
              {lead.notes}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground italic">
              {t("wld.noScope")}
            </p>
          )}
        </section>

        {/* Mark Complete — sends the job back to the office for invoicing.
            We open a small confirm dialog first so a thumb-tap doesn't
            accidentally close the job out, since this is a one-way action
            from the worker's perspective (only an admin can re-open it). */}
        <section
          className="bg-card border border-border/50 rounded-2xl p-4 shadow-sm space-y-3"
          data-testid="card-mark-complete"
        >
          <div>
            <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" /> {t("wld.finishedTitle")}
            </h2>
            <p className="text-xs text-muted-foreground mt-1">
              {t("wld.finishedSub")}
            </p>
          </div>
          <Button
            className="w-full rounded-xl h-11 bg-emerald-600 hover:bg-emerald-600/90 text-white"
            onClick={() => setConfirmCompleteOpen(true)}
            disabled={completeMutation.isPending}
            data-testid="button-mark-complete"
          >
            {completeMutation.isPending ? (
              <><Loader2 className="h-4 w-4 mr-2 animate-spin" /> {t("common.sending")}</>
            ) : (
              <><CheckCircle2 className="h-4 w-4 mr-2" /> {t("wld.markComplete")}</>
            )}
          </Button>
        </section>
      </div>

      {/* Confirm-complete modal */}
      <Dialog
        open={confirmCompleteOpen}
        onOpenChange={(open) => {
          if (!completeMutation.isPending) setConfirmCompleteOpen(open);
        }}
      >
        <DialogContent className="sm:max-w-sm rounded-2xl p-0 overflow-hidden border-border/50 shadow-2xl flex flex-col max-h-[90vh]">
          <div className="bg-secondary/50 p-5 border-b border-border/50 shrink-0">
            <DialogTitle className="text-lg font-display flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" /> {t("wld.confirmTitle")}
            </DialogTitle>
          </div>
          <div className="p-5 space-y-3 overflow-y-auto min-h-0 flex-1">
            <p className="text-sm text-foreground">
              {t("wld.confirmBody")}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("wld.confirmFooter")}
            </p>
          </div>
          <DialogFooter className="p-5 border-t border-border/50 bg-background gap-2 shrink-0">
            <Button
              variant="outline"
              className="rounded-xl"
              disabled={completeMutation.isPending}
              onClick={() => setConfirmCompleteOpen(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              className="rounded-xl bg-emerald-600 hover:bg-emerald-600/90 text-white"
              disabled={completeMutation.isPending}
              onClick={() => completeMutation.mutate()}
              data-testid="button-confirm-mark-complete"
            >
              {completeMutation.isPending ? (
                <><Loader2 className="h-4 w-4 mr-2 animate-spin" /> {t("common.sending")}</>
              ) : (
                t("wld.confirmYes")
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
