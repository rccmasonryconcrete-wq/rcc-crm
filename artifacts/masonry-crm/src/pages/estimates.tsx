import { useEffect, useState } from "react";
import { useListEstimates, useListLeads, useUpdateLead, getListLeadsQueryKey } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useSearch } from "wouter";
import { PageHeader } from "@/components/layout";
import { useT, useLocaleFormatters } from "@/lib/i18n";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { X, Eye, Search, Phone, Mail, MapPin, UserPlus, Loader2, AlertTriangle, CalendarCheck, Sparkles, CheckCheck, History } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { motion } from "framer-motion";
import { findLinkedQuote } from "@/lib/lead-quote-match";
import LeadEstimateDialog from "@/components/lead-estimate-dialog";
import { useAuthContext } from "@/components/auth-provider";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type ClientFilter = {
  clientId: number | null;
  clientName: string;
  clientEmail: string | null;
  clientPhone: string | null;
};

type MissingLeadCandidate = {
  estimateId: number;
  estimateNumber: string;
  clientName: string;
  title: string;
  total: string;
  safe: boolean;
  reason: string;
};

function normEmail(v: unknown): string {
  return String(v || "").trim().toLowerCase();
}

function normPhone(v: unknown): string {
  return String(v || "").replace(/[^0-9]/g, "").slice(-10);
}

