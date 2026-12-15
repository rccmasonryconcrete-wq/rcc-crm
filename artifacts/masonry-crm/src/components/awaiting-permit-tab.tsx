import { useRef, useState, useMemo } from "react";
import { useLocation } from "wouter";
import { openServerDoc } from "@/lib/open-server-doc";
import { useT } from "@/lib/i18n";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient } from "@tanstack/react-query";
import {
  useListAwaitingPermitLeads,
  useUpdateRtpChecklist,
  useCompleteJobPermit,
  getListAwaitingPermitLeadsQueryKey,
  getListRtpLeadsQueryKey,
  getListJobsQueryKey,
  getListPendingPermitsQueryKey,
  type RtpLead,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Building2,
  MapPin,
  FileText,
  Loader2,
  Upload,
  CheckCircle2,
  Circle,
  FolderOpen,
  Hourglass,
} from "lucide-react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

// One card per job (a customer with several quotes/leads shares one job and
// one permit), mirroring the RTP page's grouping.
type GroupedAwaitingRow = RtpLead & { leadIds: number[]; rccNumbers: string[] };

// The "Awaiting Permit" tab on the Scheduled Leads page: jobs whose permit
// application has been submitted but not yet approved. They're out of the
// office's hands (waiting on the city), so they leave the RTP list and sit
// here until the permit is approved — upload the permit doc / mark approved
// and the job flows back into the normal scheduling views.
export default function AwaitingPermitTab() {
  const t = useT();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, setLocation] = useLocation();

  const { data: rawRows = [], isLoading } = useListAwaitingPermitLeads();
  const rows = useMemo<GroupedAwaitingRow[]>(() => {
    const byJob = new Map<number, GroupedAwaitingRow>();
    for (const r of rawRows) {
      const existing = byJob.get(r.jobId);
      if (!existing) {
        byJob.set(r.jobId, {
          ...r,
          leadIds: [r.leadId],
          rccNumbers: r.rccNumber ? [r.rccNumber] : [],
        });
      } else {
        existing.leadIds.push(r.leadId);
        if (r.rccNumber && !existing.rccNumbers.includes(r.rccNumber)) {
          existing.rccNumbers.push(r.rccNumber);
        }
      }
    }
    return Array.from(byJob.values());
  }, [rawRows]);

  const updateChecklist = useUpdateRtpChecklist();
  const completePermit = useCompleteJobPermit();

  const [busyJobId, setBusyJobId] = useState<number | null>(null);
  const [uploadingJobId, setUploadingJobId] = useState<number | null>(null);
  const [viewingJobId, setViewingJobId] = useState<number | null>(null);

  // Permit-doc upload plumbing — same hidden-file-input pattern as the RTP
  // page: target job + concurrency token stashed while the picker is open.
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadJobIdRef = useRef<number | null>(null);
  const uploadUpdatedAtRef = useRef<string | null>(null);

  function refresh() {
    queryClient.invalidateQueries({ queryKey: getListAwaitingPermitLeadsQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListRtpLeadsQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListPendingPermitsQueryKey() });
  }

  function handleStale() {
    toast({
      title: t("rtp.outOfDate"),
      description: t("rtp.rowChangedRefresh"),
      variant: "destructive",
    });
    refresh();
  }

  // Pull the latest row after a write changed its token so a chained second
  // write uses the fresh updatedAt.
  async function refetchRow(jobId: number): Promise<RtpLead | undefined> {
    const fresh = await queryClient.fetchQuery({
      queryKey: getListAwaitingPermitLeadsQueryKey(),
      queryFn: async () => {
        const res = await fetch(`${BASE}/api/awaiting-permit-leads`, { credentials: "include" });
        return (await res.json()) as RtpLead[];
      },
    });
    return fresh.find((r) => r.jobId === jobId);
  }

  // "Mark permit approved" — mirrors the RTP page's approve flow: with a
  // permit doc on file, route through the shared permit-complete endpoint so
  // the dashboard's Permits card clears too; a lingering false override is
  // then cleared so the auto-approved value shows through. With no doc yet,
  // fall back to a manual override (with the upload hint).
  async function markApproved(row: RtpLead) {
    setBusyJobId(row.jobId);
    try {
      if (row.hasPermitDoc && !row.permitAutoApproved) {
        await completePermit.mutateAsync({
          jobId: row.jobId,
          data: { expectedUpdatedAt: row.updatedAt },
        });
        if (row.permitApprovedOverride === false) {
          const fresh = await refetchRow(row.jobId);
          if (fresh) {
            await updateChecklist.mutateAsync({
              jobId: row.jobId,
              data: { permitApprovedOverride: null, expectedUpdatedAt: fresh.updatedAt },
            });
          }
        }
      } else {
        if (!row.hasPermitDoc) {
          toast({
            title: t("rtp.uploadPermitHint"),
            description: t("rtp.uploadPermitHintDesc"),
          });
        }
        await updateChecklist.mutateAsync({
          jobId: row.jobId,
          data: { permitApprovedOverride: true, expectedUpdatedAt: row.updatedAt },
        });
      }
      toast({
        title: t("awaitPermit.approvedToast"),
        description: t("awaitPermit.approvedToastDesc"),
      });
      refresh();
    } catch (err: any) {
      if (err?.status === 409) {
        handleStale();
      } else {
        toast({
          title: t("rtp.saveFailed"),
          description: err?.message || t("status.unknownError"),
          variant: "destructive",
        });
      }
    } finally {
      setBusyJobId(null);
    }
  }

  async function viewPermit(row: RtpLead) {
    if (!row.permitDocDriveFileId) return;
    setViewingJobId(row.jobId);
    try {
      const result = await openServerDoc({
        url: `${BASE}/api/drive/files/${row.permitDocDriveFileId}`,
        fetchInit: { credentials: "include" },
      });
      if (!result.ok) {
        toast({
          title: t("rtp.permitUnavailable"),
          description: result.message,
          variant: "destructive",
        });
      }
    } finally {
      setViewingJobId(null);
    }
  }

  function startPermitUpload(row: RtpLead) {
    uploadJobIdRef.current = row.jobId;
    uploadUpdatedAtRef.current = row.updatedAt;
    if (fileInputRef.current) fileInputRef.current.value = "";
    fileInputRef.current?.click();
  }

  async function handlePermitFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    const jobId = uploadJobIdRef.current;
    const expectedUpdatedAt = uploadUpdatedAtRef.current;
    if (!file || !jobId || !expectedUpdatedAt) return;
    setUploadingJobId(jobId);
    try {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("fileName", file.name);
      formData.append("category", "permit");
      formData.append("expectedUpdatedAt", expectedUpdatedAt);
      const res = await fetch(`${BASE}/api/jobs/${jobId}/documents/upload`, {
        method: "POST",
        body: formData,
        credentials: "include",
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.status === 409 && body?.code === "stale_write") {
        handleStale();
      } else if (!res.ok) {
        throw new Error(typeof body.error === "string" ? body.error : t("status.uploadFailed"));
      } else {
        toast({ title: t("rtp.permitUploaded"), description: file.name });
      }
    } catch (err: any) {
      toast({
        title: t("status.uploadFailed"),
        description: err?.message || t("status.unknownError"),
        variant: "destructive",
      });
    } finally {
      setUploadingJobId(null);
      uploadJobIdRef.current = null;
      uploadUpdatedAtRef.current = null;
      if (fileInputRef.current) fileInputRef.current.value = "";
      refresh();
    }
  }

  if (isLoading) {
    return (
      <div className="space-y-3">
        {Array(3).fill(0).map((_, i) => (
          <Skeleton key={i} className="h-20 rounded-2xl" />
        ))}
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className="text-center py-16 text-muted-foreground" data-testid="text-awaiting-permit-empty">
        <Hourglass className="h-10 w-10 mx-auto mb-3 text-muted-foreground/40" />
        {t("awaitPermit.empty")}
      </div>
    );
  }

  return (
    <div>
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        accept=".pdf,.png,.jpg,.jpeg,.webp"
        onChange={handlePermitFileSelected}
      />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {rows.map((row) => {
          const busy = busyJobId === row.jobId;
          const uploading = uploadingJobId === row.jobId;
          return (
            <Card
              key={row.jobId}
              className="rounded-2xl overflow-hidden border-2 border-sky-200 bg-sky-50/40 transition-shadow hover:shadow-lg"
              data-testid={`card-awaiting-permit-${row.jobId}`}
            >
              <div className="px-4 py-3 flex items-center justify-between border-b bg-sky-100/60 border-sky-200/60">
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    onClick={() => setLocation(`/jobs/${row.jobId}/folder`)}
                    title={t("rtp.openJobFolder")}
                    aria-label={t("rtp.openJobFolder")}
                    className="shrink-0 text-sky-700 hover:text-sky-800"
                    data-testid={`button-awaiting-open-folder-${row.jobId}`}
                  >
                    <FolderOpen className="h-5 w-5" />
                  </button>
                  <div className="min-w-0">
                    <div className="font-semibold text-sm truncate">
                      {row.rccNumbers.length > 0
                        ? `RCC# ${row.rccNumbers.join(", ")}`
                        : row.clientName}
                    </div>
                    {row.rccNumbers.length > 0 && (
                      <div className="text-xs text-muted-foreground truncate flex items-center gap-1">
                        <Building2 className="h-3 w-3 shrink-0" /> {row.clientName}
                      </div>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
                  <Badge
                    variant="outline"
                    className="text-[10px] bg-white/70 text-sky-700 border-sky-300"
                    data-testid={`badge-awaiting-stage-${row.jobId}`}
                  >
                    {row.stage === "scheduled"
                      ? t("awaitPermit.stageScheduled")
                      : t("awaitPermit.stageRtp")}
                  </Badge>
                </div>
              </div>

              <CardContent className="p-4 space-y-3">
                {row.jobTitle && (
                  <div className="text-sm font-medium truncate">{row.jobTitle}</div>
                )}
                {row.address && (
                  <div className="text-xs text-muted-foreground flex items-center gap-1">
                    <MapPin className="h-3 w-3 shrink-0" /> {row.address}
                  </div>
                )}

                {/* Permit status */}
                <div
                  className="flex items-center gap-2 text-xs text-sky-800 bg-sky-100/60 rounded-lg px-2.5 py-2"
                  data-testid={`text-awaiting-status-${row.jobId}`}
                >
                  <Hourglass className="h-3.5 w-3.5 shrink-0" />
                  {t("awaitPermit.waitingOnCity")}
                </div>

                {/* Deposit status (read-only glance) */}
                <div className="flex items-center gap-2 text-sm">
                  {row.depositPaid ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" />
                  ) : (
                    <Circle className="h-4 w-4 shrink-0 text-muted-foreground/40" />
                  )}
                  <span className="font-medium truncate">{t("rtp.col.depositPaid")}</span>
                  {(row.depositsTotal > 0 || row.depositThreshold != null) && (
                    <span className="text-[10px] text-muted-foreground shrink-0">
                      ${row.depositsTotal.toLocaleString()}
                      {row.depositThreshold != null
                        ? ` / $${row.depositThreshold.toLocaleString()}`
                        : ""}
                    </span>
                  )}
                </div>

                {/* Permit doc: view or upload */}
                <div>
                  {row.hasPermitDoc && row.permitDocDriveFileId ? (
                    <button
                      onClick={() => viewPermit(row)}
                      disabled={viewingJobId === row.jobId}
                      className="text-[11px] text-primary hover:underline inline-flex items-center gap-1"
                      data-testid={`button-awaiting-view-permit-${row.jobId}`}
                    >
                      {viewingJobId === row.jobId ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <FileText className="h-3 w-3" />
                      )}
                      {t("rtp.viewPermit")}
                    </button>
                  ) : (
                    <button
                      onClick={() => startPermitUpload(row)}
                      disabled={uploading}
                      className="text-[11px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1"
                      data-testid={`button-awaiting-upload-permit-${row.jobId}`}
                    >
                      {uploading ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Upload className="h-3 w-3" />
                      )}
                      {t("rtp.uploadPermit")}
                    </button>
                  )}
                </div>

                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => markApproved(row)}
                  className="w-full mt-1 rounded-xl bg-sky-600 hover:bg-sky-700 text-white"
                  data-testid={`button-awaiting-mark-approved-${row.jobId}`}
                >
                  <CheckCircle2 className="h-4 w-4 mr-1" /> {t("awaitPermit.markApproved")}
                </Button>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
