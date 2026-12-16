import { useState, useEffect, useRef } from "react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuthContext } from "@/components/auth-provider";
import { Building2, Plus, Check, AlertCircle, Mail, Image as ImageIcon, Trash2, Upload, FileText, Download, Eye, Wrench, Users, Link2, Copy, ExternalLink, BellRing } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { companyLogoUrl } from "@/lib/brand-logo";
import { openServerDoc } from "@/lib/open-server-doc";
import { useToast } from "@/hooks/use-toast";
import { LogoCropDialog } from "@/components/logo-crop-dialog";
import { useT } from "@/lib/i18n";
import { readJsonSafe, errorMessageFrom } from "@/lib/safeJson";
import { apiGet, apiSend } from "@/lib/api";
import { updateCurrentCompanyEmailIdentity } from "@workspace/api-client-react";
import { UserPlus, KeyRound } from "lucide-react";
import { BillingCard } from "@/components/billing-card";
import { PricingCard } from "@/components/pricing-card";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

interface Company {
  id: number;
  name: string;
}

export default function Settings() {
  const t = useT();
  const { companyName, companyId } = useAuthContext();
  const [companies, setCompanies] = useState<Company[]>([]);
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("");
  const [adminEmail, setAdminEmail] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const { toast } = useToast();
  const [intakeCopied, setIntakeCopied] = useState(false);
  const [companyEmail, setCompanyEmail] = useState("");
  const [emailDisplayName, setEmailDisplayName] = useState("");
  const [companyPhone, setCompanyPhone] = useState("");
  const [companyWebsite, setCompanyWebsite] = useState("");
  const [emailLoaded, setEmailLoaded] = useState(false);
  const [emailSaving, setEmailSaving] = useState(false);

  const [autoReminderEnabled, setAutoReminderEnabled] = useState(true);
  const [paymentReminderEnabled, setPaymentReminderEnabled] = useState(true);
  const [autoReminderLeadDays, setAutoReminderLeadDays] = useState("2");
  const [googleReviewLink, setGoogleReviewLink] = useState("");
  const [reviewLinkSaving, setReviewLinkSaving] = useState(false);
  const [reminderSaving, setReminderSaving] = useState(false);

  const [awaitingQuoteDays, setAwaitingQuoteDays] = useState("2");
  const [subPayoutPercent, setSubPayoutPercent] = useState("61");
  const [overdueInvoiceDays, setOverdueInvoiceDays] = useState("14");
  const [thresholdSaving, setThresholdSaving] = useState(false);

  const [glDocName, setGlDocName] = useState<string | null>(null);
  const [glDocPath, setGlDocPath] = useState<string | null>(null);
  const [wcDocName, setWcDocName] = useState<string | null>(null);
  const [wcDocPath, setWcDocPath] = useState<string | null>(null);
  const [glUploading, setGlUploading] = useState(false);
  const [wcUploading, setWcUploading] = useState(false);

  // Certified payroll — WH-347 Statement of Compliance defaults.
  const [cpCompanyAddress, setCpCompanyAddress] = useState("");
  const [cpFringePaidToFunds, setCpFringePaidToFunds] = useState(false);
  const [cpFringePaidInCash, setCpFringePaidInCash] = useState(false);
  const [cpFringeExceptions, setCpFringeExceptions] = useState("");
  const [cpFringeRemarks, setCpFringeRemarks] = useState("");
  const [cpComplianceLoaded, setCpComplianceLoaded] = useState(false);
  const [cpComplianceSaving, setCpComplianceSaving] = useState(false);
  // Tracks which View/Download action is mid-fetch (keyed `${kind}:${mode}`)
  // so its button can show activity and can't be double-clicked.
  const [docBusy, setDocBusy] = useState<string | null>(null);

  interface RepairOutcome {
    estimateId: number;
    estimateNumber: string;
    leadId: number | null;
    leadCreated: boolean;
    statusFlipped: boolean;
    skippedReason?: string;
  }
  interface RepairSummary {
    dryRun: boolean;
    scanned: number;
    leadsCreated: number;
    statusFlipped: number;
    skipped: number;
    runId?: string | null;
    auditRowsWritten?: number;
  }
  const [repairBusy, setRepairBusy] = useState<"preview" | "apply" | null>(null);
  const [repairError, setRepairError] = useState<string>("");
  const [repairPreview, setRepairPreview] = useState<{
    summary: RepairSummary;
    outcomes: RepairOutcome[];
  } | null>(null);
  const [repairResult, setRepairResult] = useState<{
    summary: RepairSummary;
    outcomes: RepairOutcome[];
  } | null>(null);
  const [repairPreviewedOnce, setRepairPreviewedOnce] = useState(false);

  interface JobRepairOutcome {
    leadId: number;
    rccNumber: string | null;
    name: string;
    clientId: number | null;
    clientCreated: boolean;
    jobId: number | null;
    jobCreated: boolean;
    scheduleEntryCreated: boolean;
    skippedReason?: string;
  }
  interface JobRepairSummary {
    dryRun: boolean;
    scanned: number;
    clientsCreated: number;
    jobsCreated: number;
    scheduleEntriesCreated: number;
    estimatesFlipped?: number;
    skipped: number;
    runId?: string | null;
    auditRowsWritten?: number;
  }
  const [jobRepairBusy, setJobRepairBusy] = useState<"preview" | "apply" | null>(null);
  const [jobRepairError, setJobRepairError] = useState<string>("");
  const [jobRepairPreview, setJobRepairPreview] = useState<{
    summary: JobRepairSummary;
    outcomes: JobRepairOutcome[];
  } | null>(null);
  const [jobRepairResult, setJobRepairResult] = useState<{
    summary: JobRepairSummary;
    outcomes: JobRepairOutcome[];
  } | null>(null);
  const [jobRepairPreviewedOnce, setJobRepairPreviewedOnce] = useState(false);

  interface LinkRepairOutcome {
    leadId: number;
    name: string;
    clientId: number | null;
    estimateId: number | null;
    estimateNumber: string | null;
    linked: boolean;
    skippedReason?: string;
  }
  interface LinkRepairSummary {
    dryRun: boolean;
    scanned: number;
    leadsLinked: number;
    skipped: number;
    runId?: string | null;
    auditRowsWritten?: number;
  }
  const [linkRepairBusy, setLinkRepairBusy] = useState<"preview" | "apply" | null>(null);
  const [linkRepairError, setLinkRepairError] = useState<string>("");
  const [linkRepairPreview, setLinkRepairPreview] = useState<{
    summary: LinkRepairSummary;
    outcomes: LinkRepairOutcome[];
  } | null>(null);
  const [linkRepairResult, setLinkRepairResult] = useState<{
    summary: LinkRepairSummary;
    outcomes: LinkRepairOutcome[];
  } | null>(null);
  const [linkRepairPreviewedOnce, setLinkRepairPreviewedOnce] = useState(false);

  interface SignedRepairOutcome {
    estimateId: number;
    estimateNumber: string | null;
    clientId: number | null;
    tier: string | null;
    movedLeadIds: number[];
    movedCount: number;
    ambiguous: boolean;
    ambiguousCount: number;
  }
  interface SignedRepairSummary {
    dryRun: boolean;
    scanned: number;
    leadsMoved: number;
    ambiguous: number;
    runId?: string | null;
    auditRowsWritten?: number;
  }
  const [signedRepairBusy, setSignedRepairBusy] = useState<"preview" | "apply" | null>(null);
  const [signedRepairError, setSignedRepairError] = useState<string>("");
  const [signedRepairPreview, setSignedRepairPreview] = useState<{
    summary: SignedRepairSummary;
    outcomes: SignedRepairOutcome[];
  } | null>(null);
  const [signedRepairResult, setSignedRepairResult] = useState<{
    summary: SignedRepairSummary;
    outcomes: SignedRepairOutcome[];
  } | null>(null);
  const [signedRepairPreviewedOnce, setSignedRepairPreviewedOnce] = useState(false);

  interface BlankQuoteCandidate {
    estimateId: number;
    estimateNumber: string;
    clientId: number | null;
    clientName: string;
    status: string;
    total: string;
    createdAt: string | null;
  }
  interface BlankDeleteOutcome {
    estimateId: number;
    estimateNumber: string | null;
    deleted: boolean;
    skippedReason?: string;
  }
  const [blankBusy, setBlankBusy] = useState<"find" | "delete" | null>(null);
  const [blankError, setBlankError] = useState<string>("");
  const [blankCandidates, setBlankCandidates] = useState<BlankQuoteCandidate[] | null>(null);
  const [blankSelected, setBlankSelected] = useState<Set<number>>(new Set());

  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [logoVersion, setLogoVersion] = useState<number>(0);
  const [logoUploading, setLogoUploading] = useState(false);
  const logoFileInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingLogoFile, setPendingLogoFile] = useState<File | null>(null);
  const [cropOpen, setCropOpen] = useState(false);

  interface PendingInvite {
    id: number;
    email: string;
    name: string | null;
    invitedByEmail: string | null;
    expiresAt: string | null;
    createdAt: string | null;
    expired: boolean;
  }
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [inviteSending, setInviteSending] = useState(false);
  const [pendingInvites, setPendingInvites] = useState<PendingInvite[]>([]);
  const [inviteResendingId, setInviteResendingId] = useState<number | null>(null);
  const [inviteCancellingId, setInviteCancellingId] = useState<number | null>(null);

  const [pwCurrent, setPwCurrent] = useState("");
  const [pwNew, setPwNew] = useState("");
  const [pwSaving, setPwSaving] = useState(false);

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwSaving(true);
    try {
      await apiSend("/auth/change-password", "POST", {
        currentPassword: pwCurrent,
        newPassword: pwNew,
      });
      toast({ title: t("settings.password.changed") });
      setPwCurrent("");
      setPwNew("");
    } catch (err: unknown) {
      toast({
        title: t("settings.password.changeFailed"),
        description: err instanceof Error ? err.message : t("settings.unknownError"),
        variant: "destructive",
      });
    } finally {
      setPwSaving(false);
    }
  };

  const fetchInvites = async () => {
    try {
      setPendingInvites(await apiGet<PendingInvite[]>("/auth/invites"));
    } catch {}
  };
  useEffect(() => { fetchInvites(); }, []);

  const handleSendInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setInviteSending(true);
    try {
      await apiSend("/auth/invites", "POST", {
        email: inviteEmail.trim(),
        name: inviteName.trim() || undefined,
      });
      toast({ title: t("settings.invite.sent"), description: t("settings.invite.sentDesc", { email: inviteEmail.trim() }) });
      setInviteEmail("");
      setInviteName("");
      fetchInvites();
    } catch (err: unknown) {
      toast({
        title: t("settings.invite.sendFailed"),
        description: err instanceof Error ? err.message : t("settings.unknownError"),
        variant: "destructive",
      });
    } finally {
      setInviteSending(false);
    }
  };

  const handleResendInvite = async (invite: PendingInvite) => {
    setInviteResendingId(invite.id);
    try {
      await apiSend(`/auth/invites/${invite.id}/resend`, "POST", {});
      toast({ title: t("settings.invite.resent"), description: t("settings.invite.sentDesc", { email: invite.email }) });
      fetchInvites();
    } catch (err: unknown) {
      toast({
        title: t("settings.invite.sendFailed"),
        description: err instanceof Error ? err.message : t("settings.unknownError"),
        variant: "destructive",
      });
    } finally {
      setInviteResendingId(null);
    }
  };

  const handleCancelInvite = async (invite: PendingInvite) => {
    setInviteCancellingId(invite.id);
    try {
      await apiSend(`/auth/invites/${invite.id}`, "DELETE", {});
      toast({ title: t("settings.invite.cancelled"), description: t("settings.invite.cancelledDesc", { email: invite.email }) });
      fetchInvites();
    } catch (err: unknown) {
      toast({
        title: t("settings.invite.cancelFailed"),
        description: err instanceof Error ? err.message : t("settings.unknownError"),
        variant: "destructive",
      });
    } finally {
      setInviteCancellingId(null);
    }
  };

  const fetchCurrentCompany = async () => {
    try {
      const res = await fetch(`${BASE}/api/companies/current`, { credentials: "include" });
      if (res.ok) {
        const data = await res.json();
        setCompanyEmail(data.email ?? "");
        setEmailDisplayName(data.emailDisplayName ?? "");
        setCompanyPhone(data.phone ?? "");
        setCompanyWebsite(data.website ?? "");
        setGlDocName(data.generalLiabilityDocName ?? null);
        setGlDocPath(data.generalLiabilityDocPath ?? null);
        setWcDocName(data.workersCompDocName ?? null);
        setWcDocPath(data.workersCompDocPath ?? null);
        setLogoUrl(data.logoUrl ?? null);
        setAutoReminderEnabled(data.autoJobReminderEnabled ?? true);
        setAutoReminderLeadDays(String(data.autoJobReminderLeadDays ?? 2));
        setPaymentReminderEnabled(data.paymentReminderEmailEnabled ?? true);
        setGoogleReviewLink(data.googleReviewLink ?? "");
        setAwaitingQuoteDays(String(data.awaitingQuoteDays ?? 2));
        setSubPayoutPercent(String(data.subPayoutPercent ?? 61));
        setOverdueInvoiceDays(String(data.overdueInvoiceDays ?? 14));
      }
    } catch {}
    finally { setEmailLoaded(true); }
  };

  const ALLOWED_INSURANCE_TYPES = new Set([
    "application/pdf",
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "text/plain",
  ]);
  const MAX_INSURANCE_BYTES = 25 * 1024 * 1024;

  const uploadInsuranceDoc = async (
    docKind: "general-liability" | "workers-comp",
    file: File,
  ) => {
    const setBusy = docKind === "general-liability" ? setGlUploading : setWcUploading;
    if (file.size > MAX_INSURANCE_BYTES) {
      toast({ title: t("settings.insurance.tooLargeTitle"), description: t("settings.insurance.tooLargeDesc"), variant: "destructive" });
      return;
    }
    if (file.type && !ALLOWED_INSURANCE_TYPES.has(file.type)) {
      toast({ title: t("settings.insurance.unsupportedTitle"), description: t("settings.insurance.unsupportedDesc"), variant: "destructive" });
      return;
    }
    setBusy(true);
    try {
      const urlRes = await fetch(`${BASE}/api/storage/uploads/request-url`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ name: file.name, size: file.size, contentType: file.type }),
      });
      const urlData = await urlRes.json();
      if (!urlRes.ok) throw new Error(urlData.error || t("settings.insurance.startUploadFailed"));

      const putRes = await fetch(urlData.uploadURL, {
        method: "PUT",
        headers: file.type ? { "Content-Type": file.type } : undefined,
        body: file,
      });
      if (!putRes.ok) throw new Error(t("settings.insurance.uploadFailed"));

      const patchBody = docKind === "general-liability"
        ? { generalLiabilityDocPath: urlData.objectPath, generalLiabilityDocName: file.name }
        : { workersCompDocPath: urlData.objectPath, workersCompDocName: file.name };
      const patchRes = await fetch(`${BASE}/api/companies/current`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(patchBody),
      });
      const patchData = await patchRes.json();
      if (!patchRes.ok) throw new Error(patchData.error || t("settings.insurance.saveFailed"));

      setGlDocName(patchData.generalLiabilityDocName ?? null);
      setGlDocPath(patchData.generalLiabilityDocPath ?? null);
      setWcDocName(patchData.workersCompDocName ?? null);
      setWcDocPath(patchData.workersCompDocPath ?? null);
      toast({ title: docKind === "general-liability" ? t("settings.insurance.glUploaded") : t("settings.insurance.wcUploaded") });
    } catch (err: unknown) {
      toast({
        title: t("settings.insurance.uploadFailedTitle"),
        description: err instanceof Error ? err.message : t("settings.unknownError"),
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  const removeInsuranceDoc = async (docKind: "general-liability" | "workers-comp") => {
    const setBusy = docKind === "general-liability" ? setGlUploading : setWcUploading;
    setBusy(true);
    try {
      const patchBody = docKind === "general-liability"
        ? { generalLiabilityDocPath: null, generalLiabilityDocName: null }
        : { workersCompDocPath: null, workersCompDocName: null };
      const res = await fetch(`${BASE}/api/companies/current`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(patchBody),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("settings.insurance.removeFailed"));
      setGlDocName(data.generalLiabilityDocName ?? null);
      setGlDocPath(data.generalLiabilityDocPath ?? null);
      setWcDocName(data.workersCompDocName ?? null);
      setWcDocPath(data.workersCompDocPath ?? null);
      toast({ title: t("settings.insurance.removed") });
    } catch (err: unknown) {
      toast({
        title: t("settings.insurance.removeFailedTitle"),
        description: err instanceof Error ? err.message : t("settings.unknownError"),
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  // View/Download an insurance doc, but probe it first so a file that's
  // gone missing in storage surfaces as an in-app toast (matching the
  // API's wording) instead of only showing up in the new tab.
  const openInsuranceDocAction = async (
    docKind: "general-liability" | "workers-comp",
    opts: { download?: boolean } = {},
  ) => {
    const fileName = docKind === "general-liability" ? glDocName : wcDocName;
    const key = `${docKind}:${opts.download ? "download" : "view"}`;
    setDocBusy(key);
    try {
      const url =
        `${BASE}/api/companies/current/insurance-document/${docKind}` +
        (opts.download ? "?download=1" : "");
      const result = await openServerDoc({
        url,
        download: opts.download,
        fileName,
        fetchInit: { credentials: "include" },
      });
      if (!result.ok) {
        toast({
          title: t("settings.insurance.unavailableTitle"),
          description: result.message || t("settings.insurance.unavailable"),
          variant: "destructive",
        });
      }
    } finally {
      setDocBusy(null);
    }
  };

  const LOGO_ALLOWED = ["image/png", "image/jpeg", "image/jpg", "image/svg+xml", "image/webp"];
  const LOGO_MAX_BYTES = 5 * 1024 * 1024;

  const handleLogoFilePicked = (file: File) => {
    if (!LOGO_ALLOWED.includes(file.type)) {
      toast({
        title: t("settings.logo.unsupportedTitle"),
        description: t("settings.logo.unsupportedDesc"),
        variant: "destructive",
      });
      return;
    }
    if (file.size > LOGO_MAX_BYTES) {
      toast({
        title: t("settings.logo.tooLargeTitle"),
        description: t("settings.logo.tooLargeDesc"),
        variant: "destructive",
      });
      return;
    }
    // SVGs are vector and look fine at any size — skip the crop step.
    if (file.type === "image/svg+xml") {
      uploadLogoBlob(file, file.name, file.type);
      return;
    }
    setPendingLogoFile(file);
    setCropOpen(true);
  };

  const uploadLogoBlob = async (blob: Blob, fileName: string, contentType: string) => {
    setLogoUploading(true);
    try {
      const presignRes = await fetch(`${BASE}/api/storage/uploads/request-url`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ name: fileName, size: blob.size, contentType }),
      });
      const presign = await presignRes.json();
      if (!presignRes.ok) throw new Error(presign.error || t("settings.logo.startUploadFailed"));

      const putRes = await fetch(presign.uploadURL, {
        method: "PUT",
        headers: { "Content-Type": contentType || "application/octet-stream" },
        body: blob,
      });
      if (!putRes.ok) throw new Error(t("settings.logo.uploadFailed"));

      const saveRes = await fetch(`${BASE}/api/auth/companies/current/logo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ objectPath: presign.objectPath, contentType, size: blob.size }),
      });
      const saved = await saveRes.json();
      if (!saveRes.ok) throw new Error(saved.error || t("settings.logo.saveFailed"));

      setLogoUrl(saved.logoUrl ?? null);
      setLogoVersion(Date.now());
      setCropOpen(false);
      setPendingLogoFile(null);
      toast({ title: t("settings.logo.updated") });
    } catch (err: unknown) {
      toast({
        title: t("settings.logo.uploadFailedTitle"),
        description: err instanceof Error ? err.message : t("settings.unknownError"),
        variant: "destructive",
      });
    } finally {
      setLogoUploading(false);
      if (logoFileInputRef.current) logoFileInputRef.current.value = "";
    }
  };

  const handleLogoRemove = async () => {
    setLogoUploading(true);
    try {
      const res = await fetch(`${BASE}/api/auth/companies/current/logo`, {
        method: "DELETE",
        credentials: "include",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("settings.logo.removeFailed"));
      setLogoUrl(null);
      setLogoVersion(Date.now());
      toast({ title: t("settings.logo.removed"), description: t("settings.logo.removedDesc") });
    } catch (err: unknown) {
      toast({
        title: t("settings.logo.removeFailed"),
        description: err instanceof Error ? err.message : t("settings.unknownError"),
        variant: "destructive",
      });
    } finally {
      setLogoUploading(false);
    }
  };

  const handleSaveEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setEmailSaving(true);
    try {
      const res = await fetch(`${BASE}/api/companies/current`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          email: companyEmail.trim() || null,
          emailDisplayName: emailDisplayName.trim() || null,
          phone: companyPhone.trim() || null,
          website: companyWebsite.trim() || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("settings.email.saveFailed"));
      setCompanyEmail(data.email ?? "");
      setEmailDisplayName(data.emailDisplayName ?? "");
      setCompanyPhone(data.phone ?? "");
      setCompanyWebsite(data.website ?? "");
      toast({ title: t("settings.email.saved") });
    } catch (err: unknown) {
      toast({
        title: t("settings.email.saveFailedTitle"),
        description: err instanceof Error ? err.message : t("settings.unknownError"),
        variant: "destructive",
      });
    } finally {
      setEmailSaving(false);
    }
  };

  const handleSaveReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    const days = Number(autoReminderLeadDays);
    if (autoReminderEnabled && (!Number.isInteger(days) || days < 1 || days > 30)) {
      toast({
        title: t("settings.autoReminder.invalidDaysTitle"),
        description: t("settings.autoReminder.invalidDaysDesc"),
        variant: "destructive",
      });
      return;
    }
    setReminderSaving(true);
    try {
      const body: { autoJobReminderEnabled: boolean; paymentReminderEmailEnabled: boolean; autoJobReminderLeadDays?: number } = {
        autoJobReminderEnabled: autoReminderEnabled,
        paymentReminderEmailEnabled: paymentReminderEnabled,
      };
      if (Number.isInteger(days) && days >= 1 && days <= 30) {
        body.autoJobReminderLeadDays = days;
      }
      const res = await fetch(`${BASE}/api/companies/current`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("settings.autoReminder.saveFailed"));
      setAutoReminderEnabled(data.autoJobReminderEnabled ?? true);
      setAutoReminderLeadDays(String(data.autoJobReminderLeadDays ?? 2));
      setPaymentReminderEnabled(data.paymentReminderEmailEnabled ?? true);
      toast({ title: t("settings.autoReminder.saved") });
    } catch (err: unknown) {
      toast({
        title: t("settings.autoReminder.saveFailedTitle"),
        description: err instanceof Error ? err.message : t("settings.unknownError"),
        variant: "destructive",
      });
    } finally {
      setReminderSaving(false);
    }
  };

  const handleSaveThresholds = async (e: React.FormEvent) => {
    e.preventDefault();
    const qDays = Number(awaitingQuoteDays);
    const oDays = Number(overdueInvoiceDays);
    if (!Number.isInteger(qDays) || qDays < 1 || qDays > 60) {
      toast({
        title: t("settings.thresholds.invalidQuoteDaysTitle"),
        description: t("settings.thresholds.invalidQuoteDaysDesc"),
        variant: "destructive",
      });
      return;
    }
    if (!Number.isInteger(oDays) || oDays < 1 || oDays > 180) {
      toast({
        title: t("settings.thresholds.invalidOverdueDaysTitle"),
        description: t("settings.thresholds.invalidOverdueDaysDesc"),
        variant: "destructive",
      });
      return;
    }
    const payPct = Number(subPayoutPercent);
    if (!Number.isInteger(payPct) || payPct < 0 || payPct > 100) {
      toast({
        title: t("settings.thresholds.invalidPayoutPercentTitle"),
        description: t("settings.thresholds.invalidPayoutPercentDesc"),
        variant: "destructive",
      });
      return;
    }
    setThresholdSaving(true);
    try {
      const data = await updateCurrentCompanyEmailIdentity({
        awaitingQuoteDays: qDays,
        overdueInvoiceDays: oDays,
        subPayoutPercent: payPct,
      });
      setSubPayoutPercent(String(data.subPayoutPercent ?? 61));
      setAwaitingQuoteDays(String(data.awaitingQuoteDays ?? 2));
      setOverdueInvoiceDays(String(data.overdueInvoiceDays ?? 14));
      toast({ title: t("settings.thresholds.saved") });
    } catch (err: unknown) {
      toast({
        title: t("settings.thresholds.saveFailedTitle"),
        description: err instanceof Error ? err.message : t("settings.unknownError"),
        variant: "destructive",
      });
    } finally {
      setThresholdSaving(false);
    }
  };

  const handleSaveReviewLink = async (e: React.FormEvent) => {
    e.preventDefault();
    const link = googleReviewLink.trim();
    if (link && !/^https?:\/\//i.test(link)) {
      toast({
        title: t("settings.reviewLink.invalidTitle"),
        description: t("settings.reviewLink.invalidDesc"),
        variant: "destructive",
      });
      return;
    }
    setReviewLinkSaving(true);
    try {
      const res = await fetch(`${BASE}/api/companies/current`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ googleReviewLink: link }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("settings.reviewLink.saveFailed"));
      setGoogleReviewLink(data.googleReviewLink ?? "");
      toast({ title: t("settings.reviewLink.saved") });
    } catch (err: unknown) {
      toast({
        title: t("settings.reviewLink.saveFailedTitle"),
        description: err instanceof Error ? err.message : t("settings.unknownError"),
        variant: "destructive",
      });
    } finally {
      setReviewLinkSaving(false);
    }
  };

  const runRepair = async (mode: "preview" | "apply") => {
    setRepairBusy(mode);
    setRepairError("");
    if (mode === "preview") {
      setRepairPreview(null);
      setRepairResult(null);
    } else {
      setRepairResult(null);
    }
    try {
      const url = `${BASE}/api/admin/backfill-orphan-customer-request-leads${
        mode === "preview" ? "?dryRun=1" : ""
      }`;
      const res = await fetch(url, { method: "POST", credentials: "include" });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || data.message || t("settings.maint.repairFailed"));
      }
      if (mode === "preview") {
        setRepairPreview(data);
        setRepairPreviewedOnce(true);
      } else {
        setRepairResult(data);
        setRepairPreview(null);
        const runId: string | null | undefined = data.summary?.runId;
        toast({
          title: t("settings.maint.repairComplete"),
          description: (
            <div className="space-y-1">
              <p>
                {t("settings.maint.q.toast", {
                  leads: data.summary.leadsCreated,
                  quotes: data.summary.statusFlipped,
                })}
              </p>
              {runId ? (
                <Link
                  href={`/audit-log?q=${encodeURIComponent(`orphan-repair run ${runId}`)}`}
                  className="text-primary underline underline-offset-2"
                >
                  {t("settings.maint.viewAuditLog")}
                </Link>
              ) : null}
            </div>
          ),
        });
      }
    } catch (err: unknown) {
      setRepairError(err instanceof Error ? err.message : t("settings.maint.repairFailed"));
    } finally {
      setRepairBusy(null);
    }
  };

  const runJobRepair = async (mode: "preview" | "apply") => {
    setJobRepairBusy(mode);
    setJobRepairError("");
    if (mode === "preview") {
      setJobRepairPreview(null);
      setJobRepairResult(null);
    } else {
      setJobRepairResult(null);
    }
    try {
      const url = `${BASE}/api/admin/backfill-orphan-scheduled-leads${
        mode === "preview" ? "?dryRun=1" : ""
      }`;
      const res = await fetch(url, { method: "POST", credentials: "include" });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || data.message || t("settings.maint.repairFailed"));
      }
      if (mode === "preview") {
        setJobRepairPreview(data);
        setJobRepairPreviewedOnce(true);
      } else {
        setJobRepairResult(data);
        setJobRepairPreview(null);
        const runId: string | null | undefined = data.summary?.runId;
        toast({
          title: t("settings.maint.repairComplete"),
          description: (
            <div className="space-y-1">
              <p>
                {t("settings.maint.j.toast", {
                  clients: data.summary.clientsCreated,
                  jobs: data.summary.jobsCreated,
                  schedule: data.summary.scheduleEntriesCreated,
                })}
              </p>
              {runId ? (
                <Link
                  href={`/audit-log?q=${encodeURIComponent(`orphan-repair run ${runId}`)}`}
                  className="text-primary underline underline-offset-2"
                >
                  {t("settings.maint.viewAuditLog")}
                </Link>
              ) : null}
            </div>
          ),
        });
      }
    } catch (err: unknown) {
      setJobRepairError(err instanceof Error ? err.message : t("settings.maint.repairFailed"));
    } finally {
      setJobRepairBusy(null);
    }
  };

  const runLinkRepair = async (mode: "preview" | "apply") => {
    setLinkRepairBusy(mode);
    setLinkRepairError("");
    if (mode === "preview") {
      setLinkRepairPreview(null);
      setLinkRepairResult(null);
    } else {
      setLinkRepairResult(null);
    }
    try {
      const url = `${BASE}/api/admin/backfill-unlinked-new-leads${
        mode === "preview" ? "?dryRun=1" : ""
      }`;
      const res = await fetch(url, { method: "POST", credentials: "include" });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || data.message || t("settings.maint.repairFailed"));
      }
      if (mode === "preview") {
        setLinkRepairPreview(data);
        setLinkRepairPreviewedOnce(true);
      } else {
        setLinkRepairResult(data);
        setLinkRepairPreview(null);
        const runId: string | null | undefined = data.summary?.runId;
        toast({
          title: t("settings.maint.repairComplete"),
          description: (
            <div className="space-y-1">
              <p>{t("settings.maint.l.toast", { n: data.summary.leadsLinked })}</p>
              {runId ? (
                <Link
                  href={`/audit-log?q=${encodeURIComponent(`orphan-repair run ${runId}`)}`}
                  className="text-primary underline underline-offset-2"
                >
                  {t("settings.maint.viewAuditLog")}
                </Link>
              ) : null}
            </div>
          ),
        });
      }
    } catch (err: unknown) {
      setLinkRepairError(err instanceof Error ? err.message : t("settings.maint.repairFailed"));
    } finally {
      setLinkRepairBusy(null);
    }
  };

  const runSignedRepair = async (mode: "preview" | "apply") => {
    setSignedRepairBusy(mode);
    setSignedRepairError("");
    if (mode === "preview") {
      setSignedRepairPreview(null);
      setSignedRepairResult(null);
    } else {
      setSignedRepairResult(null);
    }
    try {
      const url = `${BASE}/api/admin/backfill-inapp-signed-stuck-leads${
        mode === "preview" ? "?dryRun=1" : ""
      }`;
      const res = await fetch(url, { method: "POST", credentials: "include" });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || data.message || t("settings.maint.repairFailed"));
      }
      if (mode === "preview") {
        setSignedRepairPreview(data);
        setSignedRepairPreviewedOnce(true);
      } else {
        setSignedRepairResult(data);
        setSignedRepairPreview(null);
        const runId: string | null | undefined = data.summary?.runId;
        toast({
          title: t("settings.maint.repairComplete"),
          description: (
            <div className="space-y-1">
              <p>{t("settings.maint.s.toast", { n: data.summary.leadsMoved })}</p>
              {runId ? (
                <Link
                  href={`/audit-log?q=${encodeURIComponent(`orphan-repair run ${runId}`)}`}
                  className="text-primary underline underline-offset-2"
                >
                  {t("settings.maint.viewAuditLog")}
                </Link>
              ) : null}
            </div>
          ),
        });
      }
    } catch (err: unknown) {
      setSignedRepairError(err instanceof Error ? err.message : t("settings.maint.repairFailed"));
    } finally {
      setSignedRepairBusy(null);
    }
  };

  const findBlankQuotes = async () => {
    setBlankBusy("find");
    setBlankError("");
    setBlankCandidates(null);
    setBlankSelected(new Set());
    try {
      const res = await fetch(`${BASE}/api/admin/find-blank-quotes`, {
        method: "POST",
        credentials: "include",
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || data.message || t("settings.maint.blank.searchFailed"));
      }
      setBlankCandidates(data.candidates ?? []);
      // Start with nothing selected: deletion is destructive, so the
      // admin must explicitly check the quotes they want to remove
      // before the Delete button enables.
      setBlankSelected(new Set());
    } catch (err: unknown) {
      setBlankError(err instanceof Error ? err.message : t("settings.maint.blank.searchFailed"));
    } finally {
      setBlankBusy(null);
    }
  };

  const deleteBlankQuotes = async () => {
    const ids = Array.from(blankSelected);
    if (ids.length === 0) return;
    setBlankBusy("delete");
    setBlankError("");
    try {
      const res = await fetch(`${BASE}/api/admin/delete-blank-quotes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ estimateIds: ids }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || data.message || t("settings.maint.blank.deleteFailed"));
      }
      const runId: string | null | undefined = data.summary?.runId;
      toast({
        title: t("settings.maint.blank.removed"),
        description: (
          <div className="space-y-1">
            <p>
              {data.summary.skipped
                ? t("settings.maint.blank.toastDeletedSkipped", {
                    n: data.summary.deleted,
                    skipped: data.summary.skipped,
                  })
                : t("settings.maint.blank.toastDeletedDot", { n: data.summary.deleted })}
            </p>
            {runId ? (
              <Link
                href={`/audit-log?q=${encodeURIComponent(`orphan-repair run ${runId}`)}`}
                className="text-primary underline underline-offset-2"
              >
                {t("settings.maint.viewAuditLog")}
              </Link>
            ) : null}
          </div>
        ),
      });
      await findBlankQuotes();
    } catch (err: unknown) {
      setBlankError(err instanceof Error ? err.message : t("settings.maint.blank.deleteFailed"));
      setBlankBusy(null);
    }
  };

  const fetchCompanies = async () => {
    try {
      const res = await fetch(`${BASE}/api/auth/companies`, { credentials: "include" });
      if (res.ok) {
        const data = await res.json();
        setCompanies(data);
      }
    } catch {}
  };

  useEffect(() => {
    fetchCompanies();
    fetchCurrentCompany();
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await apiGet<{
          address?: string | null;
          cpFringePaidToFunds?: boolean;
          cpFringePaidInCash?: boolean;
          cpFringeExceptions?: string | null;
          cpFringeRemarks?: string | null;
        }>("/certified-payroll/company-settings");
        if (cancelled) return;
        setCpCompanyAddress(data.address ?? "");
        setCpFringePaidToFunds(Boolean(data.cpFringePaidToFunds));
        setCpFringePaidInCash(Boolean(data.cpFringePaidInCash));
        setCpFringeExceptions(data.cpFringeExceptions ?? "");
        setCpFringeRemarks(data.cpFringeRemarks ?? "");
        setCpComplianceLoaded(true);
      } catch {
        if (!cancelled) toast({ title: t("certifiedPayroll.company.loadFailed"), variant: "destructive" });
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const handleSaveCompliance = async (e: React.FormEvent) => {
    e.preventDefault();
    setCpComplianceSaving(true);
    try {
      await apiSend("/certified-payroll/company-settings", "PUT", {
        address: cpCompanyAddress,
        cpFringePaidToFunds,
        cpFringePaidInCash,
        cpFringeExceptions,
        cpFringeRemarks,
      });
      toast({ title: t("certifiedPayroll.company.saved") });
    } catch (err) {
      toast({
        title: t("certifiedPayroll.company.saveFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setCpComplianceSaving(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setSuccess("");
    setLoading(true);

    try {
      const res = await fetch(`${BASE}/api/auth/companies`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ name, adminEmail, adminPassword }),
      });

      const data = await readJsonSafe(res);
      if (!res.ok || !data) {
        throw new Error(errorMessageFrom(data) || t("settings.create.failed"));
      }

      setSuccess(t("settings.create.success", { name: String(data.name ?? name) }));
      setName("");
      setAdminEmail("");
      setAdminPassword("");
      setShowCreate(false);
      fetchCompanies();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t("settings.create.failed"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-8">
      <div>
        <Link href="/clients">
          <Button variant="outline" size="sm" className="mb-4">
            <Users className="h-4 w-4 mr-2" />
            {t("nav.customers")}
          </Button>
        </Link>
        <h1 className="text-3xl font-bold tracking-tight">{t("settings.title")}</h1>
        <p className="text-muted-foreground mt-1">{t("settings.subtitle")}</p>
      </div>

      <div className="rounded-xl border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <Building2 className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{t("settings.currentCompany.title")}</h2>
        </div>
        <p className="text-foreground font-medium text-xl">{companyName || t("settings.currentCompany.unknown")}</p>
      </div>

      <BillingCard />

      {companyId && (() => {
        const intakeUrl = `${window.location.origin}${BASE}/intake/${companyId}`;
        const copyIntake = async () => {
          try {
            await navigator.clipboard.writeText(intakeUrl);
            setIntakeCopied(true);
            setTimeout(() => setIntakeCopied(false), 2000);
          } catch {
            toast({ title: intakeUrl });
          }
        };
        return (
          <div className="rounded-xl border bg-card p-6 space-y-4">
            <div className="flex items-center gap-3">
              <Link2 className="h-5 w-5 text-primary" />
              <h2 className="text-lg font-semibold">{t("settings.intake.title")}</h2>
            </div>
            <p className="text-sm text-muted-foreground">{t("settings.intake.desc")}</p>
            <div className="flex flex-col sm:flex-row gap-2">
              <Input
                readOnly
                value={intakeUrl}
                onFocus={(e) => e.currentTarget.select()}
                className="font-mono text-sm"
                data-testid="input-intake-link"
              />
              <div className="flex gap-2 shrink-0">
                <Button type="button" variant="outline" onClick={copyIntake} data-testid="button-copy-intake-link">
                  {intakeCopied ? (
                    <><Check className="h-4 w-4 mr-2" /> {t("settings.intake.copied")}</>
                  ) : (
                    <><Copy className="h-4 w-4 mr-2" /> {t("settings.intake.copy")}</>
                  )}
                </Button>
                <Button type="button" variant="outline" asChild>
                  <a href={intakeUrl} target="_blank" rel="noopener noreferrer" data-testid="link-open-intake">
                    <ExternalLink className="h-4 w-4 mr-2" /> {t("settings.intake.open")}
                  </a>
                </Button>
              </div>
            </div>
          </div>
        );
      })()}

      <div className="rounded-xl border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <KeyRound className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{t("settings.password.title")}</h2>
        </div>
        <p className="text-sm text-muted-foreground">{t("settings.password.desc")}</p>
        <form onSubmit={handleChangePassword} className="space-y-3 max-w-md">
          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.password.currentLabel")}</label>
            <Input
              type="password"
              value={pwCurrent}
              onChange={(e) => setPwCurrent(e.target.value)}
              required
              autoComplete="current-password"
              disabled={pwSaving}
              data-testid="input-current-password"
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.password.newLabel")}</label>
            <Input
              type="password"
              value={pwNew}
              onChange={(e) => setPwNew(e.target.value)}
              placeholder={t("alogin.passwordMinHint")}
              required
              minLength={8}
              autoComplete="new-password"
              disabled={pwSaving}
              data-testid="input-new-password"
            />
          </div>
          <Button
            type="submit"
            disabled={pwSaving || !pwCurrent || pwNew.length < 8}
            data-testid="button-change-password"
          >
            {pwSaving ? t("settings.password.changing") : t("settings.password.submit")}
          </Button>
        </form>
      </div>

      <div className="rounded-xl border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <UserPlus className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{t("settings.invite.title")}</h2>
        </div>
        <p className="text-sm text-muted-foreground">{t("settings.invite.desc")}</p>
        <form onSubmit={handleSendInvite} className="flex flex-col sm:flex-row gap-2">
          <Input
            type="email"
            required
            placeholder={t("settings.invite.emailPlaceholder")}
            value={inviteEmail}
            onChange={(e) => setInviteEmail(e.target.value)}
            disabled={inviteSending}
            data-testid="input-invite-email"
          />
          <Input
            placeholder={t("settings.invite.namePlaceholder")}
            value={inviteName}
            onChange={(e) => setInviteName(e.target.value)}
            disabled={inviteSending}
            data-testid="input-invite-name"
          />
          <Button type="submit" disabled={inviteSending || !inviteEmail.trim()} className="shrink-0" data-testid="button-send-invite">
            {inviteSending ? t("settings.invite.sending") : t("settings.invite.send")}
          </Button>
        </form>
        {pendingInvites.length > 0 && (
          <div className="space-y-2">
            <p className="text-sm font-medium">{t("settings.invite.pendingTitle")}</p>
            <div className="divide-y rounded-lg border">
              {pendingInvites.map((inv) => (
                <div key={inv.id} className="flex items-center justify-between gap-3 p-3" data-testid={`row-invite-${inv.id}`}>
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">{inv.email}</p>
                    <p className="text-xs text-muted-foreground truncate">
                      {inv.expired
                        ? t("settings.invite.expired")
                        : inv.expiresAt
                          ? t("settings.invite.expiresOn", { date: new Date(inv.expiresAt).toLocaleDateString() })
                          : ""}
                      {inv.name ? ` · ${inv.name}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => handleResendInvite(inv)}
                      disabled={inviteResendingId === inv.id || inviteCancellingId === inv.id}
                      data-testid={`button-resend-invite-${inv.id}`}
                    >
                      {inviteResendingId === inv.id ? t("settings.invite.resending") : t("settings.invite.resend")}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="text-destructive hover:text-destructive"
                      onClick={() => handleCancelInvite(inv)}
                      disabled={inviteCancellingId === inv.id || inviteResendingId === inv.id}
                      data-testid={`button-cancel-invite-${inv.id}`}
                    >
                      {inviteCancellingId === inv.id ? t("settings.invite.cancelling") : t("settings.invite.cancel")}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="rounded-xl border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <Mail className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{t("settings.email.title")}</h2>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("settings.email.desc")}
        </p>

        <form onSubmit={handleSaveEmail} className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.email.addressLabel")}</label>
            <Input
              type="email"
              value={companyEmail}
              onChange={(e) => setCompanyEmail(e.target.value)}
              placeholder={t("settings.email.addressPlaceholder")}
              disabled={!emailLoaded || emailSaving}
            />
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.email.displayNameLabel")}</label>
            <Input
              value={emailDisplayName}
              onChange={(e) => setEmailDisplayName(e.target.value)}
              placeholder={t("settings.email.displayNamePlaceholder")}
              disabled={!emailLoaded || emailSaving}
              maxLength={120}
            />
            <p className="text-xs text-muted-foreground">
              {t("settings.email.displayNameHint")}
            </p>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.email.phoneLabel")}</label>
            <Input
              type="tel"
              value={companyPhone}
              onChange={(e) => setCompanyPhone(e.target.value)}
              placeholder={t("settings.email.phonePlaceholder")}
              disabled={!emailLoaded || emailSaving}
              maxLength={80}
            />
            <p className="text-xs text-muted-foreground">
              {t("settings.email.phoneHint")}
            </p>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.email.websiteLabel")}</label>
            <Input
              type="text"
              value={companyWebsite}
              onChange={(e) => setCompanyWebsite(e.target.value)}
              placeholder={t("settings.email.websitePlaceholder")}
              disabled={!emailLoaded || emailSaving}
              maxLength={255}
            />
            <p className="text-xs text-muted-foreground">
              {t("settings.email.websiteHint")}
            </p>
          </div>

          <Button type="submit" disabled={!emailLoaded || emailSaving}>
            {emailSaving ? t("settings.email.saving") : t("settings.email.save")}
          </Button>
        </form>
      </div>

      <div className="rounded-xl border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <BellRing className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{t("settings.autoReminder.title")}</h2>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("settings.autoReminder.desc")}
        </p>

        <form onSubmit={handleSaveReminder} className="space-y-4">
          <div className="flex items-center justify-between gap-4 rounded-lg border p-4">
            <div className="space-y-0.5">
              <p className="text-sm font-medium">{t("settings.autoReminder.toggleLabel")}</p>
              <p className="text-xs text-muted-foreground">
                {autoReminderEnabled
                  ? t("settings.autoReminder.toggleOnHint")
                  : t("settings.autoReminder.toggleOffHint")}
              </p>
            </div>
            <Switch
              checked={autoReminderEnabled}
              onCheckedChange={setAutoReminderEnabled}
              disabled={!emailLoaded || reminderSaving}
              data-testid="switch-auto-job-reminder"
            />
          </div>

          <div className="flex items-center justify-between gap-4 rounded-lg border p-4">
            <div className="space-y-0.5">
              <p className="text-sm font-medium">{t("settings.paymentReminder.toggleLabel")}</p>
              <p className="text-xs text-muted-foreground">
                {paymentReminderEnabled
                  ? t("settings.paymentReminder.toggleOnHint")
                  : t("settings.paymentReminder.toggleOffHint")}
              </p>
            </div>
            <Switch
              checked={paymentReminderEnabled}
              onCheckedChange={setPaymentReminderEnabled}
              disabled={!emailLoaded || reminderSaving}
              data-testid="switch-payment-reminder-email"
            />
          </div>

          {autoReminderEnabled && (
            <div className="space-y-2">
              <label className="text-sm font-medium">{t("settings.autoReminder.leadDaysLabel")}</label>
              <Input
                type="number"
                min={1}
                max={30}
                step={1}
                value={autoReminderLeadDays}
                onChange={(e) => setAutoReminderLeadDays(e.target.value)}
                disabled={!emailLoaded || reminderSaving}
                className="max-w-[8rem]"
                data-testid="input-auto-job-reminder-lead-days"
              />
              <p className="text-xs text-muted-foreground">
                {t("settings.autoReminder.leadDaysHint")}
              </p>
            </div>
          )}

          <Button type="submit" disabled={!emailLoaded || reminderSaving} data-testid="button-save-auto-job-reminder">
            {reminderSaving ? t("settings.autoReminder.saving") : t("settings.autoReminder.save")}
          </Button>
        </form>
      </div>

      <div className="rounded-xl border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <Wrench className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{t("settings.thresholds.title")}</h2>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("settings.thresholds.desc")}
        </p>

        <form onSubmit={handleSaveThresholds} className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.thresholds.quoteDaysLabel")}</label>
            <Input
              type="number"
              min={1}
              max={60}
              step={1}
              value={awaitingQuoteDays}
              onChange={(e) => setAwaitingQuoteDays(e.target.value)}
              disabled={!emailLoaded || thresholdSaving}
              className="max-w-[8rem]"
              data-testid="input-awaiting-quote-days"
            />
            <p className="text-xs text-muted-foreground">
              {t("settings.thresholds.quoteDaysHint")}
            </p>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.thresholds.overdueInvoiceDaysLabel")}</label>
            <Input
              type="number"
              min={1}
              max={180}
              step={1}
              value={overdueInvoiceDays}
              onChange={(e) => setOverdueInvoiceDays(e.target.value)}
              disabled={!emailLoaded || thresholdSaving}
              className="max-w-[8rem]"
              data-testid="input-overdue-invoice-days"
            />
            <p className="text-xs text-muted-foreground">
              {t("settings.thresholds.overdueInvoiceDaysHint")}
            </p>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.thresholds.payoutPercentLabel")}</label>
            <Input
              type="number"
              min={0}
              max={100}
              step={1}
              value={subPayoutPercent}
              onChange={(e) => setSubPayoutPercent(e.target.value)}
              disabled={!emailLoaded || thresholdSaving}
              className="max-w-[8rem]"
              data-testid="input-sub-payout-percent"
            />
            <p className="text-xs text-muted-foreground">
              {t("settings.thresholds.payoutPercentHint")}
            </p>
          </div>

          <Button type="submit" disabled={!emailLoaded || thresholdSaving} data-testid="button-save-thresholds">
            {thresholdSaving ? t("settings.thresholds.saving") : t("settings.thresholds.save")}
          </Button>
        </form>
      </div>

      <PricingCard />

      <div className="rounded-xl border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <ExternalLink className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{t("settings.reviewLink.title")}</h2>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("settings.reviewLink.desc")}
        </p>

        <form onSubmit={handleSaveReviewLink} className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">{t("settings.reviewLink.label")}</label>
            <Input
              type="url"
              value={googleReviewLink}
              onChange={(e) => setGoogleReviewLink(e.target.value)}
              placeholder="https://g.page/r/.../review"
              disabled={!emailLoaded || reviewLinkSaving}
              maxLength={500}
              data-testid="input-google-review-link"
            />
            <p className="text-xs text-muted-foreground">
              {t("settings.reviewLink.hint")}
            </p>
          </div>

          <Button type="submit" disabled={!emailLoaded || reviewLinkSaving} data-testid="button-save-google-review-link">
            {reviewLinkSaving ? t("settings.reviewLink.saving") : t("settings.reviewLink.save")}
          </Button>
        </form>
      </div>

      <div className="rounded-xl border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <ImageIcon className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{t("settings.logo.title")}</h2>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("settings.logo.desc")}
        </p>

        <div className="flex items-center gap-4">
          <div className="h-20 w-20 rounded-lg border bg-background flex items-center justify-center overflow-hidden">
            <img
              src={companyLogoUrl(companyId, logoVersion || undefined)}
              alt={t("settings.logo.alt")}
              className="max-h-full max-w-full object-contain"
            />
          </div>
          <div className="text-sm">
            {logoUrl ? (
              <span className="text-foreground/80">{t("settings.logo.customInUse")}</span>
            ) : (
              <span className="text-muted-foreground">{t("settings.logo.usingDefault")}</span>
            )}
          </div>
        </div>

        <input
          ref={logoFileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/svg+xml,image/webp"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) handleLogoFilePicked(file);
            if (logoFileInputRef.current) logoFileInputRef.current.value = "";
          }}
        />

        <LogoCropDialog
          file={pendingLogoFile}
          open={cropOpen}
          busy={logoUploading}
          onCancel={() => { setCropOpen(false); setPendingLogoFile(null); }}
          onConfirm={(blob, name) => uploadLogoBlob(blob, name, blob.type || "image/png")}
        />

        <div className="flex gap-3">
          <Button
            type="button"
            onClick={() => logoFileInputRef.current?.click()}
            disabled={logoUploading}
          >
            <Upload className="h-4 w-4 mr-1" />
            {logoUploading ? t("settings.logo.uploading") : logoUrl ? t("settings.logo.replace") : t("settings.logo.upload")}
          </Button>
          {logoUrl && (
            <Button
              type="button"
              variant="outline"
              onClick={handleLogoRemove}
              disabled={logoUploading}
            >
              <Trash2 className="h-4 w-4 mr-1" />
              {t("settings.remove")}
            </Button>
          )}
        </div>
      </div>

      <div className="rounded-xl border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <FileText className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{t("settings.insurance.title")}</h2>
        </div>
        <p className="text-sm text-muted-foreground">
          {t("settings.insurance.desc")}
        </p>

        {([
          {
            kind: "general-liability" as const,
            label: t("settings.insurance.generalLiability"),
            docName: glDocName,
            docPath: glDocPath,
            busy: glUploading,
          },
          {
            kind: "workers-comp" as const,
            label: t("settings.insurance.workersComp"),
            docName: wcDocName,
            docPath: wcDocPath,
            busy: wcUploading,
          },
        ]).map(({ kind, label, docName, docPath, busy }) => {
          const inputId = `insurance-upload-${kind}`;
          return (
            <div key={kind} className="border rounded-lg p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="font-medium">{label}</p>
                  {docName ? (
                    <p className="text-sm text-muted-foreground mt-0.5 break-all">
                      {t("settings.insurance.onFile", { name: docName })}
                    </p>
                  ) : (
                    <p className="text-sm text-muted-foreground mt-0.5">{t("settings.insurance.noDoc")}</p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  {docPath && (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy || docBusy === `${kind}:view`}
                        onClick={() => openInsuranceDocAction(kind)}
                      >
                        <Eye className="h-4 w-4 mr-1" />
                        {t("settings.insurance.view")}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy || docBusy === `${kind}:download`}
                        onClick={() => openInsuranceDocAction(kind, { download: true })}
                      >
                        <Download className="h-4 w-4 mr-1" />
                        {t("settings.insurance.download")}
                      </Button>
                    </>
                  )}
                  <input
                    id={inputId}
                    type="file"
                    accept=".pdf,.jpg,.jpeg,.png,.gif,.webp,.doc,.docx,.xls,.xlsx,.txt,application/pdf,image/*,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/plain"
                    className="hidden"
                    disabled={busy}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (f) uploadInsuranceDoc(kind, f);
                    }}
                  />
                  <Button
                    type="button"
                    variant={docPath ? "outline" : "default"}
                    size="sm"
                    disabled={busy}
                    onClick={() => document.getElementById(inputId)?.click()}
                  >
                    <Upload className="h-4 w-4 mr-1" />
                    {busy ? t("settings.insurance.uploading") : docPath ? t("settings.replace") : t("btn.upload")}
                  </Button>
                  {docPath && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => removeInsuranceDoc(kind)}
                    >
                      <Trash2 className="h-4 w-4 mr-1" />
                      {t("settings.remove")}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <div className="rounded-xl border bg-card p-6 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <Building2 className="h-5 w-5 text-primary" />
            <h2 className="text-lg font-semibold">{t("settings.companies.title")}</h2>
          </div>
          <Button onClick={() => setShowCreate(!showCreate)} variant="outline" size="sm">
            <Plus className="h-4 w-4 mr-1" />
            {t("settings.companies.add")}
          </Button>
        </div>

        <div className="divide-y">
          {companies.map((c) => (
            <div key={c.id} className="py-3 flex items-center gap-3">
              <div className="h-8 w-8 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold text-sm">
                {c.name[0]}
              </div>
              <span className="font-medium">{c.name}</span>
              {c.name === companyName && (
                <span className="ml-auto text-xs bg-primary/10 text-primary px-2 py-0.5 rounded-full font-medium">{t("settings.companies.current")}</span>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-xl border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <Wrench className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{t("settings.maint.title")}</h2>
        </div>
        <div>
          <p className="font-medium">{t("settings.maint.q.title")}</p>
          <p className="text-sm text-muted-foreground mt-1">
            {t("settings.maint.q.desc")}
          </p>
        </div>

        <div className="flex flex-wrap gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => runRepair("preview")}
            disabled={repairBusy !== null}
          >
            {repairBusy === "preview" ? t("settings.maint.checking") : t("settings.maint.previewRepair")}
          </Button>
          <Button
            type="button"
            onClick={() => runRepair("apply")}
            disabled={
              repairBusy !== null ||
              !repairPreviewedOnce ||
              !repairPreview ||
              repairPreview.summary.leadsCreated === 0
            }
            title={
              !repairPreviewedOnce
                ? t("settings.maint.titlePreviewFirst")
                : !repairPreview
                  ? t("settings.maint.titlePreviewAgain")
                  : repairPreview.summary.leadsCreated === 0
                    ? t("settings.maint.titleNothing")
                    : undefined
            }
          >
            {repairBusy === "apply" ? t("settings.maint.repairing") : t("settings.maint.applyRepair")}
          </Button>
        </div>

        {repairError && (
          <div className="flex items-start gap-3 p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-400 text-sm">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{repairError}</span>
          </div>
        )}

        {(repairPreview || repairResult) && (() => {
          const data = repairResult ?? repairPreview!;
          const isPreview = !repairResult;
          return (
            <div className="rounded-lg border bg-background p-4 space-y-3 text-sm">
              <p className="font-medium">
                {isPreview ? t("settings.maint.previewLabel") : t("settings.maint.repairComplete")}
              </p>
              <ul className="text-muted-foreground space-y-0.5">
                <li>{t("settings.maint.q.scanned", { n: data.summary.scanned })}</li>
                <li>
                  {isPreview
                    ? t("settings.maint.q.leadsPreview", { n: data.summary.leadsCreated })
                    : t("settings.maint.q.leadsDone", { n: data.summary.leadsCreated })}
                </li>
                <li>
                  {isPreview
                    ? t("settings.maint.q.statusPreview", { n: data.summary.statusFlipped })
                    : t("settings.maint.q.statusDone", { n: data.summary.statusFlipped })}
                </li>
                <li>{t("settings.maint.skipped", { n: data.summary.skipped })}</li>
              </ul>
              {data.outcomes.length > 0 && (
                <div className="overflow-x-auto rounded border">
                  <table className="w-full text-xs">
                    <thead className="bg-muted/50 text-muted-foreground">
                      <tr>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.q.colEstimate")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.q.colExistingLead")}</th>
                        <th className="text-left font-medium px-3 py-2">
                          {isPreview ? t("settings.maint.colWouldChange") : t("settings.maint.colChanged")}
                        </th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.colStatus")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.outcomes.map((o) => {
                        const skipped = !!o.skippedReason;
                        const changes: string[] = [];
                        if (o.leadCreated) changes.push(t("settings.maint.q.changeRecreate"));
                        if (o.statusFlipped) changes.push(t("settings.maint.q.changeRestore"));
                        return (
                          <tr
                            key={o.estimateId}
                            className={
                              skipped
                                ? "border-t bg-amber-50/60 dark:bg-amber-950/20 text-amber-900 dark:text-amber-200"
                                : "border-t"
                            }
                          >
                            <td className="px-3 py-2 font-mono">{o.estimateNumber}</td>
                            <td className="px-3 py-2">
                              {o.leadId ? `#${o.leadId}` : <span className="text-muted-foreground">—</span>}
                            </td>
                            <td className="px-3 py-2">
                              {changes.length > 0 ? (
                                changes.join(", ")
                              ) : (
                                <span className="text-muted-foreground">{t("settings.maint.noChanges")}</span>
                              )}
                            </td>
                            <td className="px-3 py-2">
                              {skipped ? (
                                <span className="inline-flex items-center gap-1 rounded bg-amber-200/70 dark:bg-amber-900/60 px-1.5 py-0.5 text-amber-900 dark:text-amber-100 font-medium">
                                  <AlertCircle className="h-3 w-3" />
                                  {t("settings.maint.skippedReason", { reason: o.skippedReason ?? "" })}
                                </span>
                              ) : (
                                <span className="text-muted-foreground">{t("settings.maint.ready")}</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })()}

        <div className="pt-4 border-t">
          <p className="font-medium">{t("settings.maint.j.title")}</p>
          <p className="text-sm text-muted-foreground mt-1">
            {t("settings.maint.j.desc")}
          </p>
        </div>

        <div className="flex flex-wrap gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => runJobRepair("preview")}
            disabled={jobRepairBusy !== null}
          >
            {jobRepairBusy === "preview" ? t("settings.maint.checking") : t("settings.maint.previewRepair")}
          </Button>
          <Button
            type="button"
            onClick={() => runJobRepair("apply")}
            disabled={
              jobRepairBusy !== null ||
              !jobRepairPreviewedOnce ||
              !jobRepairPreview ||
              jobRepairPreview.summary.clientsCreated +
                jobRepairPreview.summary.jobsCreated +
                jobRepairPreview.summary.scheduleEntriesCreated ===
                0
            }
            title={
              !jobRepairPreviewedOnce
                ? t("settings.maint.titlePreviewFirst")
                : !jobRepairPreview
                  ? t("settings.maint.titlePreviewAgain")
                  : jobRepairPreview.summary.clientsCreated +
                        jobRepairPreview.summary.jobsCreated +
                        jobRepairPreview.summary.scheduleEntriesCreated ===
                      0
                    ? t("settings.maint.titleNothing")
                    : undefined
            }
          >
            {jobRepairBusy === "apply" ? t("settings.maint.repairing") : t("settings.maint.applyRepair")}
          </Button>
        </div>

        {jobRepairError && (
          <div className="flex items-start gap-3 p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-400 text-sm">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{jobRepairError}</span>
          </div>
        )}

        {(jobRepairPreview || jobRepairResult) && (() => {
          const data = jobRepairResult ?? jobRepairPreview!;
          const isPreview = !jobRepairResult;
          return (
            <div className="rounded-lg border bg-background p-4 space-y-3 text-sm">
              <p className="font-medium">
                {isPreview ? t("settings.maint.previewLabel") : t("settings.maint.repairComplete")}
              </p>
              <ul className="text-muted-foreground space-y-0.5">
                <li>{t("settings.maint.j.scanned", { n: data.summary.scanned })}</li>
                <li>
                  {isPreview
                    ? t("settings.maint.j.clientsPreview", { n: data.summary.clientsCreated })
                    : t("settings.maint.j.clientsDone", { n: data.summary.clientsCreated })}
                </li>
                <li>
                  {isPreview
                    ? t("settings.maint.j.jobsPreview", { n: data.summary.jobsCreated })
                    : t("settings.maint.j.jobsDone", { n: data.summary.jobsCreated })}
                </li>
                <li>
                  {isPreview
                    ? t("settings.maint.j.schedulePreview", { n: data.summary.scheduleEntriesCreated })
                    : t("settings.maint.j.scheduleDone", { n: data.summary.scheduleEntriesCreated })}
                </li>
                <li>{t("settings.maint.skipped", { n: data.summary.skipped })}</li>
              </ul>
              {data.outcomes.length > 0 && (
                <div className="overflow-x-auto rounded border">
                  <table className="w-full min-w-[640px] text-xs">
                    <thead className="bg-muted/50 text-muted-foreground">
                      <tr>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.j.colRcc")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.colName")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.j.colClient")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.j.colJob")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.j.colSchedule")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.colStatus")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.outcomes.map((o) => {
                        const skipped = !!o.skippedReason;
                        const clientCell = o.clientCreated
                          ? t("settings.maint.j.createNew")
                          : o.clientId
                            ? t("settings.maint.j.useExisting", { id: o.clientId })
                            : "—";
                        const jobCell = o.jobCreated
                          ? t("settings.maint.j.createNew")
                          : o.jobId
                            ? t("settings.maint.j.useExisting", { id: o.jobId })
                            : "—";
                        const scheduleCell = o.scheduleEntryCreated ? t("settings.maint.j.createEntry") : "—";
                        return (
                          <tr
                            key={o.leadId}
                            className={
                              skipped
                                ? "border-t bg-amber-50/60 dark:bg-amber-950/20 text-amber-900 dark:text-amber-200"
                                : "border-t"
                            }
                          >
                            <td className="px-3 py-2 font-mono">
                              {o.rccNumber || `#${o.leadId}`}
                            </td>
                            <td className="px-3 py-2">{o.name}</td>
                            <td className="px-3 py-2">{clientCell}</td>
                            <td className="px-3 py-2">{jobCell}</td>
                            <td className="px-3 py-2">{scheduleCell}</td>
                            <td className="px-3 py-2">
                              {skipped ? (
                                <span className="inline-flex items-center gap-1 rounded bg-amber-200/70 dark:bg-amber-900/60 px-1.5 py-0.5 text-amber-900 dark:text-amber-100 font-medium">
                                  <AlertCircle className="h-3 w-3" />
                                  {t("settings.maint.skippedReason", { reason: o.skippedReason ?? "" })}
                                </span>
                              ) : (
                                <span className="text-muted-foreground">{t("settings.maint.ready")}</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })()}

        <div className="pt-4 border-t">
          <p className="font-medium">{t("settings.maint.l.title")}</p>
          <p className="text-sm text-muted-foreground mt-1">
            {t("settings.maint.l.desc")}
          </p>
        </div>

        <div className="flex flex-wrap gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => runLinkRepair("preview")}
            disabled={linkRepairBusy !== null}
          >
            {linkRepairBusy === "preview" ? t("settings.maint.checking") : t("settings.maint.previewRepair")}
          </Button>
          <Button
            type="button"
            onClick={() => runLinkRepair("apply")}
            disabled={
              linkRepairBusy !== null ||
              !linkRepairPreviewedOnce ||
              !linkRepairPreview ||
              linkRepairPreview.summary.leadsLinked === 0
            }
            title={
              !linkRepairPreviewedOnce
                ? t("settings.maint.titlePreviewFirst")
                : !linkRepairPreview
                  ? t("settings.maint.titlePreviewAgain")
                  : linkRepairPreview.summary.leadsLinked === 0
                    ? t("settings.maint.titleNothing")
                    : undefined
            }
          >
            {linkRepairBusy === "apply" ? t("settings.maint.l.linking") : t("settings.maint.applyRepair")}
          </Button>
        </div>

        {linkRepairError && (
          <div className="flex items-start gap-3 p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-400 text-sm">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{linkRepairError}</span>
          </div>
        )}

        {(linkRepairPreview || linkRepairResult) && (() => {
          const data = linkRepairResult ?? linkRepairPreview!;
          const isPreview = !linkRepairResult;
          return (
            <div className="rounded-lg border bg-background p-4 space-y-3 text-sm">
              <p className="font-medium">
                {isPreview ? t("settings.maint.previewLabel") : t("settings.maint.repairComplete")}
              </p>
              <ul className="text-muted-foreground space-y-0.5">
                <li>{t("settings.maint.l.scanned", { n: data.summary.scanned })}</li>
                <li>
                  {isPreview
                    ? t("settings.maint.l.linkedPreview", { n: data.summary.leadsLinked })
                    : t("settings.maint.l.linkedDone", { n: data.summary.leadsLinked })}
                </li>
                <li>{t("settings.maint.skipped", { n: data.summary.skipped })}</li>
              </ul>
              {data.outcomes.length > 0 && (
                <div className="overflow-x-auto rounded border">
                  <table className="w-full text-xs">
                    <thead className="bg-muted/50 text-muted-foreground">
                      <tr>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.l.colLead")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.colName")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.l.colQuote")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.colStatus")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.outcomes.map((o) => {
                        const skipped = !!o.skippedReason;
                        return (
                          <tr
                            key={o.leadId}
                            className={
                              skipped
                                ? "border-t bg-amber-50/60 dark:bg-amber-950/20 text-amber-900 dark:text-amber-200"
                                : "border-t"
                            }
                          >
                            <td className="px-3 py-2 font-mono">#{o.leadId}</td>
                            <td className="px-3 py-2">{o.name}</td>
                            <td className="px-3 py-2 font-mono">
                              {o.estimateNumber ?? <span className="text-muted-foreground">—</span>}
                            </td>
                            <td className="px-3 py-2">
                              {skipped ? (
                                <span className="inline-flex items-center gap-1 rounded bg-amber-200/70 dark:bg-amber-900/60 px-1.5 py-0.5 text-amber-900 dark:text-amber-100 font-medium">
                                  <AlertCircle className="h-3 w-3" />
                                  {t("settings.maint.skippedReason", { reason: o.skippedReason ?? "" })}
                                </span>
                              ) : o.linked ? (
                                <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                                  {isPreview ? t("settings.maint.l.willLink") : t("settings.maint.l.linked")}
                                </span>
                              ) : (
                                <span className="text-muted-foreground">{t("settings.maint.ready")}</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })()}

        <div className="pt-4 border-t">
          <p className="font-medium">{t("settings.maint.s.title")}</p>
          <p className="text-sm text-muted-foreground mt-1">
            {t("settings.maint.s.desc")}
          </p>
        </div>

        <div className="flex flex-wrap gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => runSignedRepair("preview")}
            disabled={signedRepairBusy !== null}
          >
            {signedRepairBusy === "preview" ? t("settings.maint.checking") : t("settings.maint.previewRepair")}
          </Button>
          <Button
            type="button"
            onClick={() => runSignedRepair("apply")}
            disabled={
              signedRepairBusy !== null ||
              !signedRepairPreviewedOnce ||
              !signedRepairPreview ||
              signedRepairPreview.summary.leadsMoved === 0
            }
            title={
              !signedRepairPreviewedOnce
                ? t("settings.maint.titlePreviewFirst")
                : !signedRepairPreview
                  ? t("settings.maint.titlePreviewAgain")
                  : signedRepairPreview.summary.leadsMoved === 0
                    ? t("settings.maint.titleNothing")
                    : undefined
            }
          >
            {signedRepairBusy === "apply" ? t("settings.maint.s.advancing") : t("settings.maint.applyRepair")}
          </Button>
        </div>

        {signedRepairError && (
          <div className="flex items-start gap-3 p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-400 text-sm">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{signedRepairError}</span>
          </div>
        )}

        {(signedRepairPreview || signedRepairResult) && (() => {
          const data = signedRepairResult ?? signedRepairPreview!;
          const isPreview = !signedRepairResult;
          return (
            <div className="rounded-lg border bg-background p-4 space-y-3 text-sm">
              <p className="font-medium">
                {isPreview ? t("settings.maint.previewLabel") : t("settings.maint.repairComplete")}
              </p>
              <ul className="text-muted-foreground space-y-0.5">
                <li>{t("settings.maint.s.scanned", { n: data.summary.scanned })}</li>
                <li>
                  {isPreview
                    ? t("settings.maint.s.movedPreview", { n: data.summary.leadsMoved })
                    : t("settings.maint.s.movedDone", { n: data.summary.leadsMoved })}
                </li>
                <li>{t("settings.maint.s.ambiguous", { n: data.summary.ambiguous })}</li>
              </ul>
              {data.outcomes.length > 0 && (
                <div className="overflow-x-auto rounded border">
                  <table className="w-full text-xs">
                    <thead className="bg-muted/50 text-muted-foreground">
                      <tr>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.s.colQuote")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.s.colLeads")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.colStatus")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.outcomes.map((o) => (
                        <tr
                          key={o.estimateId}
                          className={
                            o.ambiguous
                              ? "border-t bg-amber-50/60 dark:bg-amber-950/20 text-amber-900 dark:text-amber-200"
                              : "border-t"
                          }
                        >
                          <td className="px-3 py-2 font-mono">
                            {o.estimateNumber ?? `#${o.estimateId}`}
                          </td>
                          <td className="px-3 py-2 font-mono">
                            {o.movedLeadIds.length > 0
                              ? o.movedLeadIds.map((id) => `#${id}`).join(", ")
                              : <span className="text-muted-foreground">—</span>}
                          </td>
                          <td className="px-3 py-2">
                            {o.ambiguous ? (
                              <span className="inline-flex items-center gap-1 rounded bg-amber-200/70 dark:bg-amber-900/60 px-1.5 py-0.5 text-amber-900 dark:text-amber-100 font-medium">
                                <AlertCircle className="h-3 w-3" />
                                {t("settings.maint.s.ambiguousTag")} ({o.ambiguousCount})
                              </span>
                            ) : (
                              <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                                {isPreview ? t("settings.maint.s.willMove") : t("settings.maint.s.moved")}
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          );
        })()}

        <div className="pt-4 border-t">
          <p className="font-medium">{t("settings.maint.blank.title")}</p>
          <p className="text-sm text-muted-foreground mt-1">
            {t("settings.maint.blank.desc")}
          </p>
        </div>

        <div className="flex flex-wrap gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={findBlankQuotes}
            disabled={blankBusy !== null}
          >
            {blankBusy === "find" ? t("settings.maint.blank.searching") : t("settings.maint.blank.find")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={deleteBlankQuotes}
            disabled={blankBusy !== null || blankSelected.size === 0}
          >
            {blankBusy === "delete"
              ? t("settings.maint.blank.deleting")
              : t("settings.maint.blank.deleteSelected", { n: blankSelected.size })}
          </Button>
        </div>

        {blankError && (
          <div className="flex items-start gap-3 p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-400 text-sm">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{blankError}</span>
          </div>
        )}

        {blankCandidates && (
          <div className="rounded-lg border bg-background p-4 space-y-3 text-sm">
            {blankCandidates.length === 0 ? (
              <p className="text-muted-foreground">{t("settings.maint.blank.none")}</p>
            ) : (
              <>
                <p className="font-medium">
                  {t("settings.maint.blank.found", { n: blankCandidates.length })}
                </p>
                <div className="overflow-x-auto rounded border">
                  <table className="w-full text-xs">
                    <thead className="bg-muted/50 text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2 w-8">
                          <input
                            type="checkbox"
                            aria-label={t("settings.maint.blank.selectAll")}
                            checked={blankSelected.size === blankCandidates.length}
                            onChange={(e) =>
                              setBlankSelected(
                                e.target.checked
                                  ? new Set(blankCandidates.map((c) => c.estimateId))
                                  : new Set(),
                              )
                            }
                          />
                        </th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.blank.colQuote")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.blank.colClient")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("settings.maint.colStatus")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {blankCandidates.map((c) => (
                        <tr key={c.estimateId} className="border-t">
                          <td className="px-3 py-2">
                            <input
                              type="checkbox"
                              aria-label={t("settings.maint.blank.selectOne", { num: c.estimateNumber })}
                              checked={blankSelected.has(c.estimateId)}
                              onChange={(e) =>
                                setBlankSelected((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(c.estimateId);
                                  else next.delete(c.estimateId);
                                  return next;
                                })
                              }
                            />
                          </td>
                          <td className="px-3 py-2 font-mono">{c.estimateNumber}</td>
                          <td className="px-3 py-2">{c.clientName}</td>
                          <td className="px-3 py-2 capitalize">{c.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        )}
      </div>

      <div className="rounded-xl border bg-card p-6 space-y-4">
        <div className="flex items-center gap-3">
          <FileText className="h-5 w-5 text-primary" />
          <h2 className="text-lg font-semibold">{t("certifiedPayroll.company.title")}</h2>
        </div>
        <p className="text-sm text-muted-foreground">{t("certifiedPayroll.company.description")}</p>
        <form onSubmit={handleSaveCompliance} className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium">{t("certifiedPayroll.company.address")}</label>
            <input
              type="text"
              value={cpCompanyAddress}
              onChange={(e) => setCpCompanyAddress(e.target.value)}
              disabled={!cpComplianceLoaded || cpComplianceSaving}
              className="w-full rounded-xl border border-input bg-background px-3 py-2 text-sm"
              placeholder={t("certifiedPayroll.company.addressHint")}
              data-testid="input-cp-company-address"
            />
            <p className="text-xs text-muted-foreground">{t("certifiedPayroll.company.addressHint")}</p>
          </div>
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              className="mt-1"
              checked={cpFringePaidToFunds}
              onChange={(e) => setCpFringePaidToFunds(e.target.checked)}
              disabled={!cpComplianceLoaded || cpComplianceSaving}
              data-testid="checkbox-cp-fringe-funds"
            />
            <span className="text-sm">{t("certifiedPayroll.company.paidToFunds")}</span>
          </label>
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              className="mt-1"
              checked={cpFringePaidInCash}
              onChange={(e) => setCpFringePaidInCash(e.target.checked)}
              disabled={!cpComplianceLoaded || cpComplianceSaving}
              data-testid="checkbox-cp-fringe-cash"
            />
            <span className="text-sm">{t("certifiedPayroll.company.paidInCash")}</span>
          </label>
          <div className="space-y-2">
            <label className="text-sm font-medium">{t("certifiedPayroll.company.exceptions")}</label>
            <textarea
              value={cpFringeExceptions}
              onChange={(e) => setCpFringeExceptions(e.target.value)}
              disabled={!cpComplianceLoaded || cpComplianceSaving}
              rows={3}
              className="w-full rounded-xl border border-input bg-background px-3 py-2 text-sm"
              placeholder={t("certifiedPayroll.company.exceptionsHint")}
              data-testid="textarea-cp-exceptions"
            />
            <p className="text-xs text-muted-foreground">{t("certifiedPayroll.company.exceptionsHint")}</p>
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">{t("certifiedPayroll.company.remarks")}</label>
            <textarea
              value={cpFringeRemarks}
              onChange={(e) => setCpFringeRemarks(e.target.value)}
              disabled={!cpComplianceLoaded || cpComplianceSaving}
              rows={3}
              className="w-full rounded-xl border border-input bg-background px-3 py-2 text-sm"
              data-testid="textarea-cp-remarks"
            />
          </div>
          <Button type="submit" disabled={!cpComplianceLoaded || cpComplianceSaving} data-testid="button-save-cp-compliance">
            {cpComplianceSaving ? t("common.loading") : t("certifiedPayroll.company.save")}
          </Button>
        </form>
      </div>

      {success && (
        <div className="flex items-start gap-3 p-4 bg-green-50 dark:bg-green-950/30 border border-green-200 dark:border-green-800 rounded-xl text-green-700 dark:text-green-400 text-sm">
          <Check className="h-5 w-5 shrink-0 mt-0.5" />
          <span>{success}</span>
        </div>
      )}

      {showCreate && (
        <div className="rounded-xl border bg-card p-6 space-y-4">
          <h2 className="text-lg font-semibold">{t("settings.create.title")}</h2>
          <p className="text-sm text-muted-foreground">
            {t("settings.create.desc")}
          </p>

          <form onSubmit={handleCreate} className="space-y-4">
            <div className="space-y-2">
              <label className="text-sm font-medium">{t("settings.create.nameLabel")}</label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("settings.create.namePlaceholder")}
                required
              />
            </div>

            <div className="space-y-2">
              <label className="text-sm font-medium">{t("settings.create.adminEmailLabel")}</label>
              <Input
                type="email"
                value={adminEmail}
                onChange={(e) => setAdminEmail(e.target.value)}
                placeholder={t("alogin.emailPlaceholder")}
                autoComplete="username"
                required
              />
            </div>

            <div className="space-y-2">
              <label className="text-sm font-medium">{t("settings.create.adminPasswordLabel")}</label>
              <Input
                type="password"
                value={adminPassword}
                onChange={(e) => setAdminPassword(e.target.value)}
                placeholder={t("alogin.passwordMinHint")}
                required
                minLength={8}
                autoComplete="new-password"
              />
              <p className="text-xs text-muted-foreground">
                {t("settings.create.credsHint")}
              </p>
            </div>

            {error && (
              <div className="flex items-start gap-3 p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-400 text-sm">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <div className="flex gap-3">
              <Button type="submit" disabled={loading || !name || !adminEmail || !adminPassword}>
                {loading ? t("settings.create.creating") : t("settings.create.submit")}
              </Button>
              <Button type="button" variant="outline" onClick={() => { setShowCreate(false); setError(""); }}>
                {t("settings.create.cancel")}
              </Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
