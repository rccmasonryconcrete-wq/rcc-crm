import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Phone, Mail, MapPin, User, DollarSign, Calendar } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { PMPageShell, pmFetch } from "./worker-pm-shared";
import { useT, useLocaleFormatters } from "@/lib/i18n";

interface PMOpsLead {
  id: number;
  firstName: string;
  lastName: string;
  rccNumber: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  projectType: string | null;
  stage: string;
  estimatedValue: string | null;
  projectedStartDate: string | null;
  assignedWorkerId: number | null;
  assignedWorkerName: string | null;
  updatedAt: string;
}

// PMs see the full lead pipeline grouped by stage. Read-only view —
// for now editing/reassigning a lead still has to happen through the
// admin portal, which keeps the security surface tight.
// Stage labels are looked up via t() at render time so the tabs
// translate live when the language toggle flips.
const STAGES: { value: string; labelKey: string; tone: string }[] = [
  { value: "new",        labelKey: "pmOps.stage.new",       tone: "bg-blue-500" },
  { value: "scheduled",  labelKey: "pmOps.stage.scheduled", tone: "bg-yellow-500" },
  { value: "completed",  labelKey: "pmOps.stage.completed", tone: "bg-green-600" },
];

export default function WorkerPMOperations() {
  const t = useT();
  const { data, isLoading } = useQuery<PMOpsLead[]>({
    queryKey: ["pm-operations"],
    queryFn: () => pmFetch<PMOpsLead[]>("/worker-portal/pm/operations"),
  });

  const [activeStage, setActiveStage] = useState("new");

  const byStage = useMemo(() => {
    const map: Record<string, PMOpsLead[]> = { new: [], scheduled: [], completed: [] };
    for (const lead of data ?? []) {
      if (map[lead.stage]) map[lead.stage].push(lead);
    }
    return map;
  }, [data]);

  return (
    <PMPageShell title={t("pmOps.title")}>
      <Tabs value={activeStage} onValueChange={setActiveStage} className="space-y-3">
        <TabsList className="grid grid-cols-3 w-full bg-muted/40 rounded-xl p-1 h-auto">
          {STAGES.map(s => (
            <TabsTrigger
              key={s.value}
              value={s.value}
              className="rounded-lg text-xs data-[state=active]:bg-card"
              data-testid={`tab-pm-ops-${s.value}`}
            >
              {t(s.labelKey)}
              <span className="ml-1 inline-flex items-center justify-center min-w-[20px] h-[18px] px-1 rounded-full bg-foreground/10 text-[10px] font-semibold">
                {byStage[s.value]?.length ?? 0}
              </span>
            </TabsTrigger>
          ))}
        </TabsList>

        {STAGES.map(s => (
          <TabsContent key={s.value} value={s.value} className="space-y-2 mt-0">
            {isLoading ? (
              <div className="space-y-2">
                {[0,1,2].map(i => <Skeleton key={i} className="h-24 rounded-2xl" />)}
              </div>
            ) : byStage[s.value].length === 0 ? (
              <div className="text-center text-sm text-muted-foreground py-12 italic">
                {t("pmOps.empty", { stage: t(s.labelKey).toLowerCase() })}
              </div>
            ) : (
              byStage[s.value].map(lead => <OpsLeadCard key={lead.id} lead={lead} stageTone={s.tone} />)
            )}
          </TabsContent>
        ))}
      </Tabs>
    </PMPageShell>
  );
}

function OpsLeadCard({ lead, stageTone }: { lead: PMOpsLead; stageTone: string }) {
  const { t, formatDate, formatNumber } = useLocaleFormatters();
  const fullName = `${lead.firstName} ${lead.lastName}`.trim() || t("common.noName");
  const stageLabel =
    STAGES.find((s) => s.value === lead.stage)?.labelKey;
  const startDateLabel = lead.projectedStartDate
    ? formatDate(lead.projectedStartDate + "T00:00:00", {
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : null;
  const value = lead.estimatedValue?.replace(/[^0-9.]/g, "") || "";
  const valueNum = value ? parseFloat(value) : null;
  return (
    <div
      data-testid={`pm-ops-lead-${lead.id}`}
      className="bg-card border border-border/50 rounded-2xl p-3 shadow-sm space-y-2"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {lead.rccNumber && <div className="text-[10px] font-mono text-muted-foreground">{lead.rccNumber}</div>}
          <div className="font-semibold text-foreground truncate">{fullName}</div>
        </div>
        <Badge className={`${stageTone} hover:${stageTone} text-white text-[10px] uppercase shrink-0`}>
          {stageLabel ? t(stageLabel) : lead.stage}
        </Badge>
      </div>

      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {lead.phone && (
          <a href={`tel:${lead.phone}`} className="inline-flex items-center gap-1 hover:text-foreground">
            <Phone className="h-3 w-3" /> {lead.phone}
          </a>
        )}
        {lead.email && (
          <a href={`mailto:${lead.email}`} className="inline-flex items-center gap-1 hover:text-foreground truncate">
            <Mail className="h-3 w-3" /> {lead.email}
          </a>
        )}
      </div>

      {lead.address && (
        <div className="text-xs text-muted-foreground flex items-center gap-1">
          <MapPin className="h-3 w-3 shrink-0" /> {lead.address}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {lead.projectType && (
          <Badge variant="outline" className="text-[10px] px-1.5 py-0">{lead.projectType}</Badge>
        )}
        {startDateLabel && (
          <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
            <Calendar className="h-3 w-3" /> {startDateLabel}
          </span>
        )}
        {valueNum !== null && (
          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-foreground">
            <DollarSign className="h-3 w-3" /> {formatNumber(valueNum, { maximumFractionDigits: 0 })}
          </span>
        )}
        <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
          <User className="h-3 w-3" />
          {lead.assignedWorkerName ?? <span className="italic">{t("common.unassigned")}</span>}
        </span>
      </div>
    </div>
  );
}
