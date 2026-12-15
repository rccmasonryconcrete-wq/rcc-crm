import { useEffect } from "react";
import { useLocation, Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Briefcase,
  MapPin,
  CalendarDays,
  ChevronRight,
  ClipboardList
} from "lucide-react";
import { useT, getCurrentLocale } from "@/lib/i18n";
import { useListWorkerOpenJobs, useListWorkerJobRequests } from "@workspace/api-client-react";

function authHeaders(): HeadersInit {
  const token = localStorage.getItem("workerToken") ?? "";
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

function formatDate(value: string | null | undefined, locale: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" });
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case "accepted":
      return "bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-800";
    case "denied":
      return "bg-destructive/10 text-destructive border-transparent dark:bg-destructive/20 dark:text-destructive-foreground";
    case "pending":
      return "bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-900/40 dark:text-amber-300 dark:border-amber-800";
    default:
      return "bg-muted text-muted-foreground border-transparent";
  }
}

export default function WorkerOpenJobs() {
  const [, navigate] = useLocation();
  const t = useT();
  const locale = getCurrentLocale();
  
  useEffect(() => {
    if (!localStorage.getItem("workerToken")) navigate("/worker-portal");
  }, [navigate]);

  const { data: openJobs, isLoading: loadingJobs, error: jobsError } = useListWorkerOpenJobs({
    request: { headers: authHeaders() }
  });
  
  const { data: requests, isLoading: loadingRequests, error: requestsError } = useListWorkerJobRequests({
    request: { headers: authHeaders() }
  });

  const hasJobsError = !loadingJobs && jobsError;
  const hasRequestsError = !loadingRequests && requestsError;

  return (
    <div className="space-y-4 max-w-2xl mx-auto" data-testid="page-worker-open-jobs">
      <div>
        <h1 className="text-xl font-bold flex items-center gap-2">
          <Briefcase className="h-5 w-5 text-primary" aria-hidden={true} />
          {t("openJobs.title")}
        </h1>
        <p className="text-sm text-muted-foreground mt-1">{t("openJobs.subtitle")}</p>
      </div>

      <Tabs defaultValue="available" className="w-full mt-6">
        <TabsList className="grid w-full grid-cols-2">
          <TabsTrigger value="available" data-testid="tab-available">
            {t("openJobs.available")}
          </TabsTrigger>
          <TabsTrigger value="requests" data-testid="tab-requests">
            {t("openJobs.myRequests")}
          </TabsTrigger>
        </TabsList>
        
        <TabsContent value="available" className="mt-4 space-y-3">
          {loadingJobs && (
            <div className="space-y-3">
              <Skeleton className="h-32 rounded-2xl" />
              <Skeleton className="h-32 rounded-2xl" />
            </div>
          )}
          
          {hasJobsError && (
            <div className="rounded-2xl border bg-card p-6 text-center text-sm text-destructive" data-testid="text-openjobs-error">
              {jobsError instanceof Error ? jobsError.message : t("openJobs.loadFailed")}
            </div>
          )}
          
          {!loadingJobs && !hasJobsError && (openJobs?.length ?? 0) === 0 && (
            <div className="rounded-2xl border bg-card p-8 text-center" data-testid="empty-openjobs">
              <Briefcase className="h-10 w-10 mx-auto text-muted-foreground/40" aria-hidden={true} />
              <p className="mt-3 font-medium">{t("openJobs.empty.title")}</p>
              <p className="mt-1 text-sm text-muted-foreground">{t("openJobs.empty.body")}</p>
            </div>
          )}
          
          {!loadingJobs && !hasJobsError && (openJobs?.length ?? 0) > 0 && (
            <div className="space-y-3">
              {openJobs!.map(job => {
                const typeLabel = (job.jobType || "").replace(/-/g, " ");
                const location = [job.city, job.state].filter(Boolean).join(", ") || t("openJobs.locationNotSet");
                const when = formatDate(job.startDate, locale);
                const hasPendingOrDecided = job.latestRequestStatus != null;
                
                return (
                  <Link href={`/worker-portal/open-jobs/${job.id}`} key={job.id} className="block">
                    <div className="rounded-2xl border bg-card p-4 shadow-sm active:bg-accent/50 hover:border-primary/40 transition-colors cursor-pointer" data-testid={`card-openjob-${job.id}`}>
                      <div className="flex items-start justify-between gap-2">
                        <p className="font-semibold leading-tight capitalize min-w-0 truncate">
                          {t("openJobs.jobLabel", { type: typeLabel, id: job.id })}
                        </p>
                        {hasPendingOrDecided && job.latestRequestStatus && (
                          <Badge variant="outline" className={statusBadgeClass(job.latestRequestStatus)} data-testid={`badge-status-${job.id}`}>
                            {t(`openJobs.status.${job.latestRequestStatus}`)}
                          </Badge>
                        )}
                      </div>
                      
                      <div className="mt-3 space-y-1.5 text-sm text-muted-foreground">
                        <p className="flex items-center gap-2 min-w-0">
                          <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden={true} />
                          <span className="truncate">{location}</span>
                        </p>
                        {when && (
                          <p className="flex items-center gap-2">
                            <CalendarDays className="h-3.5 w-3.5 shrink-0" aria-hidden={true} />
                            <span>{when}</span>
                          </p>
                        )}
                      </div>
                      
                      <div className="mt-3 flex items-center justify-end gap-1 text-sm">
                        <span className="flex items-center gap-1 font-medium text-primary">
                          {t("openJobs.openDetails")}
                          <ChevronRight className="h-4 w-4" aria-hidden={true} />
                        </span>
                      </div>
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
        </TabsContent>
        
        <TabsContent value="requests" className="mt-4 space-y-3">
          <div className="mb-4">
            <p className="text-sm text-muted-foreground">{t("openJobs.myRequests.subtitle")}</p>
          </div>

          {loadingRequests && (
            <div className="space-y-3">
              <Skeleton className="h-32 rounded-2xl" />
              <Skeleton className="h-32 rounded-2xl" />
            </div>
          )}
          
          {hasRequestsError && (
            <div className="rounded-2xl border bg-card p-6 text-center text-sm text-destructive" data-testid="text-requests-error">
              {requestsError instanceof Error ? requestsError.message : t("openJobs.loadFailed")}
            </div>
          )}
          
          {!loadingRequests && !hasRequestsError && (requests?.length ?? 0) === 0 && (
            <div className="rounded-2xl border bg-card p-8 text-center" data-testid="empty-requests">
              <ClipboardList className="h-10 w-10 mx-auto text-muted-foreground/40" aria-hidden={true} />
              <p className="mt-3 text-sm text-muted-foreground">{t("openJobs.noRequests")}</p>
            </div>
          )}
          
          {!loadingRequests && !hasRequestsError && (requests?.length ?? 0) > 0 && (
            <div className="space-y-3">
              {requests!.map(req => {
                const typeLabel = (req.jobType || "").replace(/-/g, " ");
                const location = [req.city, req.state].filter(Boolean).join(", ") || t("openJobs.locationNotSet");
                const when = formatDate(req.startDate, locale);
                
                return (
                  <Link
                    href={req.status === "accepted"
                      ? `/worker-portal/my-jobs/${req.jobId}`
                      : `/worker-portal/open-jobs/${req.jobId}`}
                    key={req.id}
                    className="block"
                  >
                    <div className="rounded-2xl border bg-card p-4 shadow-sm active:bg-accent/50 hover:border-primary/40 transition-colors cursor-pointer" data-testid={`card-request-${req.id}`}>
                      <div className="flex items-start justify-between gap-2">
                        <p className="font-semibold leading-tight capitalize min-w-0 truncate">
                          {t("openJobs.jobLabel", { type: typeLabel, id: req.jobId })}
                        </p>
                        <Badge variant="outline" className={statusBadgeClass(req.status)} data-testid={`badge-req-status-${req.id}`}>
                          {t(`openJobs.status.${req.status}`)}
                        </Badge>
                      </div>
                      
                      <div className="mt-3 space-y-1.5 text-sm text-muted-foreground">
                        <p className="flex items-center gap-2 min-w-0">
                          <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden={true} />
                          <span className="truncate">{location}</span>
                        </p>
                        {when && (
                          <p className="flex items-center gap-2">
                            <CalendarDays className="h-3.5 w-3.5 shrink-0" aria-hidden={true} />
                            <span>{when}</span>
                          </p>
                        )}
                        {req.pricingChoice === "own_bid" && req.ownBidAmount != null && (
                          <p className="flex items-center gap-2 mt-2 font-medium text-foreground">
                            {t("openJobs.request.amount", { amount: req.ownBidAmount.toLocaleString(locale, { minimumFractionDigits: 2 }) })}
                          </p>
                        )}
                      </div>
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
