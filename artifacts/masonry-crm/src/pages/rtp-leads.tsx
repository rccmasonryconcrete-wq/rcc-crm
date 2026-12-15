import { useState, useRef, useMemo } from "react";
import { useLocation } from "wouter";
import { openServerDoc } from "@/lib/open-server-doc";
import { PageHeader } from "@/components/layout";
import { useT } from "@/lib/i18n";
import { daysSince, urgencyFor, URGENCY_CARD, URGENCY_HEADER, URGENCY_BANNER_CLASS, type Urgency } from "@/lib/urgency";
import { useAuthContext } from "@/components/auth-provider";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient } from "@tanstack/react-query";
import {
  useListRtpLeads,
  useUpdateRtpChecklist,
  useScheduleRtpLead,
  useCompleteJobPermit,
  useResendDepositEmail,
  getListRtpLeadsQueryKey,
  getListJobsQueryKey,
  getListPendingPermitsQueryKey,
  type RtpLead,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Building2,
  MapPin,
  FileText,
  Loader2,
  Upload,
  CalendarDays,
  CheckCircle2,
  CheckCheck,
  Circle,
  ClipboardCheck,
  FolderOpen,
  Mail,
  MailCheck,
} from "lucide-react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

// One checklist row per job. `leadIds` holds every RTP lead linked to the same
// job (a customer can have multiple quotes/leads), and `rccNumbers` the distinct
// RCC numbers of those quotes. `leadId` (inherited from RtpLead) is the primary
// lead used for the schedule action, which advances all sibling leads server-side.
type GroupedRtpRow = RtpLead & {
  leadIds: number[];
  rccNumbers: string[];
};

// Urgency timer: how long a lead has been sitting in RTP without being
// scheduled. Green for the first two days, orange on the third day, red
// (with an URGENT banner) after that. The traffic-light rules and classes
// are shared with the invoices page (src/lib/urgency.ts).

function daysInRtp(rtpEnteredAt: RtpLead["rtpEnteredAt"]): number {
  return daysSince(rtpEnteredAt);
}

