import { useEffect } from "react";
import { Link, useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { CalendarDays, ChevronRight, MapPin } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useLocaleFormatters } from "@/lib/i18n";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type AssignedJob = {
  id: number;
  firstName: string;
  lastName: string;
  address: string | null;
  projectType: string | null;
  projectedStartDate: string | null;
};

// The whole crew portal: the jobs this person is assigned to, soonest first.
export default function WorkerJobBoard() {
  const { t, formatDate } = useLocaleFormatters();
  const [, navigate] = useLocation();
  const token = localStorage.getItem("workerToken");
  useEffect(() => {
    if (!token) navigate("/worker-portal");
  }, [token, navigate]);

  const { data: jobs, error } = useQuery<AssignedJob[]>({
    queryKey: ["worker-assigned-leads"],
    enabled: !!token,
    refetchOnWindowFocus: true,
    staleTime: 30_000,
    queryFn: async () => {
      const res = await fetch(`${BASE}/api/worker-portal/leads`, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(t("wjb.loadFailed"));
      return res.json() as Promise<AssignedJob[]>;
    },
  });
  // Jobs with no date yet go last.
  const sorted = [...(jobs ?? [])].sort((a, b) => (a.projectedStartDate ?? "9999").localeCompare(b.projectedStartDate ?? "9999"));

  return (
    <div className="mx-auto max-w-2xl">
      <h1 className="mb-6 font-display text-2xl font-bold sm:text-4xl">{t("wd.assignedTitle")}</h1>
      {error ? (
        <p role="alert" className="text-destructive">{(error as Error).message}</p>
      ) : !jobs ? (
        <div className="space-y-3"><Skeleton className="h-28" /><Skeleton className="h-28" /></div>
      ) : sorted.length === 0 ? (
        <p className="text-muted-foreground" data-testid="text-no-assigned-jobs">{t("wd.noAssigned")}</p>
      ) : (
        <ul className="space-y-3">
          {sorted.map((job) => (
            <li key={job.id}>
              <Link href={`/worker-portal/leads/${job.id}`} className="flex items-center gap-3 rounded-lg border bg-card p-4 hover:bg-muted/50" data-testid={`assigned-job-${job.id}`}>
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-lg font-semibold">{`${job.firstName} ${job.lastName}`.trim() || t("common.noName")}</p>
                  {job.projectType && <p>{job.projectType}</p>}
                  {job.address && <p className="flex items-start gap-2 text-muted-foreground"><MapPin className="mt-1 h-4 w-4 shrink-0" aria-hidden />{job.address}</p>}
                  <p className="flex items-center gap-2 text-muted-foreground">
                    <CalendarDays className="h-4 w-4 shrink-0" aria-hidden />
                    {job.projectedStartDate
                      ? formatDate(`${job.projectedStartDate.slice(0, 10)}T12:00:00`, { weekday: "long", month: "long", day: "numeric" })
                      : t("common.noDateSet")}
                  </p>
                </div>
                <ChevronRight className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
