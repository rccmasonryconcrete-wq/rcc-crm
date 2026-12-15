import { useQuery } from "@tanstack/react-query";
import { Mail, ShieldCheck } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { PMPageShell, pmFetch } from "./worker-pm-shared";
import { useT } from "@/lib/i18n";

interface PMWorker {
  id: number;
  name: string;
  email: string;
  role: "member" | "foreman" | "project_manager";
  status: string;
  createdAt: string;
}

// Read-only roster of every worker on the company. Token, pin hash and
// other auth fields are never returned to the PM endpoint, so this page
// is safe to view in public spaces.
// Role labels live in the i18n dictionary so they translate alongside
// the rest of the page.
const ROLE_KEY: Record<PMWorker["role"], string> = {
  member: "common.role.member",
  foreman: "common.role.foreman",
  project_manager: "common.role.project_manager",
};

const ROLE_TONE: Record<PMWorker["role"], string> = {
  member: "bg-slate-200 text-slate-700",
  foreman: "bg-orange-200 text-orange-800",
  project_manager: "bg-purple-200 text-purple-800",
};

export default function WorkerPMWorkers() {
  const t = useT();
  const { data, isLoading } = useQuery<PMWorker[]>({
    queryKey: ["pm-workers"],
    queryFn: () => pmFetch<PMWorker[]>("/worker-portal/pm/workers"),
  });

  const active = (data ?? []).filter(w => w.status === "active");
  const inactive = (data ?? []).filter(w => w.status !== "active");

  return (
    <PMPageShell title={`${t("pmWorkers.title")}${data ? ` (${active.length})` : ""}`}>
      {isLoading ? (
        <div className="space-y-2">
          {[0,1,2,3].map(i => <Skeleton key={i} className="h-16 rounded-2xl" />)}
        </div>
      ) : (
        <div className="space-y-4">
          <Section title={t("pmWorkers.active")} workers={active} />
          {inactive.length > 0 && <Section title={t("pmWorkers.inactive")} workers={inactive} muted />}
        </div>
      )}
    </PMPageShell>
  );
}

function Section({ title, workers, muted }: { title: string; workers: PMWorker[]; muted?: boolean }) {
  const t = useT();
  return (
    <div className="space-y-2">
      <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
        {title}
      </div>
      {workers.length === 0 ? (
        <p className="text-sm text-muted-foreground italic">{t("pmWorkers.empty")}</p>
      ) : (
        <ul className="space-y-2">
          {workers.map(w => (
            <li
              key={w.id}
              data-testid={`pm-worker-${w.id}`}
              className={[
                "bg-card border border-border/50 rounded-2xl p-3 shadow-sm space-y-1",
                muted ? "opacity-70" : "",
              ].filter(Boolean).join(" ")}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-semibold text-foreground truncate">{w.name}</div>
                  <a
                    href={`mailto:${w.email}`}
                    className="text-xs text-muted-foreground inline-flex items-center gap-1 hover:text-foreground"
                  >
                    <Mail className="h-3 w-3" /> {w.email}
                  </a>
                </div>
                <Badge className={`${ROLE_TONE[w.role]} hover:${ROLE_TONE[w.role]} text-[10px] uppercase shrink-0 inline-flex items-center gap-1`}>
                  <ShieldCheck className="h-3 w-3" /> {t(ROLE_KEY[w.role])}
                </Badge>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