// The RTP (Ready To Proceed) pipeline sits between New Leads and Scheduled
// Leads. A signed quote lands here; the office works the checklist (deposit
// link, permit application, permit approval, 25% deposit) and once the
// required boxes are done, schedules the job — which stamps the start date
// and advances the lead to "scheduled".
export default function RtpLeads() {
  const t = useT();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, setLocation] = useLocation();
  // The manual send/re-send deposit-email action is admin-only (the API
  // rejects worker tokens with 403). PM/foreman workers share this page, so
  // mirror the server gate with the same `verifiedPortal === "admin"` signal
  // the rest of the app uses — workers never get this set.
  const { verifiedPortal } = useAuthContext();
  const isAdmin = verifiedPortal === "admin";

  const { data: rawRows = [], isLoading } = useListRtpLeads();
  // The list returns one row per lead, but leads are linked to their job by
  // client — so a customer with more than one quote/lead surfaces the same job
  // (and the same shared checklist) as several rows. Group them by job into one
  // checklist row to avoid the impression of two separate jobs to prep. The
  // checklist fields are identical across a group (they live on the job), so we
  // keep the first lead as the primary and just collect the sibling leadIds and
  // each quote's RCC number.
  const rows = useMemo<GroupedRtpRow[]>(() => {
    const byJob = new Map<number, GroupedRtpRow>();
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
        // The urgency timer for a grouped job runs from the EARLIEST lead
        // entry — the customer has been waiting since the first quote landed.
        if (
          r.rtpEnteredAt &&
          (!existing.rtpEnteredAt || new Date(r.rtpEnteredAt) < new Date(existing.rtpEnteredAt))
        ) {
          existing.rtpEnteredAt = r.rtpEnteredAt;
        }
        // A job is scheduled if ANY of its leads is scheduled, so a mixed group
        // never offers a schedule button for an already-scheduled job.
        if (r.stage === "scheduled") existing.stage = "scheduled";
      }
    }
    return Array.from(byJob.values());
  }, [rawRows]);
  const updateChecklist = useUpdateRtpChecklist();
  const scheduleLead = useScheduleRtpLead();
  const completePermit = useCompleteJobPermit();
  const resendDepositEmail = useResendDepositEmail();

  // Per-row deposit-link draft so typing doesn't fire a PATCH on every
  // keystroke; we save on blur. Keyed by jobId.
  const [linkDrafts, setLinkDrafts] = useState<Record<number, string>>({});
  const [savingJobId, setSavingJobId] = useState<number | null>(null);
  const [uploadingJobId, setUploadingJobId] = useState<number | null>(null);
  const [viewingJobId, setViewingJobId] = useState<number | null>(null);
  const [resendingJobId, setResendingJobId] = useState<number | null>(null);
  const [scheduleTarget, setScheduleTarget] = useState<GroupedRtpRow | null>(null);
  const [scheduleDate, setScheduleDate] = useState("");

  // Permit-doc upload plumbing — mirrors the dashboard "Permits" card flow:
  // a hidden file input whose target job + concurrency token are stashed in
  // refs while the native picker is open.
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadJobIdRef = useRef<number | null>(null);
  const uploadUpdatedAtRef = useRef<string | null>(null);

  function refreshRtp() {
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
    refreshRtp();
  }

  // Generic checklist PATCH. `patch` carries only the changed field(s); the
  // job's updatedAt is the optimistic-concurrency token.
  async function patchChecklist(
    row: RtpLead,
    patch: {
      depositLink?: string | null;
      permitAppSubmitted?: boolean;
      permitApprovedOverride?: boolean | null;
      depositPaidOverride?: boolean | null;
    },
  ) {
    setSavingJobId(row.jobId);
    try {
      await updateChecklist.mutateAsync({
        jobId: row.jobId,
        data: { ...patch, expectedUpdatedAt: row.updatedAt },
      });
      refreshRtp();
    } catch (err: any) {
      if (err?.status === 409) {
        handleStale();
        return;
      }
      toast({
        title: t("rtp.saveFailed"),
        description: err?.message || t("status.unknownError"),
        variant: "destructive",
      });
    } finally {
      setSavingJobId(null);
    }
  }

  function saveDepositLink(row: RtpLead) {
    const draft = linkDrafts[row.jobId];
    if (draft === undefined) return;
    const next = draft.trim();
    if ((row.depositLink ?? "") === next) return;
    patchChecklist(row, { depositLink: next || null });
  }

  // "Permit App Submitted?" — purely manual checkbox.
  function togglePermitAppSubmitted(row: RtpLead, checked: boolean) {
    patchChecklist(row, { permitAppSubmitted: checked });
  }

  // "25% deposit paid?" — auto-reflects Payment Tracker deposits; checking
  // the box sets a manual override, unchecking clears back to the auto value
  // (so a later recorded deposit re-checks it on its own).
  function toggleDepositPaid(row: RtpLead, checked: boolean) {
    if (checked) {
      // If the auto value already says paid, clear any false override so the
      // box returns to auto-tracking instead of pinning true.
      patchChecklist(row, { depositPaidOverride: row.depositAutoPaid ? null : true });
    } else {
      patchChecklist(row, { depositPaidOverride: false });
    }
  }

  // "Permit Approved?" — two-way synced with the dashboard's permitCompletedAt.
  // When a permit doc is on file and we're approving, route through the shared
  // permit-complete endpoint so the dashboard's Permits card clears too. With
  // no doc yet, fall back to a manual override (and hint to upload). Unchecking
  // always uses a manual override so the row reflects the office's call.
  async function togglePermitApproved(row: RtpLead, checked: boolean) {
    if (checked && row.hasPermitDoc && !row.permitAutoApproved) {
      setSavingJobId(row.jobId);
      try {
        await completePermit.mutateAsync({
          jobId: row.jobId,
          data: { expectedUpdatedAt: row.updatedAt },
        });
        // A prior false override would still hide the now-auto-approved value,
        // so clear it. This is a second write; refetch picks up the new token.
        if (row.permitApprovedOverride === false) {
          const fresh = await refetchRow(row.jobId);
          if (fresh) {
            await updateChecklist.mutateAsync({
              jobId: row.jobId,
              data: { permitApprovedOverride: null, expectedUpdatedAt: fresh.updatedAt },
            });
          }
        }
        refreshRtp();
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
        setSavingJobId(null);
      }
      return;
    }
    if (checked && !row.hasPermitDoc) {
      toast({
        title: t("rtp.uploadPermitHint"),
        description: t("rtp.uploadPermitHintDesc"),
      });
    }
    patchChecklist(row, {
      permitApprovedOverride: checked ? (row.permitAutoApproved ? null : true) : false,
    });
  }

  // Pull the latest single row (after a write changed its token) so a chained
  // second write uses the fresh updatedAt instead of a stale one.
  async function refetchRow(jobId: number): Promise<RtpLead | undefined> {
    const fresh = await queryClient.fetchQuery({
      queryKey: getListRtpLeadsQueryKey(),
      queryFn: async () => {
        const res = await fetch(`${BASE}/api/rtp-leads`, { credentials: "include" });
        return (await res.json()) as RtpLead[];
      },
    });
    return fresh.find((r) => r.jobId === jobId);
  }

  // Manual re-send of the combined thank-you + deposit request email (admin
  // only, enforced server-side). Uses the job's current deposit link; the
  // automatic once-only send is untouched. `sent: false` means the client has
  // no email on file — the server raised the existing admin notification.
  async function resendEmail(row: RtpLead) {
    setResendingJobId(row.jobId);
    try {
      const result = await resendDepositEmail.mutateAsync({ jobId: row.jobId });
      if (result.sent) {
        toast({
          title: t("rtp.resendDone"),
          description: t("rtp.resendDoneDesc"),
        });
      } else {
        toast({
          title: t("rtp.resendNoEmail"),
          description: t("rtp.resendNoEmailDesc"),
          variant: "destructive",
        });
      }
      refreshRtp();
    } catch (err: any) {
      toast({
        title: t("rtp.resendFailed"),
        description: err?.message || t("status.unknownError"),
        variant: "destructive",
      });
    } finally {
      setResendingJobId(null);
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
      refreshRtp();
    }
  }

  function openSchedule(row: GroupedRtpRow) {
    setScheduleTarget(row);
    setScheduleDate(new Date().toISOString().slice(0, 10));
  }

  async function confirmSchedule() {
    if (!scheduleTarget || !scheduleDate) return;
    try {
      await scheduleLead.mutateAsync({
        leadId: scheduleTarget.leadId,
        data: { startDate: scheduleDate },
      });
      toast({ title: t("rtp.scheduled"), description: t("rtp.scheduledDesc") });
      setScheduleTarget(null);
      refreshRtp();
      setLocation(`${BASE}/jobs`);
    } catch (err: any) {
      toast({
        title: t("rtp.scheduleFailed"),
        description: err?.message || t("status.unknownError"),
        variant: "destructive",
      });
    }
  }

  const pendingCount = rows.length;

  return (
    <div>
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        accept=".pdf,.png,.jpg,.jpeg,.webp"
        onChange={handlePermitFileSelected}
      />

      <PageHeader title={t("rtp.title")} description={t("rtp.desc")}>
        {pendingCount > 0 && (
          <Badge variant="outline" className="bg-amber-50 text-amber-800 border-amber-300">
            {t("rtp.pendingCount", { count: pendingCount })}
          </Badge>
        )}
      </PageHeader>

      {isLoading ? (
        <div className="space-y-3">
          {Array(4).fill(0).map((_, i) => (
            <Skeleton key={i} className="h-20 rounded-2xl" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <div className="text-center py-16 text-muted-foreground">
          <ClipboardCheck className="h-10 w-10 mx-auto mb-3 text-muted-foreground/40" />
          {t("rtp.empty")}
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {rows.map((row) => {
            const busy = savingJobId === row.jobId;
            const uploading = uploadingJobId === row.jobId;
            const draft = linkDrafts[row.jobId] ?? row.depositLink ?? "";
            // A "scheduled" row only appears here because its permit is still
            // pending — the job is already on the calendar, so we don't offer to
            // schedule it again; we just keep the permit checklist visible.
            const isScheduled = row.stage === "scheduled";
            const ready = row.readyToSchedule && !isScheduled;
            const hasDepositLink = !!(row.depositLink && row.depositLink.trim());
            // Urgency timer only for leads still waiting in RTP — a
            // scheduled row is already on the calendar.
            const days = daysInRtp(row.rtpEnteredAt);
            const urgency: Urgency | null = isScheduled ? null : urgencyFor(days);
            return (
              <Card
                key={row.jobId}
                className={`rounded-2xl overflow-hidden transition-shadow hover:shadow-lg ${
                  urgency
                    ? `${URGENCY_CARD[urgency]}${ready ? " border-dashed" : ""}`
                    : ready
                      ? "border-2 border-dashed border-amber-300 bg-amber-50/30"
                      : "border-border/50"
                }`}
                data-testid={`card-rtp-${row.jobId}`}
                data-urgency={urgency ?? undefined}
              >
                {urgency === "red" && (
                  <div
                    className={URGENCY_BANNER_CLASS}
                    data-testid={`banner-rtp-urgent-${row.jobId}`}
                  >
                    {t("rtp.urgentDays", { count: days })}
                  </div>
                )}
                {/* Card header: folder icon, RCC number(s), client name, schedule icon */}
                <div
                  className={`px-4 py-3 flex items-center justify-between border-b ${
                    urgency
                      ? URGENCY_HEADER[urgency]
                      : ready
                        ? "bg-amber-100/60 border-amber-200/60"
                        : "bg-primary/5 border-border/30"
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <button
                      type="button"
                      onClick={() => setLocation(`/jobs/${row.jobId}/folder`)}
                      title={t("rtp.openJobFolder")}
                      aria-label={t("rtp.openJobFolder")}
                      className={`shrink-0 ${ready ? "text-amber-700 hover:text-amber-800" : "text-primary hover:text-primary/80"}`}
                      data-testid={`button-rtp-open-folder-${row.jobId}`}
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
                    {ready && !isScheduled && (
                      <button
                        type="button"
                        onClick={() => openSchedule(row)}
                        title={t("rtp.schedule")}
                        aria-label={t("rtp.schedule")}
                        className="h-7 w-7 rounded-lg flex items-center justify-center text-amber-700 hover:text-amber-800 hover:bg-amber-200/60 transition-colors"
                        data-testid={`button-rtp-schedule-header-${row.leadId}`}
                      >
                        <CalendarDays className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <CardContent className="p-4 space-y-3">
                  {/* Grouped-quote / permit badges + address */}
                  {(row.leadIds.length > 1 || !row.permitNeeded || isScheduled) && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isScheduled && (
                        <Badge variant="outline" className="text-[10px] bg-violet-50 text-violet-700 border-violet-200">
                          {t("rtp.scheduledPermitPending")}
                        </Badge>
                      )}
                      {row.leadIds.length > 1 && (
                        <Badge variant="outline" className="text-[10px] bg-blue-50 text-blue-700 border-blue-200">
                          {t("rtp.quoteCount", { count: row.leadIds.length })}
                        </Badge>
                      )}
                      {!row.permitNeeded && (
                        <Badge variant="outline" className="text-[10px] bg-muted text-muted-foreground">
                          {t("rtp.noPermitNeeded")}
                        </Badge>
                      )}
                    </div>
                  )}
                  {row.address && (
                    <div className="text-xs text-muted-foreground flex items-center gap-1">
                      <MapPin className="h-3 w-3 shrink-0" /> {row.address}
                    </div>
                  )}

                  {/* Prep checklist */}
                  <div className="space-y-3 pt-1 border-t border-border/30">
                    {/* Deposit link */}
                    <div className="pt-2">
                      <div className="flex items-center gap-2 text-sm mb-1.5">
                        {hasDepositLink ? (
                          <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" />
                        ) : (
                          <Circle className="h-4 w-4 shrink-0 text-muted-foreground/40" />
                        )}
                        <span className="font-medium">{t("rtp.col.depositLink")}</span>
                        {row.depositEmailSentAt && (
                          <span
                            className="inline-flex items-center shrink-0 text-sky-500"
                            title={t("jobspage.depositEmailSent")}
                            aria-label={t("jobspage.depositEmailSent")}
                            data-testid={`icon-rtp-deposit-email-sent-${row.jobId}`}
                          >
                            <CheckCheck className="h-4 w-4" />
                          </span>
                        )}
                      </div>
                      <Input
                        value={draft}
                        placeholder={t("rtp.depositLinkPlaceholder")}
                        onChange={(e) =>
                          setLinkDrafts((d) => ({ ...d, [row.jobId]: e.target.value }))
                        }
                        onBlur={() => saveDepositLink(row)}
                        className="h-9 text-xs"
                        data-testid={`input-rtp-deposit-link-${row.jobId}`}
                      />
                      {/* Subtle indicator: did the combined thank-you + deposit
                          request email actually go out for this job? Only shown
                          once a link exists (before that, "not sent" is obvious). */}
                      {row.depositEmailSentAt ? (
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <div
                            className="flex items-center gap-1 text-[11px] text-green-700"
                            data-testid={`text-rtp-deposit-email-sent-${row.jobId}`}
                          >
                            <MailCheck className="h-3 w-3 shrink-0" />
                            {t("rtp.depositEmailSent", {
                              date: new Date(row.depositEmailSentAt).toLocaleDateString(undefined, {
                                month: "short",
                                day: "numeric",
                              }),
                            })}
                          </div>
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() => resendEmail(row)}
                              disabled={resendingJobId === row.jobId}
                              className="text-[11px] text-primary hover:underline inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
                              data-testid={`button-rtp-resend-deposit-email-${row.jobId}`}
                            >
                              {resendingJobId === row.jobId ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Mail className="h-3 w-3" />
                              )}
                              {t("rtp.resendDepositEmail")}
                            </button>
                          )}
                        </div>
                      ) : hasDepositLink ? (
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <div
                            className="flex items-center gap-1 text-[11px] text-muted-foreground"
                            data-testid={`text-rtp-deposit-email-not-sent-${row.jobId}`}
                          >
                            <Mail className="h-3 w-3 shrink-0" />
                            {t("rtp.depositEmailNotSent")}
                          </div>
                          {isAdmin && (
                            <button
                              type="button"
                              onClick={() => resendEmail(row)}
                              disabled={resendingJobId === row.jobId}
                              className="text-[11px] text-primary hover:underline inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
                              data-testid={`button-rtp-send-deposit-email-${row.jobId}`}
                            >
                              {resendingJobId === row.jobId ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Mail className="h-3 w-3" />
                              )}
                              {t("rtp.sendDepositEmail")}
                            </button>
                          )}
                        </div>
                      ) : null}
                    </div>

                    {/* Permit app submitted? */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-sm min-w-0">
                        {!row.permitNeeded ? (
                          <span className="h-4 w-4 shrink-0 text-center text-muted-foreground/40 leading-4">—</span>
                        ) : row.permitAppSubmitted ? (
                          <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" />
                        ) : (
                          <Circle className="h-4 w-4 shrink-0 text-muted-foreground/40" />
                        )}
                        <span className="font-medium truncate">{t("rtp.col.permitSubmitted")}</span>
                      </div>
                      {row.permitNeeded ? (
                        <Checkbox
                          checked={row.permitAppSubmitted}
                          disabled={busy}
                          onCheckedChange={(c) => togglePermitAppSubmitted(row, c === true)}
                          aria-label={t("rtp.col.permitSubmitted")}
                          data-testid={`checkbox-rtp-permit-submitted-${row.jobId}`}
                        />
                      ) : (
                        <span className="text-muted-foreground/40 text-sm">—</span>
                      )}
                    </div>

                    {/* Permit approved? + doc upload/view */}
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-sm min-w-0">
                          {!row.permitNeeded ? (
                            <span className="h-4 w-4 shrink-0 text-center text-muted-foreground/40 leading-4">—</span>
                          ) : row.permitApproved ? (
                            <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" />
                          ) : (
                            <Circle className="h-4 w-4 shrink-0 text-muted-foreground/40" />
                          )}
                          <span className="font-medium truncate">{t("rtp.col.permitApproved")}</span>
                        </div>
                        {row.permitNeeded ? (
                          <Checkbox
                            checked={row.permitApproved}
                            disabled={busy}
                            onCheckedChange={(c) => togglePermitApproved(row, c === true)}
                            aria-label={t("rtp.col.permitApproved")}
                            data-testid={`checkbox-rtp-permit-approved-${row.jobId}`}
                          />
                        ) : (
                          <span className="text-muted-foreground/40 text-sm">—</span>
                        )}
                      </div>
                      {row.permitNeeded && (
                        <div className="pl-6 mt-1.5">
                          {row.hasPermitDoc && row.permitDocDriveFileId ? (
                            <button
                              onClick={() => viewPermit(row)}
                              disabled={viewingJobId === row.jobId}
                              className="text-[11px] text-primary hover:underline inline-flex items-center gap-1"
                              data-testid={`button-rtp-view-permit-${row.jobId}`}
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
                              data-testid={`button-rtp-upload-permit-${row.jobId}`}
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
                      )}
                    </div>

                    {/* 25% deposit paid? */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-sm min-w-0">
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
                      <Checkbox
                        checked={row.depositPaid}
                        disabled={busy}
                        onCheckedChange={(c) => toggleDepositPaid(row, c === true)}
                        aria-label={t("rtp.col.depositPaid")}
                        data-testid={`checkbox-rtp-deposit-paid-${row.jobId}`}
                      />
                    </div>
                  </div>

                  {/* Bottom schedule action */}
                  {isScheduled ? (
                    <div
                      className="text-xs text-violet-700 text-center pt-2 border-t border-border/30"
                      data-testid={`text-rtp-scheduled-permit-${row.jobId}`}
                    >
                      {t("rtp.scheduledAwaitingPermit")}
                    </div>
                  ) : ready ? (
                    <Button
                      size="sm"
                      onClick={() => openSchedule(row)}
                      className="w-full mt-1 rounded-xl bg-amber-600 hover:bg-amber-700 text-white"
                      data-testid={`button-rtp-schedule-${row.leadId}`}
                    >
                      <CalendarDays className="h-4 w-4 mr-1" /> {t("rtp.schedule")}
                    </Button>
                  ) : (
                    <div className="text-xs text-muted-foreground text-center pt-2 border-t border-border/30">
                      {t("rtp.awaitingChecklist")}
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog open={!!scheduleTarget} onOpenChange={(o) => !o && setScheduleTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CheckCircle2 className="h-5 w-5 text-amber-600" />
              {t("rtp.scheduleDialogTitle")}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <p className="text-sm text-muted-foreground">
              {scheduleTarget && scheduleTarget.rccNumbers.length > 0
                ? `RCC# ${scheduleTarget.rccNumbers.join(", ")}`
                : scheduleTarget?.clientName}
            </p>
            <label className="text-sm font-medium">{t("rtp.startDate")}</label>
            <Input
              type="date"
              value={scheduleDate}
              onChange={(e) => setScheduleDate(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setScheduleTarget(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              onClick={confirmSchedule}
              disabled={scheduleLead.isPending || !scheduleDate}
              className="bg-amber-600 hover:bg-amber-700 text-white"
            >
              {scheduleLead.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin mr-1" />
              ) : (
                <CalendarDays className="h-4 w-4 mr-1" />
              )}
              {t("rtp.confirmSchedule")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