export default function Estimates() {
  const t = useT();
  const [searchQuery, setSearchQuery] = useState("");
  const [, setLocation] = useLocation();
  const searchString = useSearch();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { verifiedPortal } = useAuthContext();
  const [schedulingId, setSchedulingId] = useState<number | null>(null);
  const [quoteMonth, setQuoteMonth] = useState("all");
  const [visibleQuoteCount, setVisibleQuoteCount] = useState(50);
  const [recoveryCandidates, setRecoveryCandidates] = useState<MissingLeadCandidate[] | null>(null);
  const [recoverySelected, setRecoverySelected] = useState<Set<number>>(new Set());
  const [recoveryBusy, setRecoveryBusy] = useState<"preview" | "apply" | null>(null);
  const updateLeadMutation = useUpdateLead();
  // When the user opens a "signed quote — pick which lead to schedule"
  // notification, we deep-link here as `/estimates?quote=:estimateId`. We
  // resolve that estimate to its client and narrow the New Leads list to
  // just that client's ambiguous "new" leads so the right one can be moved
  // to Scheduled in one place.
  const [clientFilter, setClientFilter] = useState<ClientFilter | null>(null);
  // The lead whose AI material/labor estimate dialog is open.
  const [estimateLead, setEstimateLead] = useState<any | null>(null);

  // Advance a "new" lead into the RTP (Ready To Proceed) pipeline without
  // leaving the Leads page. Reuses the same lead-update endpoint, so all the
  // server-side side-effects (client backfill, job creation) fire exactly as
  // they would when a quote is signed. On success we refresh the leads list
  // so the resolved lead drops out of New Leads and into RTP Leads.
  async function moveLeadToScheduled(leadId: number) {
    setSchedulingId(leadId);
    try {
      await updateLeadMutation.mutateAsync({ id: leadId, data: { stage: "rtp" } });
      await queryClient.invalidateQueries({ queryKey: getListLeadsQueryKey() });
      toast({ title: t("est.movedToRtp") });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: t("est.moveToRtpFailed"), description: msg, variant: "destructive" });
    } finally {
      setSchedulingId(null);
    }
  }

  async function previewMissingLeads() {
    setRecoveryBusy("preview");
    try {
      const response = await fetch(`${BASE}/api/admin/missing-new-lead-recovery`, { credentials: "include" });
      if (!response.ok) throw new Error(await response.text());
      const data = await response.json() as { candidates: MissingLeadCandidate[] };
      setRecoveryCandidates(data.candidates);
      setRecoverySelected(new Set());
    } catch (err) {
      toast({
        title: t("est.recoveryFailed"),
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setRecoveryBusy(null);
    }
  }

  async function applyMissingLeadRecovery() {
    if (recoverySelected.size === 0) return;
    setRecoveryBusy("apply");
    try {
      const response = await fetch(`${BASE}/api/admin/missing-new-lead-recovery`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ estimateIds: [...recoverySelected] }),
      });
      if (!response.ok) throw new Error(await response.text());
      const data = await response.json() as { summary: { created: number; skipped: number } };
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: getListLeadsQueryKey() }),
        previewMissingLeads(),
      ]);
      toast({
        title: t("est.recoveryComplete"),
        description: `${data.summary.created} ${t("est.recovered")}, ${data.summary.skipped} ${t("est.skipped")}`,
      });
    } catch (err) {
      toast({
        title: t("est.recoveryFailed"),
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setRecoveryBusy(null);
    }
  }

  // NOTE: Draft estimates intentionally do NOT appear on this page. ALL
  // drafts — customer-request AND admin quote-builder ones — live on the
  // Dashboard's Drafts card, where they are published from. Estimates are
  // still fetched here to link quotes to lead cards and resolve `?quote=`
  // deep links.
  const { data: allEstimates = [], isLoading: allEstLoading } = useListEstimates({});
  const { data: allLeads = [], isLoading: leadsLoading } = useListLeads();

  const newLeads = allLeads.filter((l: any) => l.stage === "new");
  const isLoading = leadsLoading || allEstLoading;

  const { formatCurrency, formatDate } = useLocaleFormatters();

  // Resolve a `?quote=:estimateId` deep link (from a "pick which lead to
  // schedule" notification) to its client, then scope the New Leads list to
  // that client. We strip the param from the URL once applied so a refresh
  // or back-navigation doesn't re-trigger it.
  useEffect(() => {
    const quoteId = Number(new URLSearchParams(searchString).get("quote"));
    if (!quoteId) return;
    if (!allEstimates || allEstimates.length === 0) return;
    const est = (allEstimates as any[]).find((e) => e.id === quoteId);
    if (est) {
      setClientFilter({
        clientId: est.clientId ?? null,
        clientName: est.clientName || t("est.thisClient"),
        clientEmail: est.clientEmail ?? null,
        clientPhone: est.clientPhone ?? null,
      });
      setSearchQuery("");
    }
    setLocation("/estimates", { replace: true });
  }, [searchString, allEstimates, setLocation, t]);

  function leadMatchesClient(lead: any, filter: ClientFilter): boolean {
    if (filter.clientId != null && lead.convertedToClientId === filter.clientId) {
      return true;
    }
    const email = normEmail(filter.clientEmail);
    if (email && normEmail(lead.email) === email) return true;
    const phone = normPhone(filter.clientPhone);
    if (phone.length === 10 && normPhone(lead.phone) === phone) return true;
    return false;
  }

  const q = searchQuery.toLowerCase();

  const filteredLeads = newLeads
    .filter((lead: any) => (clientFilter ? leadMatchesClient(lead, clientFilter) : true))
    .filter((lead: any) => {
      if (!q) return true;
      const name = `${lead.firstName} ${lead.lastName}`.toLowerCase();
      const email = (lead.email || "").toLowerCase();
      const phone = (lead.phone || "").toLowerCase();
      const rcc = (lead.rccNumber || "").toLowerCase();
      return name.includes(q) || email.includes(q) || phone.includes(q) || rcc.includes(q);
    })
    // Newest-created lead first (descending), oldest at the bottom.
    .sort(
      (a: any, b: any) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

  // Quote history is independent of lead cards. This keeps old quotes
  // accessible even if their lead advanced, was superseded, or came from
  // legacy data without a reliable lead link.
  const quoteHistory = (allEstimates as any[])
    .filter((estimate: any) => estimate.status !== "draft")
    .filter((estimate: any) => {
      if (!q) return true;
      const searchable = [
        estimate.clientName,
        estimate.title,
        estimate.estimateNumber,
        estimate.clientEmail,
        estimate.clientPhone,
      ]
        .map((value) => String(value || "").toLowerCase())
        .join(" ");
      return searchable.includes(q);
    })
    .sort(
      (a: any, b: any) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  const quoteMonths = Array.from(
    new Set(
      quoteHistory
        .map((estimate: any) => String(estimate.createdAt || "").slice(0, 7))
        .filter((month: string) => /^\d{4}-\d{2}$/.test(month)),
    ),
  ).sort().reverse();
  const monthQuotes = quoteMonth === "all"
    ? quoteHistory
    : quoteHistory.filter(
        (estimate: any) => String(estimate.createdAt || "").slice(0, 7) === quoteMonth,
      );

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full">
      <PageHeader 
        title={t("page.estimates.title")} 
        description={t("page.estimates.desc")}
      />

      <div className="mb-4">
        <div className="relative max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder={t("form.searchByNameRcc")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9 rounded-xl bg-card border-border/50"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery("")}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {clientFilter && (
        <div
          className="mb-4 flex items-center justify-between gap-3 rounded-xl border-l-4 border-amber-500 bg-amber-50/60 dark:bg-amber-950/20 px-4 py-3"
          data-testid="lead-client-filter-banner"
        >
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
            <p className="text-sm text-amber-800 dark:text-amber-200 min-w-0">
              {t("est.signedQuoteFilterPrefix")}{" "}
              <span className="font-semibold">{clientFilter.clientName}</span>
              {t("est.signedQuoteFilterSuffix")}
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0 rounded-lg text-amber-800 dark:text-amber-200 hover:bg-amber-100/60 dark:hover:bg-amber-900/30"
            onClick={() => setClientFilter(null)}
            data-testid="button-clear-client-filter"
          >
            <X className="h-3.5 w-3.5 mr-1.5" /> {t("est.showAllLeads")}
          </Button>
        </div>
      )}

      {isLoading ? (
        <div className="space-y-3">
          {Array(5).fill(0).map((_, i) => (
            <Skeleton key={i} className="h-24 w-full rounded-xl" />
          ))}
        </div>
      ) : (
        <>
          {filteredLeads.length > 0 && (
            <div className="space-y-3 mb-6">
              <div className="flex items-center gap-2 mb-2">
                <Badge variant="secondary" className="bg-blue-50 text-blue-700 border-blue-200">
                  <UserPlus className="w-3 h-3 mr-1" />
                  {filteredLeads.length} {filteredLeads.length === 1 ? t("est.newLeadSingular") : t("est.newLeadPlural")}
                </Badge>
              </div>
              {filteredLeads.map((lead: any) => {
                const linkedEstimate = findLinkedQuote(lead, allEstimates as any[]);
                return (
                <div
                  key={`lead-${lead.id}`}
                  data-testid={`row-lead-${lead.id}`}
                  className="bg-card rounded-xl border border-border/50 p-4 hover:shadow-md transition-all overflow-hidden"
                >
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between min-w-0 gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-foreground truncate">{lead.firstName} {lead.lastName}</span>
                        {lead.rccNumber && (
                          <span className="text-xs font-medium text-muted-foreground bg-muted px-1.5 py-0.5 rounded shrink-0">RCC {lead.rccNumber}</span>
                        )}
                        {lead.projectType && (
                          <Badge variant="outline" className="text-xs shrink-0">{lead.projectType}</Badge>
                        )}
                        {lead.estimatedValue && Number(lead.estimatedValue) > 0 && (
                          <Badge variant="secondary" className="text-xs shrink-0">{formatCurrency(Number(lead.estimatedValue))}</Badge>
                        )}
                        {lead.convertedToClientId && (
                          <Badge className="text-xs bg-green-100 text-green-700 border-green-300 shrink-0">{t("est.convertedToClient")}</Badge>
                        )}
                        {lead.lastReminderSentAt && (
                          <span
                            className="inline-flex items-center shrink-0 text-sky-500"
                            title={t("est.followUpSent")}
                            aria-label={t("est.followUpSent")}
                            data-testid={`icon-follow-up-sent-${lead.id}`}
                          >
                            <CheckCheck className="w-4 h-4" />
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-x-4 gap-y-1 mt-1.5 text-sm text-muted-foreground">
                        {lead.phone && (
                          <span className="flex items-center gap-1 truncate">
                            <Phone className="w-3 h-3 shrink-0" /> {lead.phone}
                          </span>
                        )}
                        {lead.email && (
                          <span className="flex items-center gap-1 truncate">
                            <Mail className="w-3 h-3 shrink-0" /> {lead.email}
                          </span>
                        )}
                        {lead.address && (
                          <span className="flex items-center gap-1 truncate">
                            <MapPin className="w-3 h-3 shrink-0" /> {lead.address}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0 sm:ml-3">
                      {linkedEstimate && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="shrink-0 rounded-lg"
                          onClick={(e) => { e.stopPropagation(); setLocation(`/view-quote/${linkedEstimate.id}`); }}
                        >
                          <Eye className="w-3.5 h-3.5 mr-1.5" /> {t("jobspage.viewQuote")}
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        className="shrink-0 rounded-lg"
                        onClick={(e) => { e.stopPropagation(); setEstimateLead(lead); }}
                        data-testid={`button-ai-estimate-${lead.id}`}
                      >
                        <Sparkles className="w-3.5 h-3.5 mr-1.5" /> AI Estimate
                      </Button>
                      <Button
                        size="sm"
                        className="shrink-0 rounded-lg bg-[#5C1A0B] hover:bg-[#5C1A0B]/90 text-white"
                        disabled={schedulingId === lead.id}
                        onClick={(e) => { e.stopPropagation(); void moveLeadToScheduled(lead.id); }}
                        data-testid={`button-move-scheduled-${lead.id}`}
                      >
                        {schedulingId === lead.id ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : <CalendarCheck className="w-3.5 h-3.5 mr-1.5" />}
                        {t("est.moveToRtp")}
                      </Button>
                    </div>
                  </div>
                </div>
                );
              })}
            </div>
          )}

          {filteredLeads.length === 0 && (
            <div className="text-center py-10 text-muted-foreground">
              {searchQuery ? t("est.noMatchingLeads") : t("est.noLeads")}
            </div>
          )}

          {verifiedPortal === "admin" && (
            <section className="mt-8 rounded-xl border border-amber-200 bg-amber-50/50 p-4 dark:border-amber-900 dark:bg-amber-950/20" data-testid="missing-lead-recovery">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <h2 className="font-semibold">{t("est.recoveryTitle")}</h2>
                  <p className="mt-1 text-sm text-muted-foreground">{t("est.recoveryDescription")}</p>
                </div>
                <Button
                  variant="outline"
                  onClick={() => void previewMissingLeads()}
                  disabled={recoveryBusy !== null}
                  data-testid="button-preview-missing-leads"
                >
                  {recoveryBusy === "preview" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {t("est.previewRecovery")}
                </Button>
              </div>

              {recoveryCandidates && (
                <div className="mt-4 space-y-3">
                  {recoveryCandidates.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t("est.noRecoveryCandidates")}</p>
                  ) : recoveryCandidates.map((candidate) => (
                    <label
                      key={candidate.estimateId}
                      className={`flex gap-3 rounded-lg border p-3 ${candidate.safe ? "bg-background" : "bg-muted/50 opacity-75"}`}
                      data-testid={`recovery-candidate-${candidate.estimateId}`}
                    >
                      <input
                        type="checkbox"
                        className="mt-1 h-4 w-4"
                        disabled={!candidate.safe || recoveryBusy !== null}
                        checked={recoverySelected.has(candidate.estimateId)}
                        onChange={(event) => {
                          setRecoverySelected((current) => {
                            const next = new Set(current);
                            if (event.target.checked) next.add(candidate.estimateId);
                            else next.delete(candidate.estimateId);
                            return next;
                          });
                        }}
                        data-testid={`checkbox-recover-${candidate.estimateId}`}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2">
                          <strong>{candidate.clientName}</strong>
                          <Badge variant="outline">{candidate.estimateNumber}</Badge>
                          <span className="text-sm">{formatCurrency(Number(candidate.total))}</span>
                        </span>
                        <span className="mt-1 block text-sm text-muted-foreground">{candidate.title}</span>
                        <span className={`mt-1 block text-sm ${candidate.safe ? "text-green-700 dark:text-green-400" : "text-amber-800 dark:text-amber-300"}`}>
                          {candidate.reason}
                        </span>
                      </span>
                    </label>
                  ))}
                  <Button
                    onClick={() => void applyMissingLeadRecovery()}
                    disabled={recoverySelected.size === 0 || recoveryBusy !== null}
                    data-testid="button-apply-missing-leads"
                  >
                    {recoveryBusy === "apply" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    {t("est.recoverSelected")} ({recoverySelected.size})
                  </Button>
                </div>
              )}
            </section>
          )}

          <section className="mt-8 border-t border-border/60 pt-6" data-testid="quote-history">
            <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <div className="flex items-center gap-2">
                  <History className="h-5 w-5 text-[#5C1A0B]" />
                  <h2 className="text-lg font-semibold">{t("est.quoteHistory")}</h2>
                  <Badge variant="secondary">{monthQuotes.length}</Badge>
                </div>
                <p className="mt-1 text-sm text-muted-foreground">
                  {t("est.quoteHistoryDescription")}
                </p>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <span className="text-muted-foreground">{t("est.month")}</span>
                <select
                  value={quoteMonth}
                  onChange={(event) => {
                    setQuoteMonth(event.target.value);
                    setVisibleQuoteCount(50);
                  }}
                  className="h-9 rounded-lg border border-input bg-background px-3 text-sm"
                  data-testid="select-quote-history-month"
                >
                  <option value="all">{t("est.allMonths")}</option>
                  {quoteMonths.map((month) => (
                    <option key={month} value={month}>
                      {formatDate(`${month}-15T12:00:00`, { month: "long", year: "numeric" })}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {monthQuotes.length > 0 ? (
              <div className="space-y-3">
                {monthQuotes.slice(0, visibleQuoteCount).map((estimate: any) => (
                  <div
                    key={`quote-history-${estimate.id}`}
                    className="rounded-xl border border-border/50 bg-card p-4"
                    data-testid={`row-quote-history-${estimate.id}`}
                  >
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-foreground">
                            {estimate.clientName || t("est.unknownClient")}
                          </span>
                          {estimate.estimateNumber && (
                            <Badge variant="outline">{estimate.estimateNumber}</Badge>
                          )}
                          {estimate.status && (
                            <Badge variant="secondary" className="capitalize">{estimate.status}</Badge>
                          )}
                        </div>
                        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
                          {estimate.title && <span>{estimate.title}</span>}
                          {estimate.createdAt && <span>{formatDate(estimate.createdAt)}</span>}
                          {Number(estimate.total) > 0 && (
                            <span>{formatCurrency(Number(estimate.total))}</span>
                          )}
                        </div>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        className="shrink-0 rounded-lg"
                        onClick={() => setLocation(`/view-quote/${estimate.id}`)}
                        data-testid={`button-view-history-quote-${estimate.id}`}
                      >
                        <Eye className="mr-1.5 h-3.5 w-3.5" /> {t("jobspage.viewQuote")}
                      </Button>
                    </div>
                  </div>
                ))}
                {visibleQuoteCount < monthQuotes.length && (
                  <Button
                    variant="outline"
                    className="w-full"
                    onClick={() => setVisibleQuoteCount((count) => count + 50)}
                    data-testid="button-show-more-quotes"
                  >
                    {t("est.showMoreQuotes")}
                  </Button>
                )}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed py-10 text-center text-muted-foreground">
                {t("est.noQuoteHistory")}
              </div>
            )}
          </section>
        </>
      )}

      {estimateLead && (
        <LeadEstimateDialog
          lead={estimateLead}
          open={!!estimateLead}
          onOpenChange={(o) => { if (!o) setEstimateLead(null); }}
        />
      )}
    </motion.div>
  );
}
