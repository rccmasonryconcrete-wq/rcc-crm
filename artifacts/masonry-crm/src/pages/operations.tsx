import { Link } from "wouter";
import { PageHeader } from "@/components/layout";
import { useT } from "@/lib/i18n";
import { Users, Receipt, FileText, HardHat, Hammer, ClipboardCheck, ChevronRight, FileClock } from "lucide-react";
import {
  useListClients,
  useListEstimates,
  useListInvoices,
  useListJobs,
  useListRtpLeads,
  useListAwaitingPermitLeads,
} from "@workspace/api-client-react";
import { isJobInProgress } from "@/lib/jobStatus";

const categories = [
  {
    nameKey: "ops.cat.customers.name",
    href: "/clients",
    icon: Users,
    color: "bg-violet-500",
    lightBg: "bg-violet-50 dark:bg-violet-950/30",
    descKey: "ops.cat.customers.desc",
    countKey: "ops.cat.customers.count",
  },
  {
    nameKey: "ops.cat.estimates.name",
    href: "/estimates",
    icon: FileText,
    color: "bg-[#7B1F1F]",
    lightBg: "bg-red-50 dark:bg-red-950/30",
    descKey: "ops.cat.estimates.desc",
    countKey: "ops.cat.estimates.count",
  },
  {
    nameKey: "ops.cat.invoices.name",
    href: "/invoices",
    icon: Receipt,
    color: "bg-green-500",
    lightBg: "bg-green-50 dark:bg-green-950/30",
    descKey: "ops.cat.invoices.desc",
    countKey: "ops.cat.invoices.count",
  },
  {
    nameKey: "ops.cat.rtp.name",
    href: "/rtp-leads",
    icon: ClipboardCheck,
    color: "bg-amber-500",
    lightBg: "bg-amber-50 dark:bg-amber-950/30",
    descKey: "ops.cat.rtp.desc",
    countKey: "ops.cat.rtp.count",
  },
  {
    nameKey: "ops.cat.jobs.name",
    href: "/jobs",
    icon: HardHat,
    color: "bg-[#7B1F1F]",
    lightBg: "bg-red-50 dark:bg-red-950/30",
    descKey: "ops.cat.jobs.desc",
    countKey: "ops.cat.jobs.count",
  },
  {
    nameKey: "ops.cat.awaitingPermit.name",
    href: "/jobs?tab=awaiting-permit",
    icon: FileClock,
    color: "bg-sky-500",
    lightBg: "bg-sky-50 dark:bg-sky-950/30",
    descKey: "ops.cat.awaitingPermit.desc",
    countKey: "ops.cat.awaitingPermit.count",
  },
  {
    nameKey: "ops.cat.inProgress.name",
    href: "/in-progress",
    icon: Hammer,
    color: "bg-amber-600",
    lightBg: "bg-amber-50 dark:bg-amber-950/30",
    descKey: "ops.cat.inProgress.desc",
    countKey: "ops.cat.inProgress.count",
  },
];

export default function Operations() {
  const t = useT();
  const { data: clients } = useListClients();
  const { data: estimates } = useListEstimates();
  const { data: invoices } = useListInvoices();
  const { data: jobs } = useListJobs();
  const { data: rtpLeads } = useListRtpLeads();
  const { data: awaitingPermitLeads } = useListAwaitingPermitLeads();

  // Foremen / project managers don't have access to the Customers page,
  // so hide that tile for them — otherwise it would be a dead link from
  // an explicitly granted page. Detected via the same `workerRole` flag
  // the AuthGate uses to pick the foreman router.
  const isForeman =
    typeof window !== "undefined" &&
    (() => {
      const role = window.localStorage.getItem("workerRole");
      return role === "foreman" || role === "project_manager";
    })();
  const visibleCategories = isForeman
    ? categories.filter((c) => c.href !== "/clients")
    : categories;

  // Jobs split by date the same way the Scheduled Leads / In Progress pages
  // do: a job whose start date has arrived counts as in progress, otherwise
  // it's still a scheduled lead.
  const inProgressCount = (jobs ?? []).filter((j) => isJobInProgress(j)).length;
  const counts: Record<string, number> = {
    "/clients": clients?.length ?? 0,
    "/estimates": estimates?.length ?? 0,
    "/invoices": invoices?.length ?? 0,
    "/jobs": (jobs?.length ?? 0) - inProgressCount,
    "/in-progress": inProgressCount,
    "/rtp-leads": rtpLeads?.length ?? 0,
    // Dedup by jobId — a job can have multiple permit leads, but the tile
    // (like the /jobs tab badge) counts jobs, not leads.
    "/jobs?tab=awaiting-permit": new Set(
      (awaitingPermitLeads ?? []).map((l) => l.jobId),
    ).size,
  };

  return (
    <div>
      <PageHeader title={t("page.operations.title")} description={t("page.operations.desc")} />

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
        {visibleCategories.map((cat) => (
          <Link key={cat.href} href={cat.href} className="block group">
            <div className={`relative overflow-hidden rounded-2xl border border-border/60 ${cat.lightBg} p-6 transition-all duration-200 hover:shadow-lg hover:border-border hover:-translate-y-0.5`}>
              <div className="flex items-start justify-between mb-4">
                <div className={`${cat.color} rounded-xl p-3 text-white shadow-sm`}>
                  <cat.icon className="h-6 w-6" />
                </div>
                <ChevronRight className="h-5 w-5 text-muted-foreground/40 group-hover:text-muted-foreground transition-colors mt-1" />
              </div>
              <h3 className="text-lg font-semibold text-foreground mb-1">{t(cat.nameKey)}</h3>
              <p className="text-sm text-muted-foreground mb-4">{t(cat.descKey)}</p>
              <div className="text-2xl font-bold text-foreground">
                {counts[cat.href]}
                <span className="text-sm font-normal text-muted-foreground ml-1.5">
                  {t(cat.countKey)}
                </span>
              </div>
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}
