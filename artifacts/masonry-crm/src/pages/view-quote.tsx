import { useCallback, useEffect, useMemo, useState } from "react";
import { formatCustomerTerm, customerTermsForLocale } from "@workspace/customer-terms";
import { useRoute, useLocation } from "wouter";
import {
  useGetEstimate,
  getGetEstimateQueryKey,
  useListLeads,
  useUpdateLead,
  getListLeadsQueryKey,
  getGetLeadQueryKey,
} from "@workspace/api-client-react";
import { useQueryClient, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ArrowLeft, Printer, Send, Loader2, CheckCircle, Clock, Mail, Pencil, DollarSign } from "lucide-react";
import { motion } from "framer-motion";
import { format } from "date-fns";
import { SignaturePad } from "@/components/signature-pad";
import { QuotePhotosSection, type QuotePhoto } from "@/components/quote-photos-section";
import { useToast } from "@/hooks/use-toast";
import { useT, useLocaleFormatters, getCurrentLocale } from "@/lib/i18n";
import { trackEvent } from "@/lib/analytics";
import { suggestedWorkerPayout } from "@/lib/payout";
import { Dialog, DialogContent, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

interface CompanyIdentityInfo {
  name: string;
  shortName: string;
  phone: string | null;
  email: string | null;
  website: string | null;
  address: string | null;
  isRcc: boolean;
}

export default function ViewQuote() {
  const [, params] = useRoute("/view-quote/:id");
  const [, setLocation] = useLocation();
  const id = Number(params?.id);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const t = useT();
  const { formatCurrency, formatDate } = useLocaleFormatters();
  const { data: estimate, isLoading } = useGetEstimate(id, { query: { enabled: !!id } });
  const [sendForSigOpen, setSendForSigOpen] = useState(false);
  const [sigVia] = useState<"email">("email");
  const [sendingSignature, setSendingSignature] = useState(false);
  // Additional CC-style recipients beyond the client's primary email.
  // Stored as a free-text field so the admin can paste a comma- or
  // newline-separated list; parsed/validated on submit. Capped to 10 to
  // match the backend's SendSigningBody schema.
  const [additionalEmailsText, setAdditionalEmailsText] = useState("");
  const [additionalEmailsError, setAdditionalEmailsError] = useState<string | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [reloading, setReloading] = useState(false);

  // White-label: brand the quote document with the logged-in company's own
  // identity (server applies legacy RCC fallbacks for the original company).
  const { data: companyIdentity } = useQuery<CompanyIdentityInfo | null>({
    queryKey: ["company-identity"],
    queryFn: async () => {
      const res = await fetch(`${BASE}/api/companies/current/identity`, { credentials: "include" });
      if (!res.ok) return null;
      return (await res.json()) as CompanyIdentityInfo;
    },
    staleTime: 5 * 60 * 1000,
  });
  const brandName = companyIdentity?.name ?? "";
  const brandShortName = companyIdentity?.shortName ?? "";

  const { data: estimateSigningStatus, refetch: refetchSigningStatus } = useQuery<{ status: string; sentVia?: string } | null>({
    queryKey: ["signing-status-estimate", id],
    queryFn: async () => {
      if (!id) return null;
      const res = await fetch(`${BASE}/api/signing-status?documentType=estimate&documentId=${id}`, { credentials: "include" });
      if (!res.ok) return null;
      return res.json();
    },
    enabled: !!id,
    staleTime: 30000,
  });

  // ---------------- Worker payout (admin-only) ----------------
  // The payout amount lives on the lead, not the estimate, so we look up
  // the scheduled lead linked to this estimate's client. If there's no
  // matching scheduled lead (e.g. the lead is still in "new"), the
  // control hides and shows a small note instead — there's no
  // job-in-progress to pay anyone for yet.
  //
  // Defense-in-depth role gate: this page is shared by admins and
  // foremen/PMs (both routed through AdminRouter). Admins are PIN-
  // verified and have no workerToken; foremen/PMs sign in as workers
  // and DO have a workerToken. We hide the payout card whenever a
  // workerToken is present so only true admins can set payouts, even
  // if routing ever changes.
  const isAdminUser = typeof window !== "undefined" && !localStorage.getItem("workerToken");
  const estimateClientId = (estimate as { clientId?: number | null } | undefined)?.clientId ?? null;
  const { data: scheduledLeads = [], isLoading: scheduledLeadsLoading } = useListLeads(
    { stage: "scheduled" },
    { query: { enabled: !!estimate } },
  );
  const matchingLead = useMemo(() => {
    if (!estimateClientId) return null;
    return (
      scheduledLeads.find(
        (l) => (l as { convertedToClientId?: number | null }).convertedToClientId === estimateClientId,
      ) ?? null
    );
  }, [scheduledLeads, estimateClientId]);

  const quoteTotalForPayout = Number(estimate?.total) || 0;
  // Contractor payout suggestion — see @/lib/payout for the canonical rule.
  const suggestedPayout = suggestedWorkerPayout(quoteTotalForPayout);
  const savedPayout = (matchingLead as { payout?: number | null } | null)?.payout ?? null;
  const [payoutInput, setPayoutInput] = useState<string>("");
  const [payoutConfirmed, setPayoutConfirmed] = useState<boolean>(false);
  // Reset the input whenever the matching lead changes (e.g. after the
  // list query loads, or after Confirm refreshes the cache). Without
  // this, the input would stay stuck on the suggested value even after
  // the user saved one.
  useEffect(() => {
    if (savedPayout != null) {
      setPayoutInput(String(savedPayout));
      setPayoutConfirmed(true);
    } else {
      setPayoutInput(String(suggestedPayout));
      setPayoutConfirmed(false);
    }
    // We deliberately depend on the saved/suggested values rather than
    // matchingLead.id so the input refreshes after a successful save too.
  }, [savedPayout, suggestedPayout, matchingLead?.id]);

  const updateLeadMutation = useUpdateLead();
  const isSavingPayout = updateLeadMutation.isPending;

  async function handleConfirmPayout() {
    if (!matchingLead) return;
    const cleaned = payoutInput.replace(/[^0-9.]/g, "");
    const amount = parseFloat(cleaned);
    if (!Number.isFinite(amount) || amount < 0) {
      toast({ title: t("vq.invalidAmount"), description: t("vq.invalidAmountDesc"), variant: "destructive" });
      return;
    }
    const rounded = Math.round(amount * 100) / 100;
    try {
      await updateLeadMutation.mutateAsync({
        id: matchingLead.id,
        data: { payout: rounded },
      });
      // Refresh both the leads list (so the suggested vs saved state is
      // correct on next render) and the single-lead cache used by other
      // views.
      queryClient.invalidateQueries({ queryKey: getListLeadsQueryKey({ stage: "scheduled" }) });
      queryClient.invalidateQueries({ queryKey: getGetLeadQueryKey(matchingLead.id) });
      setPayoutConfirmed(true);
      toast({ title: t("vq.payoutSet", { amount: formatCurrency(rounded) }), description: t("vq.payoutVisible") });
    } catch (err: unknown) {
      toast({
        title: t("vq.payoutSaveFailed"),
        description: err instanceof Error ? err.message : t("status.unknownError"),
        variant: "destructive",
      });
    }
  }

  // Lightweight email check — same shape Zod's `.email()` accepts for
  // typical addresses. Server still re-validates so this is purely for
  // fast inline feedback before we round-trip.
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  function parseAdditionalEmails(raw: string): { emails: string[]; invalid: string[] } {
    const tokens = raw
      .split(/[\s,;]+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    const seen = new Set<string>();
    const emails: string[] = [];
    const invalid: string[] = [];
    for (const t of tokens) {
      const key = t.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (EMAIL_RE.test(t)) {
        emails.push(t);
      } else {
        invalid.push(t);
      }
    }
    return { emails, invalid };
  }

  async function handleSendForSignature() {
    if (!estimate) return;
    const { emails: additionalEmails, invalid } = parseAdditionalEmails(additionalEmailsText);
    if (invalid.length > 0) {
      setAdditionalEmailsError(
        t("vq.invalidEmail", { emails: `${invalid.slice(0, 3).join(", ")}${invalid.length > 3 ? "…" : ""}` }),
      );
      return;
    }
    if (additionalEmails.length > 10) {
      setAdditionalEmailsError(t("vq.maxRecipients"));
      return;
    }
    setAdditionalEmailsError(null);
    setSendingSignature(true);
    try {
      const res = await fetch(`${BASE}/api/signing/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          documentType: "estimate",
          documentId: estimate.id,
          via: sigVia,
          ...(additionalEmails.length > 0 ? { additionalEmails } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("status.failedToSend"));
      const warnings = data.errors?.length ? t("vq.warning", { warnings: data.errors.join("; ") }) : "";
      toast({ title: t("vq.signingRequestSent"), description: `${t("vq.sentTo", { recipients: data.sent?.join(", ") })}${warnings}` });
      setSendForSigOpen(false);
      setAdditionalEmailsText("");
      refetchSigningStatus();
      trackEvent("signing_link_sent", { document_type: "estimate" });
    } catch (err: unknown) {
      trackEvent("signing_link_send_failed", { document_type: "estimate" });
      toast({ title: t("status.failedToSend"), description: err instanceof Error ? err.message : t("status.unknownError"), variant: "destructive" });
    } finally {
      setSendingSignature(false);
    }
  }

  const saveSignature = useCallback(async (field: "clientSignature" | "contractorSignature", dataUrl: string) => {
    if (!estimate) return;
    let quoteData: any = {};
    try {
      const parsed = typeof estimate.notes === "string" ? JSON.parse(estimate.notes) : null;
      if (parsed && parsed._quoteData) quoteData = parsed;
    } catch {}

    const updatedData = { ...quoteData, _quoteData: true, [field]: dataUrl };
    if (field === "clientSignature") {
      updatedData.clientSignedAt = new Date().toISOString();
    } else {
      updatedData.contractorSignedAt = new Date().toISOString();
    }

    try {
      const res = await fetch(`${BASE}/api/estimates/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          ...estimate,
          notes: JSON.stringify(updatedData),
          expectedUpdatedAt: estimate.updatedAt,
        }),
      });
      if (res.status === 409) {
        let body: any = null;
        try { body = await res.json(); } catch {}
        if (body?.code === "stale_write") {
          setConflictOpen(true);
          return;
        }
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      queryClient.invalidateQueries({ queryKey: getGetEstimateQueryKey(id) });
      toast({ title: t("vq.signatureSaved") });
    } catch {
      toast({ title: t("vq.signatureSaveFailed"), variant: "destructive" });
    }
  }, [estimate, id, queryClient, toast, t]);

  const clearSignature = useCallback(async (field: "clientSignature" | "contractorSignature") => {
    if (!estimate) return;
    let quoteData: any = {};
    try {
      const parsed = typeof estimate.notes === "string" ? JSON.parse(estimate.notes) : null;
      if (parsed && parsed._quoteData) quoteData = parsed;
    } catch {}

    const updatedData = { ...quoteData, _quoteData: true };
    delete updatedData[field];
    if (field === "clientSignature") {
      delete updatedData.clientSignedAt;
    } else {
      delete updatedData.contractorSignedAt;
    }

    try {
      const res = await fetch(`${BASE}/api/estimates/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          ...estimate,
          notes: JSON.stringify(updatedData),
          expectedUpdatedAt: estimate.updatedAt,
        }),
      });
      if (res.status === 409) {
        let body: any = null;
        try { body = await res.json(); } catch {}
        if (body?.code === "stale_write") {
          setConflictOpen(true);
          return;
        }
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      queryClient.invalidateQueries({ queryKey: getGetEstimateQueryKey(id) });
      toast({ title: t("vq.signatureCleared") });
    } catch {
      toast({ title: t("vq.signatureClearFailed"), variant: "destructive" });
    }
  }, [estimate, id, queryClient, toast, t]);

  if (isLoading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }

  if (!estimate) {
    return (
      <div className="text-center py-20">
        <p className="text-muted-foreground">{t("vq.notFound")}</p>
        <Button variant="outline" className="mt-4" onClick={() => setLocation("/estimates")}>
          {t("vq.backToEstimates")}
        </Button>
      </div>
    );
  }

  const lineItems = Array.isArray(estimate.lineItems) ? estimate.lineItems : [];

  let quoteData: any = {};
  try {
    const parsed = typeof estimate.notes === "string" ? JSON.parse(estimate.notes) : null;
    if (parsed && parsed._quoteData) quoteData = parsed;
  } catch {}

  const clientName = quoteData.clientName || estimate.clientName || "";
  const retainedTerms = customerTermsForLocale(estimate.customerTerms, getCurrentLocale());
  const clientEmail = quoteData.clientEmail || (estimate as any).clientEmail || "";
  const clientPhone = quoteData.clientPhone || (estimate as any).clientPhone || "";
  const clientAddress = quoteData.clientAddress || (estimate as any).clientAddress || "";
  const pmName = quoteData.projectManagerName || "";
  const pmPhone = quoteData.projectManagerPhone || "";
  const scopeOfWork = quoteData.scopeOfWork || (quoteData._quoteData ? "" : estimate.notes) || "";
  const additionalNotes = quoteData.additionalNotes || "";
  const deposits = quoteData.deposits || { scheduling: 25, commencement: 50, completion: 25 };
  const hasCustomDeposits = Number(deposits.scheduling) !== 25
    || Number(deposits.commencement) !== 50 || Number(deposits.completion) !== 25;
  const quoteDate = quoteData.date || (estimate.createdAt ? estimate.createdAt.split("T")[0] : "");
  const governmentContract = !!quoteData.governmentContract;
  const solicitationNumber = typeof quoteData.solicitationNumber === "string" ? quoteData.solicitationNumber.trim() : "";
  const clientSignature = quoteData.clientSignature || "";
  const contractorSignature = quoteData.contractorSignature || "";
  const clientSignedAt = quoteData.clientSignedAt || "";
  const contractorSignedAt = quoteData.contractorSignedAt || "";

  const photosFromNotes: QuotePhoto[] = (() => {
    const fromArr: QuotePhoto[] = Array.isArray(quoteData.photos)
      ? quoteData.photos
          .filter((p: any) => p && typeof p.driveFileId === "string")
          .map((p: any) => ({
            driveFileId: p.driveFileId,
            fileName: typeof p.fileName === "string" ? p.fileName : t("status.photo"),
            mimeType: typeof p.mimeType === "string" ? p.mimeType : undefined,
            uploadedAt: typeof p.uploadedAt === "string" ? p.uploadedAt : "",
            source: p.source === "request-info" ? "request-info" : "admin",
            caption: typeof p.caption === "string" && p.caption.trim().length > 0 ? p.caption : undefined,
          }))
      : [];
    const known = new Set(fromArr.map((p) => p.driveFileId));
    if (Array.isArray(quoteData.photosDriveIds)) {
      for (const id of quoteData.photosDriveIds) {
        if (typeof id === "string" && id && !known.has(id)) {
          fromArr.push({ driveFileId: id, fileName: t("status.photo"), uploadedAt: "", source: "request-info" });
          known.add(id);
        }
      }
    }
    return fromArr;
  })();

  const total = Number(estimate.total) || 0;

  const handlePrint = () => {
    const prev = document.title;
    document.title = `RCC #${estimate.estimateNumber}`;
    window.print();
    document.title = prev;
  };

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full max-w-4xl mx-auto pb-12">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6 print:hidden">
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="icon" className="rounded-xl" onClick={() => setLocation("/estimates")}>
            <ArrowLeft className="h-5 w-5" />
          </Button>
          <div>
            <h1 className="text-2xl font-display font-bold text-foreground">RCC #{estimate.estimateNumber}</h1>
            <p className="text-sm text-muted-foreground">{t("vq.subtitle")}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(() => {
            const isSigned = !!quoteData.clientSignature;
            const isSent = !isSigned && estimateSigningStatus?.status === "pending";
            return (
              <Button
                onClick={() => setSendForSigOpen(true)}
                variant="outline"
                className={`rounded-xl gap-2 ${isSigned ? "text-green-700 border-green-300 bg-green-50 hover:bg-green-50" : isSent ? "text-blue-700 border-blue-300 bg-blue-50 hover:bg-blue-50" : ""}`}
                disabled={isSigned}
              >
                {isSigned ? <CheckCircle className="h-4 w-4" /> : isSent ? <Clock className="h-4 w-4" /> : <Send className="h-4 w-4" />}
                {isSigned ? t("vq.signed") : isSent ? t("vq.sentForSignature") : t("vq.sendForSignature")}
              </Button>
            );
          })()}
          <Button onClick={() => setLocation(`/edit-quote/${id}`)} variant="outline" className="rounded-xl gap-2">
            <Pencil className="h-4 w-4" /> {t("btn.edit")}
          </Button>
          <Button onClick={handlePrint} variant="outline" className="rounded-xl gap-2">
            <Printer className="h-4 w-4" /> {t("vq.printSavePdf")}
          </Button>
        </div>
      </div>

      <div className="mb-6 bg-card border border-border/50 rounded-2xl p-5 print:hidden">
        <QuotePhotosSection estimateId={id} initialPhotos={photosFromNotes} estimateUpdatedAt={estimate?.updatedAt} />
      </div>

      {/* Worker Payout (admin-only). Lives outside the printable
          quote-document so it never appears on the customer-facing
          PDF — see task #258. Hidden until the scheduled lead lookup
          finishes so the box doesn't flash an empty state. */}
      {isAdminUser && (
      <div className="mb-6 bg-card border border-border/50 rounded-2xl p-5 print:hidden" data-testid="card-worker-payout">
        <div className="flex items-center gap-2 mb-3">
          <DollarSign className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground">
            {t("vq.workerPayout")}
          </h2>
        </div>
        {scheduledLeadsLoading ? (
          <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
        ) : !matchingLead ? (
          <p className="text-sm text-muted-foreground" data-testid="text-worker-payout-no-lead">
            {t("vq.noLeadLinked")}
          </p>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <div className="relative flex-1 max-w-xs">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">$</span>
                <Input
                  type="number"
                  min="0"
                  step="1"
                  inputMode="decimal"
                  value={payoutInput}
                  onChange={(e) => {
                    setPayoutInput(e.target.value);
                    setPayoutConfirmed(false);
                  }}
                  className="pl-7"
                  data-testid="input-worker-payout"
                />
              </div>
              <Button
                type="button"
                onClick={handleConfirmPayout}
                disabled={isSavingPayout}
                className="rounded-xl"
                data-testid="button-confirm-worker-payout"
              >
                {isSavingPayout ? <Loader2 className="h-4 w-4 animate-spin" /> : t("btn.confirm")}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {t("vq.suggested", { amount: formatCurrency(suggestedPayout) })}
            </p>
            {payoutConfirmed && savedPayout != null && (
              <p
                className="text-xs text-emerald-700 dark:text-emerald-400 flex items-center gap-1"
                data-testid="text-worker-payout-saved"
              >
                <CheckCircle className="h-3.5 w-3.5" />
                {t("vq.payoutSetInline", { amount: formatCurrency(savedPayout) })}
              </p>
            )}
          </div>
        )}
      </div>
      )}

      <div className="bg-white text-black rounded-2xl shadow-lg border overflow-hidden quote-document">

        {/* ===== PAGE 1: Header, Bill To, Scope ===== */}
        <div className="quote-page">
          <div className="p-10 pb-0 border-b border-gray-200">
            <div className="flex items-start justify-between">
              <div>
                <h2 className="text-3xl font-bold tracking-tight text-[#5C1A0B]">{brandName}</h2>
                <div className="mt-3 space-y-0.5 text-gray-500 text-sm">
                  {companyIdentity?.phone && <p>{companyIdentity.phone}</p>}
                  {companyIdentity?.email && <p>{companyIdentity.email}</p>}
                  {companyIdentity?.website && <p>{companyIdentity.website}</p>}
                  {companyIdentity?.address && <p>{companyIdentity.address}</p>}
                </div>
              </div>
              <div className="text-right">
                <p className="text-2xl font-bold text-[#5C1A0B]">RCC #{estimate.estimateNumber}</p>
              </div>
            </div>
            <div className="h-8" />
          </div>

          <div className="p-10 space-y-10">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-8">
              <div>
                <h3 className="text-xs font-bold uppercase text-gray-400 tracking-wider mb-3">{t("vq.billTo")}</h3>
                <div className="space-y-1">
                  <p className="font-semibold text-lg">{clientName}</p>
                  {clientEmail && <p className="text-gray-600">{clientEmail}</p>}
                  {clientPhone && <p className="text-gray-600">{clientPhone}</p>}
                  {clientAddress && <p className="text-gray-600">{clientAddress}</p>}
                </div>
              </div>
              <div className="text-right">
                <p className="text-gray-600">
                  {quoteDate ? formatDate(new Date(quoteDate + "T12:00:00"), { day: "numeric", month: "long", year: "numeric" }) : ""}
                </p>
                {governmentContract && (
                  <div className="mt-3" data-testid="text-solicitation-number">
                    <p className="text-xs font-bold uppercase tracking-wider text-[#5C1A0B]">
                      {t("vq.governmentContract")}
                    </p>
                    {solicitationNumber && (
                      <p className="font-semibold text-gray-800">
                        {t("vq.solicitationNumber")} {solicitationNumber}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div>
              <h3 className="text-lg font-bold uppercase tracking-wider border-b-2 border-[#5C1A0B] pb-2 mb-5">
                {t("vq.scopeOfWork")}
              </h3>
              <div className="whitespace-pre-wrap text-gray-700 leading-relaxed">
                {scopeOfWork}
              </div>
            </div>

            {pmName && (
              <div>
                <p className="text-gray-700">
                  <span className="font-semibold">{t("vq.contacts")}</span> {pmName}
                  {pmPhone ? `, ${pmPhone}` : ""}
                </p>
              </div>
            )}
          </div>
        </div>

        {/* ===== PROJECT PHOTOS (printable, shown in document body) ===== */}
        {photosFromNotes.length > 0 && (
          <>
            <div className="quote-page-break" />
            <div className="quote-page quote-page-photos">
              <div className="p-10">
                <h3 className="text-lg font-bold uppercase tracking-wider border-b-2 border-[#5C1A0B] pb-2 mb-5">
                  {t("vq.projectPhotos")}
                </h3>
                <div className="grid grid-cols-2 gap-4">
                  {photosFromNotes.map((p) => (
                    <div
                      key={p.driveFileId}
                      className="quote-photo-item rounded-lg border border-gray-200 overflow-hidden bg-gray-50"
                    >
                      <img
                        src={`${BASE}/api/drive/files/${p.driveFileId}`}
                        alt={p.fileName}
                        className="block w-full h-auto object-contain"
                        style={{ maxHeight: "3.2in" }}
                        loading="lazy"
                      />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </>
        )}

        {/* ===== PAGE 2: Pricing, Deposits, Payment Info ===== */}
        <div className="quote-page-break" />
        <div className="quote-page">
          <div className="p-10 space-y-10">
            <div>
              <h3 className="text-lg font-bold uppercase tracking-wider border-b-2 border-[#5C1A0B] pb-2 mb-5">
                {t("vq.pricing")}
              </h3>
              <div className="border border-gray-200 rounded-lg overflow-hidden">
                {lineItems.map((item: any, index: number) => (
                  <div
                    key={index}
                    className="flex justify-between items-center px-5 py-3.5 border-b border-gray-100 last:border-0"
                  >
                    <span className="text-gray-800">{item.description}</span>
                    <span className="font-semibold tabular-nums">{formatCurrency(Number(item.total || item.unitPrice || 0))}</span>
                  </div>
                ))}
                <div className="flex justify-between items-center px-5 py-4 bg-gray-50 font-bold text-lg">
                  <span>{t("vq.total")}</span>
                  <span>{formatCurrency(total)}</span>
                </div>
              </div>
            </div>

            <div>
              <h3 className="text-lg font-bold uppercase tracking-wider border-b-2 border-[#5C1A0B] pb-2 mb-5">
                {t("vq.deposits")}
              </h3>
              <div className="border border-gray-200 rounded-lg overflow-hidden">
                <div className="flex justify-between items-center px-5 py-3.5 border-b border-gray-100">
                  <span className="text-gray-800">{t("vq.scheduling")}</span>
                  <span className="font-semibold">{deposits.scheduling}%</span>
                </div>
                <div className="flex justify-between items-center px-5 py-3.5 border-b border-gray-100">
                  <span className="text-gray-800">{t("vq.commencement")}</span>
                  <span className="font-semibold">{deposits.commencement}%</span>
                </div>
                <div className="flex justify-between items-center px-5 py-3.5">
                  <span className="text-gray-800">{t("vq.completion")}</span>
                  <span className="font-semibold">{deposits.completion}%</span>
                </div>
              </div>
            </div>

            {additionalNotes && (
              <div className="bg-gray-50 rounded-lg p-5">
                <p className="text-gray-700 whitespace-pre-wrap">{additionalNotes}</p>
              </div>
            )}

            <div
              data-testid="permit-fee-notice"
              className="rounded-lg border-2 border-amber-500 bg-amber-50 p-5 text-amber-950"
            >
              <p className="font-bold uppercase tracking-wide">{t("vq.permitFeeTitle")}</p>
              <p className="mt-2 text-sm leading-relaxed">{retainedTerms?.payment[4] ?? t("vq.fee5")}</p>
            </div>

            <div className="space-y-4 text-sm text-gray-600 leading-relaxed">
              {retainedTerms ? retainedTerms.payment.filter((_, i) => i !== 4 && (!hasCustomDeposits || i >= 3)).map((term, i) => <p key={i}>{term}</p>) : <>
              {!hasCustomDeposits && <>
              <p>{t("vq.fee1")}</p>
              <p>{t("vq.fee2")}</p>
              <p>{t("vq.fee3")}</p>
              </>}
              <p>{t("vq.fee4")}</p>
              <p>{t("vq.fee6")}</p>
              <p>{t("vq.fee7")}</p>
              <p>{t("vq.fee8")}</p>
              <p>{t("vq.fee9")}</p>
              </>}
            </div>
          </div>
        </div>

        {/* ===== PAGE 3: Terms & Conditions, Waterproof, Damages ===== */}
        <div className="quote-page-break" />
        <div className="quote-page">
          <div className="p-10">
            <h3 className="text-xl font-bold uppercase tracking-wider border-b-2 border-[#5C1A0B] pb-3 mb-8">
              {t("vq.termsTitle")}
            </h3>
            <div className="text-[15px] text-gray-700 space-y-6 leading-[1.8]">
              {retainedTerms ? retainedTerms.legal.map((term, i) => <p key={i}>{formatCustomerTerm(term, retainedTerms.companyName)}</p>) : <>
              <p>{t("vq.terms1")}</p>
              <p>{t("vq.terms2")}</p>
              <p>{t("vq.terms3", { company: brandName })}</p>
              <p>{t("vq.terms4", { company: brandName })}</p>
              <p>{t("vq.terms5", { company: brandName })}</p>
              <p>{t("vq.terms6")}</p>
              </>}
            </div>

            <div className="pt-4">
              <h3 className="text-lg font-bold uppercase tracking-wider border-b-2 border-[#5C1A0B] pb-2 mb-5">
                {t("vq.waterproofTitle")}
              </h3>
              <p className="text-sm text-gray-600 leading-relaxed">
                {retainedTerms ? formatCustomerTerm(retainedTerms.waterproofing, retainedTerms.companyName) : t("vq.waterproofBody", { company: brandName })}
              </p>
            </div>

            <div>
              <h3 className="text-lg font-bold uppercase tracking-wider border-b-2 border-[#5C1A0B] pb-2 mb-5">
                {t("vq.damagesTitle")}
              </h3>
              <p className="text-sm text-gray-600 leading-relaxed">
                {retainedTerms ? formatCustomerTerm(retainedTerms.damages, retainedTerms.companyName) : t("vq.damagesBody", { company: brandName })}
              </p>
            </div>
          </div>
        </div>

        {/* ===== PAGE 4: Client Message, Signatures ===== */}
        <div className="quote-page-break" />
        <div className="quote-page">
          <div className="p-10 space-y-10">

            <div className="bg-[#5C1A0B]/5 rounded-xl p-8 text-center">
              <h3 className="text-lg font-bold text-[#5C1A0B] mb-3">{t("vq.messageTitle")}</h3>
              <p className="text-gray-600 text-sm leading-relaxed">
                {t("vq.messageBody", { company: brandName })}
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-8 pt-4">
              <SignaturePad
                label={t("vq.clientSignature")}
                savedSignature={clientSignature}
                onSave={(dataUrl) => saveSignature("clientSignature", dataUrl)}
                onClear={() => clearSignature("clientSignature")}
              />
              <SignaturePad
                label={t("vq.contractorSignature")}
                savedSignature={contractorSignature}
                onSave={(dataUrl) => saveSignature("contractorSignature", dataUrl)}
                onClear={() => clearSignature("contractorSignature")}
              />
            </div>

            {(clientSignedAt || contractorSignedAt) && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-8 text-xs text-gray-400">
                <div>{clientSignedAt && t("vq.signedAt", { date: format(new Date(clientSignedAt), "MMM d, yyyy 'at' h:mm a") })}</div>
                <div>{contractorSignedAt && t("vq.signedAt", { date: format(new Date(contractorSignedAt), "MMM d, yyyy 'at' h:mm a") })}</div>
              </div>
            )}
          </div>
        </div>

        {/* ===== PAGE 5: Review CTA, Partners, Thank You ===== */}
        <div className="quote-page-break" />
        <div className="quote-page">
          <div className="p-10 space-y-10">

            <div className="text-center">
              <p className="text-gray-600 text-sm mb-5 leading-relaxed">
                {t("vq.reviewBody")}
              </p>
              {companyIdentity?.website && (
                <p className="text-sm text-gray-500 mb-2">{t("vq.ourWebsite")} <span className="text-[#5C1A0B] font-medium">{companyIdentity.website}</span></p>
              )}
              <div className="flex items-center justify-center gap-1 text-yellow-500 text-2xl my-6">
                <span>★</span><span>★</span><span>★</span><span>★</span><span>★</span>
              </div>
              <p className="font-bold text-gray-800 text-lg mb-2">{t("vq.likeOurWork")}</p>
              <p className="text-sm text-gray-600 mb-5">{t("vq.reviewDiscount")}</p>
              <div className="bg-gray-50 rounded-xl p-6 max-w-md mx-auto text-sm text-gray-700">
                <p className="font-bold mb-3 text-[#5C1A0B]">{t("vq.howToClaim")}</p>
                <div className="space-y-2 text-left pl-4">
                  <p>{t("vq.claim1")}</p>
                  <p>{t("vq.claim2")}</p>
                  <p>{t("vq.claim3")}</p>
                </div>
              </div>
            </div>

            {companyIdentity?.isRcc && (
            <div className="pt-4">
              <h3 className="text-center font-bold text-gray-800 text-lg mb-2">{t("vq.partnerCompanies")}</h3>
              <p className="text-center text-sm text-gray-500 mb-6">{t("vq.partnerMention", { company: brandShortName })}</p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-5 text-center text-sm">
                <div className="bg-gray-50 rounded-xl p-5">
                  <p className="font-bold text-gray-800">UNO Cleaners</p>
                  <p className="text-gray-500 text-xs mt-2">{t("vq.partnerUnoDesc")}</p>
                  <p className="text-gray-500 text-xs">28932 Lakemoor, IL</p>
                  <p className="text-gray-600 text-xs font-medium mt-2">224-426-7843</p>
                </div>
                <div className="bg-gray-50 rounded-xl p-5">
                  <p className="font-bold text-gray-800">Lakemoor Plumbing</p>
                  <p className="text-gray-500 text-xs mt-2">{t("vq.partnerPlumbingDesc")}</p>
                  <p className="text-gray-600 text-xs font-medium mt-2">847-309-0951</p>
                </div>
                <div className="bg-gray-50 rounded-xl p-5">
                  <p className="font-bold text-gray-800">Mag Handyman Services</p>
                  <p className="text-gray-500 text-xs mt-2">{t("vq.partnerHandymanDesc")}</p>
                  <p className="text-gray-600 text-xs font-medium mt-2">224-542-8203</p>
                </div>
              </div>
            </div>
            )}

            <div className="text-center pt-6">
              <p className="text-[#5C1A0B] font-bold text-xl">{t("vq.thankYou")}</p>
            </div>
          </div>
        </div>

      </div>

      <Dialog open={sendForSigOpen} onOpenChange={setSendForSigOpen}>
        <DialogContent className="sm:max-w-[440px] rounded-2xl p-0 overflow-hidden border-border/50 shadow-2xl flex flex-col max-h-[90vh]">
          <div className="bg-secondary/50 p-5 border-b border-border/50 shrink-0">
            <DialogTitle className="text-xl font-display flex items-center gap-2">
              <Send className="h-5 w-5 text-primary" /> {t("vq.sendForSignature")}
            </DialogTitle>
            <p className="text-sm text-muted-foreground mt-1">
              {t("vq.sendDialogDescPrefix")} <span className="font-medium">"{estimate?.title}"</span>.
            </p>
          </div>
          <div className="p-5 space-y-4 overflow-y-auto min-h-0 flex-1">
            <div className="flex items-center gap-3 bg-muted/40 rounded-lg p-3">
              <div className="h-8 w-8 rounded-lg bg-blue-500/10 flex items-center justify-center">
                <Mail className="h-4 w-4 text-blue-600" />
              </div>
              <div>
                <p className="text-sm font-medium">{t("vq.sendViaOutlook")}</p>
                <p className="text-xs text-muted-foreground">{t("vq.sendViaOutlookDesc")}</p>
              </div>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="additional-emails" className="text-sm font-medium">
                {t("vq.alsoSendTo")} <span className="text-muted-foreground font-normal">{t("common.optional")}</span>
              </label>
              <Input
                id="additional-emails"
                placeholder={t("vq.additionalEmailsPlaceholder")}
                value={additionalEmailsText}
                onChange={(e) => {
                  setAdditionalEmailsText(e.target.value);
                  if (additionalEmailsError) setAdditionalEmailsError(null);
                }}
                className="rounded-lg"
                disabled={sendingSignature}
              />
              <p className="text-xs text-muted-foreground">
                {t("vq.additionalEmailsHelp")}
              </p>
              {additionalEmailsError && (
                <p className="text-xs text-destructive">{additionalEmailsError}</p>
              )}
            </div>
            <p className="text-xs text-muted-foreground bg-muted/40 rounded-lg p-3">
              {t("vq.recipientsNote")}
            </p>
          </div>
          <DialogFooter className="p-5 border-t border-border/50 bg-background gap-2 shrink-0">
            <Button variant="outline" onClick={() => setSendForSigOpen(false)} className="rounded-xl">{t("common.cancel")}</Button>
            <Button
              disabled={sendingSignature}
              onClick={handleSendForSignature}
              className="rounded-xl bg-primary"
            >
              {sendingSignature ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Send className="h-4 w-4 mr-1" />}
              {t("vq.sendSigningLink")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={conflictOpen} onOpenChange={setConflictOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("vq.conflictTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("vq.conflictDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogAction
              disabled={reloading}
              onClick={async (e) => {
                e.preventDefault();
                setReloading(true);
                try {
                  await queryClient.invalidateQueries({ queryKey: getGetEstimateQueryKey(id) });
                } finally {
                  setReloading(false);
                  setConflictOpen(false);
                }
              }}
            >
              {reloading ? t("vq.reloading") : t("vq.reloadLatest")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </motion.div>
  );
}
