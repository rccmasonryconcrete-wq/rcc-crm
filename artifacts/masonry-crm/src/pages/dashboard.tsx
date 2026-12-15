import { useState, useRef, useEffect } from "react";
import {
  useGetDashboardMetrics,
  useListJobs,
  getListJobsQueryKey,
  getListLeadsQueryKey,
  useListPendingPermits,
  getListPendingPermitsQueryKey,
  useCompleteJobPermit,
  useSetEstimateReachedOut,
  useListCustomerRequestDrafts,
  getListCustomerRequestDraftsQueryKey,
  useListEstimates,
  getListEstimatesQueryKey,
  ApiError,
  type PendingPermit,
  type CustomerRequestDraft,
} from "@workspace/api-client-react";
import { apiErrorBody } from "@/lib/api-errors";
import { isAdminCreatedDraft, draftReachedOut, siteVisitDatePassed } from "@/lib/quote-drafts";
import { resolveReceiptImportName } from "@/lib/receipt-import-name";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { PageHeader } from "@/components/layout";
import { useT, useLocaleFormatters, getCurrentLocale } from "@/lib/i18n";
import { todayLocalDate } from "@/lib/jobStatus";
import { NotificationItem } from "@/components/notification-item";
import { useNotifications, useOpenNotification } from "@/hooks/use-notifications";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Users, HardHat, FileText, Receipt, ArrowUpRight, CheckCircle2, Pencil, ReceiptText, FilePlus2, Upload, Loader2, X, FileUp, ScanLine, ChevronLeft, ChevronDown, LinkIcon, Copy, Check, Send, FileEdit, Camera, Inbox, Trash2, AlertTriangle, Shield, FileWarning, CalendarDays, TrendingDown, TrendingUp } from "lucide-react";
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell } from "recharts";
import { Tooltip as UITooltip, TooltipTrigger, TooltipContent, TooltipProvider } from "@/components/ui/tooltip";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { SiteVisitButton } from "@/components/site-visit-button";
import { format } from "date-fns";
import { motion } from "framer-motion";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

const DOC_CATEGORIES = [
  { value: "receipt", labelKey: "dash.cat.receipt" },
  { value: "permit", labelKey: "dash.cat.permit" },
  { value: "contract", labelKey: "dash.cat.contract" },
  { value: "signed-quote", labelKey: "dash.cat.signedQuote" },
  { value: "survey", labelKey: "dash.cat.survey" },
  { value: "drawing", labelKey: "dash.cat.drawing" },
  { value: "general", labelKey: "dash.cat.general" },
];

const EXPENSE_CATEGORIES = [
  { value: "materials", labelKey: "wd.cat.materials" },
  { value: "labor", labelKey: "wd.cat.labor" },
  { value: "overhead", labelKey: "wd.cat.overhead" },
];

interface ReceiptScanResult {
  vendor: string | null;
  total: number | null;
  tax: number | null;
  subtotal: number | null;
  date: string | null;
  paymentMethod: string | null;
  suggestedCategory: string | null;
  suggestedName: string | null;
  lineItems: { description: string; quantity: number; price: number }[];
  confidence: string;
  notes: string | null;
}

type ImportStep = "form" | "scanning" | "review";

export default function Dashboard() {
  const t = useT();
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: metrics, isLoading, isError, refetch: refetchMetrics } = useGetDashboardMetrics({
    query: {
      staleTime: 0,
      refetchOnMount: "always",
      refetchOnWindowFocus: true,
    },
  });

  const [importOpen, setImportOpen] = useState(false);
  const [importFiles, setImportFiles] = useState<File[]>([]);
  const [importFileName, setImportFileName] = useState("");
  const [importJobId, setImportJobId] = useState("");
  const [importCategory, setImportCategory] = useState("general");
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [importStep, setImportStep] = useState<ImportStep>("form");
  const [scanResult, setScanResult] = useState<ReceiptScanResult | null>(null);
  const [editVendor, setEditVendor] = useState("");
  const [editAmount, setEditAmount] = useState("");
  const [editTax, setEditTax] = useState("");
  const [editDate, setEditDate] = useState("");
  const [editExpenseCategory, setEditExpenseCategory] = useState("materials");

  const [reqOpen, setReqOpen] = useState(false);
  const [reqEmail, setReqEmail] = useState("");
  const [reqSending, setReqSending] = useState(false);
  const [reqLink, setReqLink] = useState("");
  const [reqCopied, setReqCopied] = useState(false);

  const [dashTab, setDashTab] = useState<"recent" | "drafts">("recent");
  // Typed drafts list — fetched lazily once the drafts tab is opened or the
  // metrics report at least one draft. Field mismatches with the API are now
  // compile-time errors via the generated CustomerRequestDraft type.
  const draftsEnabled = dashTab === "drafts" || (metrics?.draftCount ?? 0) > 0;
  const { data: drafts = [], isLoading: draftsLoading } =
    useListCustomerRequestDrafts<CustomerRequestDraft[]>({
      query: { enabled: draftsEnabled },
    });
  // Admin quote-builder drafts (saved from /create-quote without
  // publishing). They share this Drafts card with customer-request drafts;
  // the server-side draftCount metric counts both kinds.
  const { data: allEstimatesForDrafts = [] } = useListEstimates(
    {},
    { query: { enabled: draftsEnabled } },
  );
  const adminDrafts = (allEstimatesForDrafts as any[]).filter((est) => isAdminCreatedDraft(est));
  // Drafts whose scheduled site visit already happened need a quote sent
  // ASAP — their rows turn red below as a visual nudge.
  const todayIso = format(new Date(), "yyyy-MM-dd");
  const [publishingId, setPublishingId] = useState<number | null>(null);
  const [siteVisitPromptOpen, setSiteVisitPromptOpen] = useState(false);

  // "Reached out" reminder toggle — purely visual, persisted on the draft.
  // Optimistic: flip the cached row immediately, roll back on failure.
  const reachedOutMutation = useSetEstimateReachedOut();
  function toggleReachedOut(draft: CustomerRequestDraft) {
    const next = !draft.reachedOut;
    if (next && !draft.siteVisitDate?.trim()) {
      setSiteVisitPromptOpen(true);
      return;
    }
    const queryKey = getListCustomerRequestDraftsQueryKey();
    const previous = queryClient.getQueryData<CustomerRequestDraft[]>(queryKey);
    queryClient.setQueryData<CustomerRequestDraft[]>(queryKey, (old) =>
      (old ?? []).map((d) => (d.id === draft.id ? { ...d, reachedOut: next } : d)),
    );
    reachedOutMutation.mutate(
      { id: draft.id, data: { reachedOut: next } },
      {
        onError: () => {
          if (previous) queryClient.setQueryData(queryKey, previous);
          toast({ title: t("status.error"), variant: "destructive" });
        },
      },
    );
  }

  // Polling is owned by the global NotificationBell in the layout, so the
  // dashboard inbox card only subscribes to the shared cache without driving
  // its own refetch interval.
  const {
    notifications,
    isLoading: notificationsLoading,
    unreadCount,
    ambiguousCount,
    hasUnread,
    deleteNotification,
    deletingNotificationId,
    clearAll: clearAllNotifications,
    clearingAll: clearingNotifications,
    markRead: markNotificationRead,
    markAllRead: markAllNotificationsRead,
    markingAllRead,
    completeNotification,
    uncompleteNotification,
    completingNotificationId,
  } = useNotifications({ poll: false });
  const openNotification = useOpenNotification();

  // Lazily fetched: the jobs list is only needed once the import dialog or
  // the header calendar dropdown is opened.
  const [calOpen, setCalOpen] = useState(false);
  const { data: jobs = [], isLoading: jobsLoading } = useListJobs(undefined, {
    query: { enabled: importOpen || calOpen },
  });

  // Next few scheduled jobs (today or later), soonest first, for the
  // header calendar dropdown.
  const upcomingJobs = (jobs as any[])
    .filter((j) => {
      const sd = (j.startDate ?? "").trim();
      return !!sd && sd.slice(0, 10) >= todayLocalDate() && j.status !== "completed";
    })
    .sort((a, b) => (a.startDate as string).localeCompare(b.startDate as string))
    .slice(0, 5);

  // Pending permits — surfaced as the dashboard "Permits" card. The
  // shape matches the new GET /api/permits/pending endpoint; rows
  // disappear after upload (if check pressed) or after the admin
  // marks the row complete.
  const { data: pendingPermits = [], isLoading: permitsLoading } =
    useListPendingPermits<PendingPermit[]>({
      query: { staleTime: 30_000, refetchOnWindowFocus: true },
    });
  const completePermitMutation = useCompleteJobPermit();
  const permitFileInputRef = useRef<HTMLInputElement>(null);
  const permitUploadJobIdRef = useRef<number | null>(null);
  const permitUploadUpdatedAtRef = useRef<string | null>(null);
  const [uploadingPermitJobId, setUploadingPermitJobId] = useState<number | null>(null);
  const [completingPermitJobId, setCompletingPermitJobId] = useState<number | null>(null);

  const [draftsExpanded, setDraftsExpanded] = useState(false);
  const [permitsExpanded, setPermitsExpanded] = useState(false);
  const [inboxExpanded, setInboxExpanded] = useState(false);

  function startPermitUpload(p: PendingPermit) {
    // Rows for unsigned quotes have no job yet — nothing to attach the
    // permit document to until signing creates the job.
    if (p.jobId == null) return;
    permitUploadJobIdRef.current = p.jobId;
    permitUploadUpdatedAtRef.current = p.updatedAt;
    if (permitFileInputRef.current) permitFileInputRef.current.value = "";
    permitFileInputRef.current?.click();
  }

  async function handlePermitFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    const jobId = permitUploadJobIdRef.current;
    const expectedUpdatedAt = permitUploadUpdatedAtRef.current;
    if (!file || !jobId || !expectedUpdatedAt) return;
    setUploadingPermitJobId(jobId);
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
        toast({
          title: t("dash.permitsOutOfDate"),
          description: t("dash.jobChangedRefresh"),
          variant: "destructive",
        });
      } else if (!res.ok) {
        throw new Error(typeof body.error === "string" ? body.error : t("status.uploadFailed"));
      } else {
        toast({ title: t("dash.permitUploaded"), description: file.name });
      }
    } catch (err: any) {
      toast({ title: t("status.uploadFailed"), description: err?.message || t("status.unknownError"), variant: "destructive" });
    } finally {
      setUploadingPermitJobId(null);
      permitUploadJobIdRef.current = null;
      permitUploadUpdatedAtRef.current = null;
      if (permitFileInputRef.current) permitFileInputRef.current.value = "";
      queryClient.invalidateQueries({ queryKey: getListPendingPermitsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
    }
  }

  function handleCompletePermit(p: PendingPermit) {
    if (p.jobId == null) return;
    const jobId = p.jobId;
    if (!p.hasPermitDoc) {
      toast({
        title: t("dash.uploadPermitFirstTitle"),
        description: t("dash.attachPermitThenComplete"),
        variant: "destructive",
      });
      return;
    }
    setCompletingPermitJobId(jobId);
    completePermitMutation.mutate(
      { jobId, data: { expectedUpdatedAt: p.updatedAt } },
      {
        onSuccess: () => {
          toast({ title: t("dash.permitMarkedComplete") });
          queryClient.invalidateQueries({ queryKey: getListPendingPermitsQueryKey() });
          queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
        },
        onError: (err: unknown) => {
          // 409 stale_write — another admin already touched this job, so
          // surface the same "permits list is stale" toast the upload flow
          // uses and refresh the list to pick up the latest updatedAt.
          const body = apiErrorBody<{ error?: string; code?: string }>(err);
          const status = err instanceof ApiError ? err.status : undefined;
          if (status === 409 && body?.code === "stale_write") {
            toast({
              title: t("dash.permitsOutOfDate"),
              description: t("dash.jobChangedRefresh"),
              variant: "destructive",
            });
            queryClient.invalidateQueries({ queryKey: getListPendingPermitsQueryKey() });
            queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
            return;
          }
          const msg = body?.error || (err instanceof Error ? err.message : null) || t("dash.couldntMarkComplete");
          toast({ title: t("dash.couldntCompletePermit"), description: msg, variant: "destructive" });
        },
        onSettled: () => setCompletingPermitJobId(null),
      },
    );
  }

  const isSingleFile = importFiles.length === 1;
  const firstFile = importFiles[0] || null;

  function openImport() {
    setImportFiles([]);
    setImportFileName("");
    setImportJobId("");
    setImportCategory("general");
    setImportStep("form");
    setScanResult(null);
    setImportProgress("");
    setImportOpen(true);
  }

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const arr = Array.from(files);
    setImportFiles(arr);
    if (arr.length === 1 && !importFileName) {
      setImportFileName(arr[0].name.replace(/\.[^.]+$/, ""));
    } else if (arr.length > 1) {
      setImportFileName("");
    }
  }

  function removeFile(index: number) {
    setImportFiles(prev => {
      const next = prev.filter((_, i) => i !== index);
      if (next.length === 1 && !importFileName) {
        setImportFileName(next[0].name.replace(/\.[^.]+$/, ""));
      }
      return next;
    });
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function isReceiptFile(file: File | null): boolean {
    if (!file) return false;
    return file.type.startsWith("image/") || file.type === "application/pdf";
  }

  function isScannable(file: File | null): boolean {
    if (!file) return false;
    const scanTypes = ["image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"];
    return scanTypes.includes(file.type);
  }

  const isSingleReceiptFlow = isSingleFile && importCategory === "receipt" && isReceiptFile(firstFile);

  async function handleImport() {
    if (importFiles.length === 0 || !importJobId) return;
    if (isSingleFile && !importFileName.trim()) return;

    if (isSingleReceiptFlow) {
      if (isScannable(firstFile)) {
        setImportStep("scanning");
        try {
          const base64 = await fileToBase64(firstFile!);
          const scanRes = await fetch(`${BASE}/api/ai/scan-receipt`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ image: base64, mimeType: firstFile!.type }),
          });

          if (!scanRes.ok) {
            throw new Error(t("dash.scanFailed"));
          }

          const data: ReceiptScanResult = await scanRes.json();
          setScanResult(data);
          setEditVendor(data.vendor || "");
          setEditAmount(data.total != null ? String(data.total) : "");
          setEditTax(data.tax != null ? String(data.tax) : "");
          setEditDate(data.date || new Date().toISOString().slice(0, 10));
          const validCats = ["materials", "labor", "overhead"];
          setEditExpenseCategory(validCats.includes(data.suggestedCategory || "") ? data.suggestedCategory! : "materials");
          setImportFileName((prev) => resolveReceiptImportName(data.suggestedName, prev));
          setImportStep("review");
        } catch (err: any) {
          toast({ title: t("dash.scanFailed"), description: t("dash.scanFailedDesc"), variant: "destructive" });
          setScanResult({ vendor: null, total: null, tax: null, subtotal: null, date: null, paymentMethod: null, suggestedCategory: "materials", suggestedName: null, lineItems: [], confidence: "low", notes: null });
          setEditVendor("");
          setEditAmount("");
          setEditTax("");
          setEditDate(new Date().toISOString().slice(0, 10));
          setEditExpenseCategory("materials");
          setImportStep("review");
        }
      } else {
        setScanResult({ vendor: null, total: null, tax: null, subtotal: null, date: null, paymentMethod: null, suggestedCategory: "materials", suggestedName: null, lineItems: [], confidence: "low", notes: null });
        setEditVendor("");
        setEditAmount("");
        setEditTax("");
        setEditDate(new Date().toISOString().slice(0, 10));
        setEditExpenseCategory("materials");
        setImportStep("review");
      }
    } else {
      await doRegularUpload();
    }
  }

  async function doRegularUpload() {
    if (importFiles.length === 0 || !importJobId) return;
    const importJob = jobs.find((j: any) => String(j.id) === String(importJobId));
    let expectedUpdatedAt: string | undefined = importJob?.updatedAt;
    if (!expectedUpdatedAt) {
      toast({ title: t("dash.jobNotLoaded"), variant: "destructive" });
      return;
    }
    setImporting(true);
    let uploaded = 0;
    let failed = 0;
    let conflicted = false;
    try {
      for (let i = 0; i < importFiles.length; i++) {
        const file = importFiles[i];
        setImportProgress(t("dash.uploadingEllipsis"));
        const fileName = isSingleFile
          ? importFileName.trim() + (file.name.includes(".") ? "." + file.name.split(".").pop() : "")
          : file.name;
        const formData = new FormData();
        formData.append("file", file);
        formData.append("fileName", fileName);
        formData.append("category", importCategory);
        formData.append("expectedUpdatedAt", expectedUpdatedAt);

        try {
          const res = await fetch(`${BASE}/api/jobs/${importJobId}/documents/upload`, {
            method: "POST",
            body: formData,
            credentials: "include",
          });
          const body = await res.json().catch(() => ({})) as Record<string, unknown>;
          if (res.status === 409 && body?.code === "stale_write") {
            conflicted = true;
            const cur = (body as { current?: { updatedAt?: string } }).current;
            if (typeof cur?.updatedAt === "string") expectedUpdatedAt = cur.updatedAt;
            failed += importFiles.length - i;
            break;
          }
          if (!res.ok) {
            throw new Error(typeof body.error === "string" ? body.error : t("status.uploadFailed"));
          }
          if (typeof body.updatedAt === "string") expectedUpdatedAt = body.updatedAt;
          uploaded++;
        } catch {
          failed++;
        }
      }

      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });

      if (conflicted) {
        toast({
          title: t("dash.docsChangedElsewhere"),
          description: t("dash.someoneUpdatedRefresh"),
          variant: "destructive",
        });
      } else if (failed === 0) {
        toast({ title: t("dash.importComplete"), description: t(uploaded > 1 ? "dash.filesUploadedToFolderPlural" : "dash.filesUploadedToFolder", { count: uploaded }) });
      } else {
        toast({ title: t("dash.importPartial"), description: t("dash.uploadedFailed", { uploaded, failed }), variant: "destructive" });
      }
      setImportOpen(false);
    } catch (err: any) {
      toast({ title: t("dash.importFailed"), description: err.message, variant: "destructive" });
    } finally {
      setImporting(false);
      setImportProgress("");
    }
  }

  async function handleReceiptConfirm() {
    if (!firstFile || !importJobId || !importFileName.trim()) return;
    const importJob = jobs.find((j: any) => String(j.id) === String(importJobId));
    const expectedUpdatedAt: string | undefined = importJob?.updatedAt;
    if (!expectedUpdatedAt) {
      toast({ title: t("dash.jobNotLoaded"), variant: "destructive" });
      return;
    }
    setImporting(true);
    try {
      const ext = firstFile.name.includes(".") ? "." + firstFile.name.split(".").pop() : "";
      const finalName = importFileName.trim() + ext;
      const formData = new FormData();
      formData.append("file", firstFile);
      formData.append("fileName", finalName);
      formData.append("vendor", editVendor || "Unknown Vendor");
      formData.append("amount", editAmount);
      formData.append("date", editDate);
      formData.append("expenseCategory", editExpenseCategory);
      if (editTax) formData.append("tax", editTax);
      formData.append("expectedUpdatedAt", expectedUpdatedAt);

      const res = await fetch(`${BASE}/api/jobs/${importJobId}/documents/receipt-import`, {
        method: "POST",
        body: formData,
        credentials: "include",
      });

      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (res.status === 409 && body?.code === "stale_write") {
        queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
        toast({
          title: t("dash.docsChangedElsewhere"),
          description: t("dash.someoneUpdatedRefresh"),
          variant: "destructive",
        });
        return;
      }
      if (!res.ok) {
        throw new Error(typeof body.error === "string" ? body.error : t("dash.importFailed"));
      }

      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
      toast({
        title: t("dash.receiptImported"),
        description: t("dash.receiptImportedDesc", { vendor: editVendor || t("dash.vendorFallback"), amount: formatCurrency(parseFloat(editAmount || "0")) }),
      });
      setImportOpen(false);
    } catch (err: any) {
      toast({ title: t("dash.importFailed"), description: err.message, variant: "destructive" });
    } finally {
      setImporting(false);
    }
  }

  async function handleSendReq() {
    setReqSending(true);
    try {
      const res = await fetch(`${BASE}/api/request-info/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email: reqEmail.trim() || undefined }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: "Failed" }));
        throw new Error(err.error || "Failed to create link");
      }
      const data = await res.json();
      setReqLink(data.link);
      if (data.emailSent) {
        toast({ title: t("dash.linkSent"), description: t("dash.linkSentDesc", { email: reqEmail }) });
      } else {
        toast({ title: t("dash.linkGenerated"), description: t("dash.linkGeneratedDesc") });
      }
    } catch (err: any) {
      toast({ title: t("status.error"), description: err.message, variant: "destructive" });
    } finally {
      setReqSending(false);
    }
  }

  function copyReqLink() {
    navigator.clipboard.writeText(reqLink);
    setReqCopied(true);
    toast({ title: t("dash.linkCopied"), description: t("dash.linkCopiedDesc") });
    setTimeout(() => setReqCopied(false), 2000);
  }

  function refreshDrafts() {
    queryClient.invalidateQueries({ queryKey: getListCustomerRequestDraftsQueryKey() });
  }

  async function publishDraft(id: number) {
    setPublishingId(id);
    try {
      const res = await fetch(`${BASE}/api/estimates/${id}/publish`, {
        method: "POST",
        credentials: "include",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: "Failed" }));
        throw new Error(err.error || "Failed to publish");
      }
      toast({ title: t("dash.published"), description: t("dash.publishedDesc") });
      refreshDrafts();
      refetchMetrics();
      // Drop the cached leads list so the New column shows the freshly
      // published lead immediately when the user navigates to /leads.
      queryClient.invalidateQueries({ queryKey: getListLeadsQueryKey() });
    } catch (err: any) {
      toast({ title: t("status.error"), description: err.message, variant: "destructive" });
    } finally {
      setPublishingId(null);
    }
  }

  // "Reached out" toggle for admin quote drafts — same endpoint as the
  // customer-request rows, but these rows live in the estimates list cache.
  // Optimistic: rewrite the cached notes immediately, roll back on failure.
  function toggleAdminReachedOut(est: { id: number; notes?: string | null; siteVisitDate?: string | null }) {
    const next = !draftReachedOut(est.notes);
    if (next && !est.siteVisitDate?.trim()) {
      setSiteVisitPromptOpen(true);
      return;
    }
    const queryKey = getListEstimatesQueryKey();
    const previous = queryClient.getQueryData<any[]>(queryKey);
    queryClient.setQueryData<any[]>(queryKey, (old) =>
      (old ?? []).map((e: any) => {
        if (e.id !== est.id) return e;
        try {
          const parsed = JSON.parse(e.notes || "{}");
          if (next) parsed._reachedOut = true;
          else delete parsed._reachedOut;
          return { ...e, notes: JSON.stringify(parsed) };
        } catch {
          return e;
        }
      }),
    );
    reachedOutMutation.mutate(
      { id: est.id, data: { reachedOut: next } },
      {
        onError: () => {
          if (previous) queryClient.setQueryData(queryKey, previous);
          toast({ title: t("status.error"), variant: "destructive" });
        },
        onSettled: () => {
          void queryClient.invalidateQueries({ queryKey });
        },
      },
    );
  }

  // Publish an admin quote draft. Unlike customer-request drafts (which go
  // through POST /estimates/:id/publish), admin drafts keep their original
  // publish flow: a status flip to "published" via the estimates PUT.
  async function publishAdminDraft(estimate: { id: number; updatedAt: string; clientId: number; title: string; notes?: string | null; lineItems?: unknown; taxRate?: number }) {
    setPublishingId(estimate.id);
    try {
      const res = await fetch(`${BASE}/api/estimates/${estimate.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          clientId: estimate.clientId,
          title: estimate.title,
          status: "published",
          lineItems: estimate.lineItems ?? [],
          taxRate: estimate.taxRate ?? 0,
          notes: estimate.notes ?? null,
          expectedUpdatedAt: estimate.updatedAt,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error || `HTTP ${res.status}`);
      }
      toast({ title: t("quote.publishedToast") });
      await queryClient.invalidateQueries({ queryKey: getListEstimatesQueryKey() });
      refetchMetrics();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: t("quote.publishFailed"), description: msg, variant: "destructive" });
    } finally {
      setPublishingId(null);
    }
  }

  if (isError) {
    return (
      <div className="p-6 text-center">
        <p className="text-destructive font-semibold">{t("dash.failedMetrics")}</p>
      </div>
    );
  }

  const { formatCurrency } = useLocaleFormatters();

  const container = {
    hidden: { opacity: 0 },
    show: {
      opacity: 1,
      transition: { staggerChildren: 0.1 }
    }
  };

  const item = {
    hidden: { opacity: 0, y: 20 },
    show: { opacity: 1, y: 0, transition: { type: "spring" as const, stiffness: 300, damping: 24 } }
  };

  return (
    <motion.div variants={container} initial="hidden" animate="show" className="w-full">
      <PageHeader 
        title={t("page.dashboard.title")} 
        description={t("page.dashboard.desc")}
      >
        <div className="flex flex-wrap gap-2">
          <Button
            onClick={() => setLocation("/create-quote")}
            className="bg-[#5C1A0B] hover:bg-[#5C1A0B]/90 text-white shadow-lg rounded-xl transition-all"
          >
            <FilePlus2 className="mr-2 h-4 w-4" /> {t("dash.createQuote")}
          </Button>
          <Button
            onClick={() => { setReqEmail(""); setReqLink(""); setReqCopied(false); setReqOpen(true); }}
            variant="outline"
            className="shadow-sm rounded-xl transition-all border-[#5C1A0B]/30 text-[#5C1A0B] hover:bg-[#5C1A0B]/10"
          >
            <LinkIcon className="mr-2 h-4 w-4" /> {t("dash.sendReq")}
          </Button>
          <Button
            onClick={openImport}
            variant="outline"
            className="shadow-sm rounded-xl transition-all border-[#5C1A0B]/30 text-[#5C1A0B] hover:bg-[#5C1A0B]/10"
          >
            <Upload className="mr-2 h-4 w-4" /> {t("dash.import")}
          </Button>
          <DropdownMenu open={calOpen} onOpenChange={setCalOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                className="shadow-sm rounded-xl transition-all border-[#5C1A0B]/30 text-[#5C1A0B] hover:bg-[#5C1A0B]/10"
                data-testid="button-dashboard-calendar"
              >
                <CalendarDays className="mr-2 h-4 w-4" /> {t("dash.calendar")}
                <ChevronDown className="ml-1 h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              <DropdownMenuLabel>{t("dash.upcomingJobs")}</DropdownMenuLabel>
              {jobsLoading ? (
                <div className="px-2 py-3 text-center">
                  <Loader2 className="h-4 w-4 animate-spin mx-auto text-muted-foreground" />
                </div>
              ) : upcomingJobs.length === 0 ? (
                <div className="px-2 py-3 text-sm text-muted-foreground text-center" data-testid="text-no-upcoming-jobs">
                  {t("dash.noUpcomingJobs")}
                </div>
              ) : (
                upcomingJobs.map((j) => (
                  <DropdownMenuItem
                    key={j.id}
                    className="flex items-start gap-2 cursor-pointer"
                    onClick={() => setLocation(`/jobs/${j.id}/folder`)}
                    data-testid={`menuitem-upcoming-job-${j.id}`}
                  >
                    <span className="mt-0.5 shrink-0 text-xs font-semibold text-primary tabular-nums">
                      {new Date(j.startDate.slice(0, 10) + "T12:00:00").toLocaleDateString(getCurrentLocale(), {
                        month: "short",
                        day: "numeric",
                      })}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium">{j.title}</span>
                      {j.clientName && (
                        <span className="block truncate text-xs text-muted-foreground">{j.clientName}</span>
                      )}
                    </span>
                  </DropdownMenuItem>
                ))
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="cursor-pointer font-medium text-[#5C1A0B]"
                onClick={() => setLocation("/schedule")}
                data-testid="menuitem-open-full-calendar"
              >
                <CalendarDays className="mr-2 h-4 w-4" /> {t("dash.openFullCalendar")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </PageHeader>

      {isLoading ? (
        <Skeleton className="h-48 rounded-2xl mb-8" />
      ) : metrics && (() => {
        // A response cached before this field shipped may lack `standing` —
        // fall back to "nothing behind" instead of crashing the page.
        const s = metrics.standing ?? {
          leadsAwaitingQuote: 0,
          leadsAwaitingQuoteOldestDays: null,
          rtpUnscheduled: 0,
          completedUninvoiced: 0,
          overdueInvoices: 0,
          overdueInvoiceDays: 14,
          avgLeadToQuoteDays: null,
          avgLeadToSignedDays: null,
          avgSignedToStartDays: null,
          avgInvoiceToPaidDays: null,
        };
        const behindRows: {
          key: string;
          count: number;
          label: string;
          hint?: string;
          Icon: typeof FileText;
          iconClass: string;
          bgClass: string;
          onClick: () => void;
        }[] = [];
        if (s.leadsAwaitingQuote > 0) {
          behindRows.push({
            key: "awaiting-quote",
            count: s.leadsAwaitingQuote,
            label: t(s.leadsAwaitingQuote === 1 ? "dash.standing.awaitingQuote" : "dash.standing.awaitingQuotePlural"),
            hint: s.leadsAwaitingQuoteOldestDays != null
              ? t("dash.standing.oldestWait", { days: String(s.leadsAwaitingQuoteOldestDays) })
              : undefined,
            Icon: FileText,
            iconClass: "text-red-700",
            bgClass: "bg-red-500/10",
            onClick: () => setLocation("/estimates"),
          });
        }
        if (s.rtpUnscheduled > 0) {
          behindRows.push({
            key: "rtp-unscheduled",
            count: s.rtpUnscheduled,
            label: t(s.rtpUnscheduled === 1 ? "dash.standing.rtpUnscheduled" : "dash.standing.rtpUnscheduledPlural"),
            Icon: CalendarDays,
            iconClass: "text-amber-700",
            bgClass: "bg-amber-500/10",
            onClick: () => setLocation("/rtp-leads"),
          });
        }
        if (pendingPermits.length > 0) {
          behindRows.push({
            key: "permits",
            count: pendingPermits.length,
            label: t(pendingPermits.length === 1 ? "dash.standing.permits" : "dash.standing.permitsPlural"),
            Icon: Shield,
            iconClass: "text-blue-700",
            bgClass: "bg-blue-500/10",
            onClick: () => {
              setPermitsExpanded(true);
              document.getElementById("permits-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
            },
          });
        }
        if (s.completedUninvoiced > 0) {
          behindRows.push({
            key: "uninvoiced",
            count: s.completedUninvoiced,
            label: t(s.completedUninvoiced === 1 ? "dash.standing.uninvoiced" : "dash.standing.uninvoicedPlural"),
            Icon: ReceiptText,
            iconClass: "text-orange-700",
            bgClass: "bg-orange-500/10",
            onClick: () => setLocation("/invoices"),
          });
        }
        if (s.overdueInvoices > 0) {
          behindRows.push({
            key: "overdue-invoices",
            count: s.overdueInvoices,
            label: t(s.overdueInvoices === 1 ? "dash.standing.overdueInvoice" : "dash.standing.overdueInvoicePlural", { days: String(s.overdueInvoiceDays) }),
            Icon: Receipt,
            iconClass: "text-rose-700",
            bgClass: "bg-rose-500/10",
            onClick: () => setLocation("/invoices"),
          });
        }
        const speedStops: { key: string; label: string; days: number | null | undefined; prevDays: number | null | undefined }[] = [
          { key: "quote", label: t("dash.standing.speedQuote"), days: s.avgLeadToQuoteDays, prevDays: s.prevAvgLeadToQuoteDays },
          { key: "signed", label: t("dash.standing.speedSigned"), days: s.avgLeadToSignedDays, prevDays: s.prevAvgLeadToSignedDays },
          { key: "start", label: t("dash.standing.speedStart"), days: s.avgSignedToStartDays, prevDays: s.prevAvgSignedToStartDays },
          { key: "paid", label: t("dash.standing.speedPaid"), days: s.avgInvoiceToPaidDays, prevDays: s.prevAvgInvoiceToPaidDays },
        ];
        return (
          <motion.div variants={item} className="mb-8">
            <Card className="bg-card border-border/50 shadow-sm" data-testid="card-standing">
              <CardHeader className="pb-3">
                <CardTitle className="text-lg font-display">{t("dash.standing.title")}</CardTitle>
                <p className="text-xs text-muted-foreground">{t("dash.standing.subtitle")}</p>
              </CardHeader>
              <CardContent className="pt-0">
                {behindRows.length === 0 ? (
                  <div className="flex items-center gap-3 py-3" data-testid="standing-caught-up">
                    <div className="h-10 w-10 rounded-full bg-green-500/10 flex items-center justify-center shrink-0">
                      <CheckCircle2 className="h-5 w-5 text-green-600" />
                    </div>
                    <p className="text-sm font-medium text-foreground">{t("dash.standing.allCaughtUp")}</p>
                  </div>
                ) : (
                  <div className="divide-y divide-border/50">
                    {behindRows.map((row) => (
                      <button
                        key={row.key}
                        type="button"
                        onClick={row.onClick}
                        data-testid={`standing-row-${row.key}`}
                        className="w-full flex items-center gap-3 py-3 text-left hover:bg-secondary/30 rounded-lg px-2 -mx-2 transition-colors"
                      >
                        <div className={`h-10 w-10 rounded-full ${row.bgClass} flex items-center justify-center shrink-0`}>
                          <row.Icon className={`h-5 w-5 ${row.iconClass}`} />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-baseline gap-2 flex-wrap">
                            <span className={`text-xl font-display font-bold ${row.iconClass}`}>{row.count}</span>
                            <span className="font-medium text-foreground text-sm">{row.label}</span>
                          </div>
                          {row.hint && <p className="text-xs text-muted-foreground mt-0.5">{row.hint}</p>}
                        </div>
                        <ArrowUpRight className="h-4 w-4 text-muted-foreground shrink-0" />
                      </button>
                    ))}
                  </div>
                )}

                <div className="mt-4 pt-4 border-t border-border/50">
                  <p className="text-xs font-medium text-muted-foreground mb-2">{t("dash.standing.speedTitle")}</p>
                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-2" data-testid="standing-speed">
                    <TooltipProvider>
                    {speedStops.map((stop, i) => {
                      const hasCurrent = stop.days != null;
                      const hasPrev = stop.prevDays != null;
                      const delta = hasCurrent && hasPrev ? Math.round((stop.days! - stop.prevDays!) * 10) / 10 : null;
                      // Lower days = faster = good (green). Higher = slower = bad (red).
                      const isFaster = delta !== null && delta < -0.05;
                      const isSlower = delta !== null && delta > 0.05;
                      const tooltipText = hasCurrent && hasPrev
                        ? isFaster
                          ? t("dash.standing.speedFaster", { delta: String(Math.abs(delta!)), prev: String(stop.prevDays) })
                          : isSlower
                            ? t("dash.standing.speedSlower", { delta: String(delta!), prev: String(stop.prevDays) })
                            : t("dash.standing.speedSame", { prev: String(stop.prevDays) })
                        : null;
                      const chip = (
                        <span key={stop.key} className="flex items-center gap-1.5">
                          {i > 0 && <span className="text-muted-foreground/50 text-xs">→</span>}
                          <span className="inline-flex items-center gap-1 rounded-full bg-secondary/60 px-2.5 py-1">
                            <span className="text-xs text-muted-foreground">{stop.label}</span>
                            <span className="text-sm font-semibold text-foreground">
                              {hasCurrent ? t("dash.standing.speedDays", { days: String(stop.days) }) : "—"}
                            </span>
                            {isFaster && <TrendingDown className="h-3 w-3 text-green-600 shrink-0" aria-hidden />}
                            {isSlower && <TrendingUp className="h-3 w-3 text-red-500 shrink-0" aria-hidden />}
                          </span>
                        </span>
                      );
                      return tooltipText ? (
                        <UITooltip key={stop.key}>
                          <TooltipTrigger asChild>{chip}</TooltipTrigger>
                          <TooltipContent>{tooltipText}</TooltipContent>
                        </UITooltip>
                      ) : chip;
                    })}
                    </TooltipProvider>
                  </div>
                </div>
              </CardContent>
            </Card>
          </motion.div>
        );
      })()}

      {!isLoading && metrics && metrics.draftCount > 0 && (
        <motion.div variants={item} className="mb-4">
          <Card className="bg-card shadow-sm border-border/50 overflow-hidden">
            <CardHeader
              className="bg-secondary/30 border-b border-border/50 flex flex-row items-center justify-between py-3 cursor-pointer select-none"
              onClick={() => setDraftsExpanded((v) => !v)}
              role="button"
              aria-expanded={draftsExpanded}
            >
              <CardTitle className="text-lg font-display flex items-center gap-2">
                <FileEdit className="w-5 h-5 text-amber-600" />
                {t("dash.drafts")}
                <span className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-xs font-bold bg-amber-500/20 text-amber-700">
                  {metrics.draftCount}
                </span>
              </CardTitle>
              <ChevronDown className={`w-5 h-5 text-muted-foreground transition-transform ${draftsExpanded ? "rotate-180" : ""}`} />
            </CardHeader>
            {draftsExpanded && (
            <div className="divide-y divide-border">
              {draftsLoading ? (
                <div className="p-6 text-center"><Loader2 className="h-5 w-5 animate-spin mx-auto text-muted-foreground" /></div>
              ) : drafts.length === 0 && adminDrafts.length === 0 ? (
                <div className="p-6 text-center text-muted-foreground">
                  <p className="text-sm">{t("dash.loadingDrafts")}</p>
                </div>
              ) : (
                <>
                {drafts.map((draft) => (
                  <div
                    key={draft.id}
                    className={`flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 p-4 transition-colors cursor-pointer group ${
                      siteVisitDatePassed(draft.siteVisitDate, todayIso)
                        ? "bg-red-500/10 hover:bg-red-500/15 border-l-4 border-l-red-500"
                        : "hover:bg-muted/30"
                    }`}
                    onClick={() => setLocation(`/edit-quote/${draft.id}`)}
                  >
                    <div className="min-w-0 sm:flex-1">
                      <h4 className="font-semibold text-foreground group-hover:text-primary transition-colors truncate">{draft.clientName}</h4>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {format(new Date(draft.createdAt), "MMM d, yyyy")}
                        {draft.photoCount > 0 && (
                          <span className="ml-2 inline-flex items-center gap-0.5"><Camera className="h-3 w-3" /> {draft.photoCount}</span>
                        )}
                        {siteVisitDatePassed(draft.siteVisitDate, todayIso) && (
                          <span
                            className="ml-2 inline-flex items-center gap-1 font-semibold text-red-600 dark:text-red-400"
                            data-testid={`badge-site-visit-overdue-${draft.id}`}
                          >
                            <AlertTriangle className="h-3 w-3" /> {t("dash.siteVisitOverdue")}
                          </span>
                        )}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-1.5 sm:shrink-0">
                      <button
                        type="button"
                        className={`inline-flex items-center gap-1 h-7 px-2 rounded-md border text-xs transition-colors ${
                          draft.reachedOut
                            ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 font-semibold"
                            : "border-border text-muted-foreground hover:bg-muted/50"
                        }`}
                        aria-pressed={draft.reachedOut}
                        title={t("dash.reachedOut")}
                        onClick={(e) => { e.stopPropagation(); toggleReachedOut(draft); }}
                        data-testid={`button-reached-out-${draft.id}`}
                      >
                        <CheckCircle2 className={`h-3.5 w-3.5 ${draft.reachedOut ? "text-emerald-600" : "text-muted-foreground/60"}`} />
                        {t("dash.reachedOut")}
                      </button>
                      <SiteVisitButton
                        estimateId={draft.id}
                        siteVisitDate={draft.siteVisitDate}
                        siteVisitTime={draft.siteVisitTime}
                        siteVisitCrew={draft.siteVisitCrew}
                        onSaved={() => { refreshDrafts(); }}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 gap-1 text-xs"
                        onClick={(e) => { e.stopPropagation(); setLocation(`/edit-quote/${draft.id}`); }}
                      >
                        <Pencil className="h-3 w-3" /> {t("dash.review")}
                      </Button>
                      <Button
                        size="sm"
                        className="h-7 gap-1 text-xs bg-[#5C1A0B] hover:bg-[#5C1A0B]/90 text-white"
                        disabled={publishingId === draft.id}
                        onClick={(e) => { e.stopPropagation(); publishDraft(draft.id); }}
                      >
                        {publishingId === draft.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />} {t("dash.publish")}
                      </Button>
                    </div>
                  </div>
                ))}
                {adminDrafts.map((est: any) => (
                  <div
                    key={`admin-draft-${est.id}`}
                    className={`flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 p-4 transition-colors cursor-pointer group ${
                      siteVisitDatePassed(est.siteVisitDate, todayIso)
                        ? "bg-red-500/10 hover:bg-red-500/15 border-l-4 border-l-red-500"
                        : "hover:bg-muted/30"
                    }`}
                    onClick={() => setLocation(`/edit-quote/${est.id}`)}
                    data-testid={`row-draft-quote-${est.id}`}
                  >
                    <div className="min-w-0 sm:flex-1">
                      <h4 className="font-semibold text-foreground group-hover:text-primary transition-colors truncate">{est.title || t("quote.untitled")}</h4>
                      <p className="text-xs text-muted-foreground mt-0.5 truncate">
                        {[
                          est.clientName || null,
                          est.estimateNumber ? `RCC ${est.estimateNumber}` : null,
                          Number(est.total) > 0 ? formatCurrency(Number(est.total)) : null,
                        ].filter(Boolean).join(" · ")}
                        {siteVisitDatePassed(est.siteVisitDate, todayIso) && (
                          <span
                            className="ml-2 inline-flex items-center gap-1 font-semibold text-red-600 dark:text-red-400"
                            data-testid={`badge-site-visit-overdue-${est.id}`}
                          >
                            <AlertTriangle className="h-3 w-3" /> {t("dash.siteVisitOverdue")}
                          </span>
                        )}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-1.5 sm:shrink-0">
                      <button
                        type="button"
                        className={`inline-flex items-center gap-1 h-7 px-2 rounded-md border text-xs transition-colors ${
                          draftReachedOut(est.notes)
                            ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 font-semibold"
                            : "border-border text-muted-foreground hover:bg-muted/50"
                        }`}
                        aria-pressed={draftReachedOut(est.notes)}
                        title={t("dash.reachedOut")}
                        onClick={(e) => { e.stopPropagation(); toggleAdminReachedOut(est); }}
                        data-testid={`button-reached-out-${est.id}`}
                      >
                        <CheckCircle2 className={`h-3.5 w-3.5 ${draftReachedOut(est.notes) ? "text-emerald-600" : "text-muted-foreground/60"}`} />
                        {t("dash.reachedOut")}
                      </button>
                      <SiteVisitButton
                        estimateId={est.id}
                        siteVisitDate={est.siteVisitDate}
                        siteVisitTime={est.siteVisitTime}
                        siteVisitCrew={est.siteVisitCrew}
                        onSaved={() => queryClient.invalidateQueries({ queryKey: getListEstimatesQueryKey() })}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 gap-1 text-xs"
                        onClick={(e) => { e.stopPropagation(); setLocation(`/edit-quote/${est.id}`); }}
                      >
                        <Pencil className="h-3 w-3" /> {t("quote.editDraft")}
                      </Button>
                      <Button
                        size="sm"
                        className="h-7 gap-1 text-xs bg-[#5C1A0B] hover:bg-[#5C1A0B]/90 text-white"
                        disabled={publishingId === est.id}
                        onClick={(e) => { e.stopPropagation(); void publishAdminDraft(est); }}
                        data-testid={`button-publish-draft-${est.id}`}
                      >
                        {publishingId === est.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />} {t("dash.publish")}
                      </Button>
                    </div>
                  </div>
                ))}
                </>
              )}
            </div>
            )}
          </Card>
        </motion.div>
      )}

      <motion.div variants={item} className="mb-4" id="permits-card">
        <input
          ref={permitFileInputRef}
          type="file"
          className="hidden"
          accept="image/*,.pdf,.doc,.docx"
          onChange={handlePermitFileSelected}
        />
        <Card className="bg-card shadow-sm border-border/50 overflow-hidden">
          <CardHeader
            className="bg-secondary/30 border-b border-border/50 flex flex-row items-center justify-between py-3 cursor-pointer select-none"
            onClick={() => setPermitsExpanded((v) => !v)}
            role="button"
            aria-expanded={permitsExpanded}
          >
            <CardTitle className="text-lg font-display flex items-center gap-2">
              <Shield className="w-5 h-5 text-[#5C1A0B]" />
              {t("dash.permits")}
              {pendingPermits.length > 0 && (
                <span className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-xs font-bold bg-[#5C1A0B]/15 text-[#5C1A0B]">
                  {pendingPermits.length}
                </span>
              )}
            </CardTitle>
            <ChevronDown className={`w-5 h-5 text-muted-foreground transition-transform ${permitsExpanded ? "rotate-180" : ""}`} />
          </CardHeader>
          {permitsExpanded && (
          <div className="divide-y divide-border">
            {permitsLoading ? (
              <div className="p-6 text-center"><Loader2 className="h-5 w-5 animate-spin mx-auto text-muted-foreground" /></div>
            ) : pendingPermits.length === 0 ? (
              <div className="p-6 text-center text-muted-foreground flex flex-col items-center gap-2">
                <CheckCircle2 className="h-8 w-8 text-emerald-500/60" />
                <p className="text-sm">{t("dash.allPermitsIn")}</p>
              </div>
            ) : (
              pendingPermits.map((p) => {
                const hasJob = p.jobId != null;
                const isUploading = hasJob && uploadingPermitJobId === p.jobId;
                const isCompleting = hasJob && completingPermitJobId === p.jobId;
                const checkDisabled = !p.hasPermitDoc || isCompleting || isUploading;
                return (
                  <div
                    key={p.leadId}
                    data-testid={`permit-row-${p.leadId}`}
                    className="flex items-start justify-between p-4 group hover:bg-muted/30 transition-colors"
                  >
                    <div className="min-w-0 flex-1 flex items-start gap-3">
                      <div className="h-8 w-8 rounded-full bg-[#5C1A0B]/10 flex items-center justify-center shrink-0 mt-0.5">
                        <Shield className="h-4 w-4 text-[#5C1A0B]" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <h4 className="font-semibold text-foreground truncate">
                          {p.clientName}
                          {p.rccNumber && (
                            <span className="ml-2 text-xs font-normal text-muted-foreground">RCC {p.rccNumber}</span>
                          )}
                        </h4>
                        {p.address && (
                          <p className="text-xs mt-0.5 truncate text-muted-foreground">{p.address}</p>
                        )}
                        <div className="mt-1.5 flex items-center gap-2 flex-wrap">
                          <p className="text-[11px] text-muted-foreground/80">
                            {p.startDate ? format(new Date(p.startDate), "MMM d, yyyy") : t("dash.noStartDate")}
                          </p>
                          {p.hasPermitDoc ? (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 px-2 py-0.5 rounded-full">
                              <FileText className="h-3 w-3" /> {t("dash.permitAttached")}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700 dark:text-amber-300 bg-amber-500/10 px-2 py-0.5 rounded-full">
                              <AlertTriangle className="h-3 w-3" /> {t("dash.noPermitYet")}
                            </span>
                          )}
                          {!hasJob && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-sky-700 dark:text-sky-300 bg-sky-500/10 px-2 py-0.5 rounded-full">
                              {t("dash.permitAwaitingSignature")}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0 ml-2">
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 gap-1 text-xs"
                        disabled={!hasJob || isUploading || isCompleting}
                        onClick={() => startPermitUpload(p)}
                        title={hasJob ? t("dash.uploadPermitDoc") : t("dash.permitActionsAfterSigning")}
                        aria-label={t("dash.uploadPermitDoc")}
                      >
                        {isUploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                        {t("btn.upload")}
                      </Button>
                      <Button
                        size="sm"
                        className="h-8 gap-1 text-xs bg-emerald-600 hover:bg-emerald-600/90 text-white disabled:bg-muted disabled:text-muted-foreground"
                        disabled={checkDisabled}
                        onClick={() => handleCompletePermit(p)}
                        title={p.hasPermitDoc ? t("dash.markPermitComplete") : t("dash.uploadPermitFirstTitle2")}
                        aria-label={t("dash.markPermitComplete")}
                      >
                        {isCompleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                      </Button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
          )}
        </Card>
      </motion.div>

      {(notificationsLoading || notifications.length > 0) && (
        <motion.div variants={item} className="mb-4">
          <Card className="bg-card shadow-sm border-border/50 overflow-hidden">
            <CardHeader
              className="bg-secondary/30 border-b border-border/50 flex flex-row items-center justify-between py-3 cursor-pointer select-none"
              onClick={() => setInboxExpanded((v) => !v)}
              role="button"
              aria-expanded={inboxExpanded}
            >
              <CardTitle className="text-lg font-display flex items-center gap-2">
                <Inbox className="w-5 h-5 text-[#5C1A0B]" />
                {t("dash.inbox")}
                {unreadCount > 0 && (
                  <span className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-xs font-bold bg-[#5C1A0B]/15 text-[#5C1A0B]">
                    {unreadCount}
                  </span>
                )}
                {ambiguousCount > 0 && (
                  <span
                    className="inline-flex items-center gap-1 min-w-[20px] h-5 px-2 rounded-full text-xs font-bold bg-amber-500 text-white animate-pulse shadow-sm"
                    title={t(ambiguousCount > 1 ? "dash.signedQuotesNeedLeadTitle" : "dash.signedQuoteNeedsLeadTitle", { count: ambiguousCount })}
                  >
                    <AlertTriangle className="h-3 w-3" />
                    {ambiguousCount} {t(ambiguousCount > 1 ? "dash.needReviewPlural" : "dash.needReviewSingular")}
                  </span>
                )}
              </CardTitle>
              <div className="flex items-center gap-1">
                {notifications.length > 0 && (
                  <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                    {hasUnread && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 gap-1 text-xs text-muted-foreground hover:text-foreground"
                        disabled={markingAllRead}
                        onClick={markAllNotificationsRead}
                      >
                        {markingAllRead ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
                        {t("dash.markAllRead")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 gap-1 text-xs text-muted-foreground hover:text-destructive"
                      disabled={clearingNotifications}
                      onClick={clearAllNotifications}
                    >
                      {clearingNotifications ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                      {t("dash.clearAll")}
                    </Button>
                  </div>
                )}
                <ChevronDown className={`w-5 h-5 text-muted-foreground transition-transform ${inboxExpanded ? "rotate-180" : ""}`} />
              </div>
            </CardHeader>
            {inboxExpanded && (
            <div className="divide-y divide-border">
              {notificationsLoading ? (
                <div className="p-6 text-center"><Loader2 className="h-5 w-5 animate-spin mx-auto text-muted-foreground" /></div>
              ) : (
                notifications.map((n) => (
                  <NotificationItem
                    key={n.id}
                    notification={n}
                    onOpen={openNotification}
                    onDelete={deleteNotification}
                    onMarkRead={markNotificationRead}
                    onComplete={completeNotification}
                    onUncomplete={uncompleteNotification}
                    completing={completingNotificationId === n.id}
                    deleting={deletingNotificationId === n.id}
                  />
                ))
              )}
            </div>
            )}
          </Card>
        </motion.div>
      )}

      {metrics && (metrics.missingTaxFormsCount ?? 0) > 0 && (
        <motion.div variants={item} className="mb-4">
          <button
            type="button"
            onClick={() => setLocation("/workers?filter=missing-tax-form#missing-tax-forms")}
            data-testid="tile-missing-tax-forms"
            className="w-full text-left"
          >
            <Card className="bg-amber-500/5 border-amber-200 hover:bg-amber-500/10 hover:shadow-md transition-all">
              <CardContent className="flex items-center gap-4 py-4">
                <div className="h-12 w-12 rounded-full bg-amber-500/15 flex items-center justify-center shrink-0">
                  <FileWarning className="h-6 w-6 text-amber-700" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-baseline gap-2 flex-wrap">
                    <span className="text-2xl font-display font-bold text-amber-700" data-testid="text-missing-tax-forms-count">
                      {metrics.missingTaxFormsCount}
                    </span>
                    <span className="font-semibold text-foreground">
                      {t(metrics.missingTaxFormsCount === 1 ? "dash.workerMissingTaxForm" : "dash.workersMissingTaxForm")}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {t("dash.uploadTaxFormsHint")}
                  </p>
                </div>
                <ArrowUpRight className="h-5 w-5 text-amber-700 shrink-0" />
              </CardContent>
            </Card>
          </button>
        </motion.div>
      )}


      <Dialog open={siteVisitPromptOpen} onOpenChange={setSiteVisitPromptOpen}>
        <DialogContent className="sm:max-w-md" data-testid="dialog-site-visit-required">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CalendarDays className="h-5 w-5 text-violet-600" />
              {t("dash.reachedOutNeedsVisitTitle")}
            </DialogTitle>
            <DialogDescription>
              {t("dash.reachedOutNeedsVisitDescription")}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              onClick={() => setSiteVisitPromptOpen(false)}
              data-testid="button-site-visit-required-close"
            >
              {t("dash.reachedOutNeedsVisitClose")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={importOpen} onOpenChange={(open) => { if (!open && !importing) { setImportOpen(false); setImportStep("form"); } }}>
        <DialogContent className="sm:max-w-md max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {importStep === "review" ? (
                <><ScanLine className="h-5 w-5" /> {t("dash.reviewReceiptData")}</>
              ) : importStep === "scanning" ? (
                <><ScanLine className="h-5 w-5 animate-pulse" /> {t("dash.scanningReceipt")}</>
              ) : (
                <><FileUp className="h-5 w-5" /> {t("dash.importDocument")}</>
              )}
            </DialogTitle>
          </DialogHeader>

          {importStep === "scanning" && (
            <div className="flex flex-col items-center justify-center py-12 gap-4">
              <div className="relative">
                <ScanLine className="h-12 w-12 text-[#5C1A0B] animate-pulse" />
                <Loader2 className="h-6 w-6 text-[#5C1A0B] animate-spin absolute -bottom-1 -right-1" />
              </div>
              <p className="text-sm text-muted-foreground text-center">
                {t("dash.aiAnalyzing")}
              </p>
              <p className="text-xs text-muted-foreground/70 text-center">
                {t("dash.extractingInfo")}
              </p>
            </div>
          )}

          {importStep === "review" && scanResult && (
            <div className="space-y-4 py-2">
              {scanResult.confidence === "low" && (
                <div className="text-xs bg-amber-50 text-amber-700 border border-amber-200 rounded-lg p-2 flex items-center gap-2">
                  <span className="font-medium">{t("dash.lowConfidence")}</span> {t("dash.lowConfidenceHint")}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="sm:col-span-2">
                  <Label htmlFor="edit-vendor">{t("dash.vendor")}</Label>
                  <Input
                    id="edit-vendor"
                    value={editVendor}
                    onChange={(e) => setEditVendor(e.target.value)}
                    className="mt-1"
                    placeholder={t("dash.vendorPlaceholder")}
                  />
                </div>
                <div>
                  <Label htmlFor="edit-amount">{t("dash.totalAmount")}</Label>
                  <div className="relative mt-1">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">$</span>
                    <Input
                      id="edit-amount"
                      type="number"
                      step="0.01"
                      value={editAmount}
                      onChange={(e) => setEditAmount(e.target.value)}
                      className="pl-7"
                      placeholder="0.00"
                    />
                  </div>
                </div>
                <div>
                  <Label htmlFor="edit-tax">{t("dash.tax")}</Label>
                  <div className="relative mt-1">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">$</span>
                    <Input
                      id="edit-tax"
                      type="number"
                      step="0.01"
                      value={editTax}
                      onChange={(e) => setEditTax(e.target.value)}
                      className="pl-7"
                      placeholder="0.00"
                    />
                  </div>
                </div>
                <div>
                  <Label htmlFor="edit-date">{t("dash.date")}</Label>
                  <Input
                    id="edit-date"
                    type="date"
                    value={editDate}
                    onChange={(e) => setEditDate(e.target.value)}
                    className="mt-1"
                  />
                </div>
                <div>
                  <Label>{t("dash.deductionCategory")}</Label>
                  <Select value={editExpenseCategory} onValueChange={setEditExpenseCategory}>
                    <SelectTrigger className="mt-1">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {EXPENSE_CATEGORIES.map((cat) => (
                        <SelectItem key={cat.value} value={cat.value}>{t(cat.labelKey)}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {scanResult.lineItems && scanResult.lineItems.length > 0 && (
                <div>
                  <Label className="text-xs text-muted-foreground">{t("dash.lineItems")}</Label>
                  <div className="mt-1 rounded-lg border bg-muted/30 divide-y divide-border max-h-36 overflow-y-auto">
                    {scanResult.lineItems.map((li, i) => (
                      <div key={i} className="flex items-center justify-between px-3 py-1.5 text-sm">
                        <span className="truncate flex-1 text-foreground">{li.description}</span>
                        <div className="flex items-center gap-3 shrink-0 ml-2">
                          {li.quantity > 1 && <span className="text-xs text-muted-foreground">x{li.quantity}</span>}
                          <span className="font-medium text-foreground">${li.price.toFixed(2)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {scanResult.paymentMethod && (
                <p className="text-xs text-muted-foreground">
                  {t("dash.payment")} <span className="capitalize font-medium">{scanResult.paymentMethod}</span>
                </p>
              )}
            </div>
          )}

          {importStep === "form" && (
            <div className="space-y-4 py-2">
              <div>
                <Label>{importFiles.length > 1 ? t("dash.files") : t("dash.file")}</Label>
                <input
                  ref={fileInputRef}
                  type="file"
                  className="hidden"
                  accept="image/*,.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt"
                  multiple
                  onChange={handleFileSelect}
                />
                {importFiles.length > 0 ? (
                  <div className="mt-1 space-y-1.5 max-h-40 overflow-y-auto">
                    {importFiles.map((file, idx) => (
                      <div key={idx} className="flex items-center gap-2 p-2.5 rounded-lg border bg-muted/50">
                        <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
                        <span className="text-sm truncate flex-1">{file.name}</span>
                        <span className="text-xs text-muted-foreground shrink-0">
                          {(file.size / 1024).toFixed(0)} KB
                        </span>
                        <button
                          onClick={() => removeFile(idx)}
                          className="text-muted-foreground hover:text-destructive p-0.5"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="w-full h-8 text-xs text-muted-foreground"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload className="h-3.5 w-3.5 mr-1" /> {t("dash.addMoreFiles")}
                    </Button>
                  </div>
                ) : (
                  <Button
                    variant="outline"
                    className="w-full mt-1 h-20 border-dashed flex flex-col gap-1"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload className="h-5 w-5 text-muted-foreground" />
                    <span className="text-sm text-muted-foreground">{t("dash.tapToSelect")}</span>
                  </Button>
                )}
              </div>

              {isSingleFile && (
                <div>
                  <Label htmlFor="import-name">{t("dash.documentName")}</Label>
                  <Input
                    id="import-name"
                    placeholder={t("dash.documentNamePlaceholder")}
                    value={importFileName}
                    onChange={(e) => setImportFileName(e.target.value)}
                    className="mt-1"
                  />
                </div>
              )}

              <div>
                <Label>{t("dash.category")}</Label>
                <Select value={importCategory} onValueChange={setImportCategory}>
                  <SelectTrigger className="mt-1">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {DOC_CATEGORIES.map((cat) => (
                      <SelectItem key={cat.value} value={cat.value}>{t(cat.labelKey)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {isSingleReceiptFlow && (
                <div className="text-xs bg-blue-50 text-blue-700 border border-blue-200 rounded-lg p-2 flex items-center gap-2">
                  <ScanLine className="h-4 w-4 shrink-0" />
                  {isScannable(firstFile) 
                    ? t("dash.aiWillScan")
                    : t("dash.manualEntryHint")}
                </div>
              )}

              <div>
                <Label>{t("dash.assignToJob")}</Label>
                <Select value={importJobId} onValueChange={setImportJobId}>
                  <SelectTrigger className="mt-1">
                    <SelectValue placeholder={t("dash.selectJob")} />
                  </SelectTrigger>
                  <SelectContent className="max-h-60 overflow-y-auto">
                    {(jobs as any[]).map((job: any) => {
                      const rcc = job.leadRccNumber ? `RCC ${job.leadRccNumber}` : "";
                      const client = job.clientName || "";
                      const label = rcc && client ? `${rcc} - ${client}` : rcc || client || job.title;
                      return (
                        <SelectItem key={job.id} value={String(job.id)}>
                          <span className="truncate block max-w-[280px]">{label}</span>
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}

          {importStep !== "scanning" && (
            <DialogFooter>
              {importStep === "review" ? (
                <>
                  <Button variant="outline" onClick={() => setImportStep("form")} disabled={importing}>
                    <ChevronLeft className="mr-1 h-4 w-4" /> {t("dash.back")}
                  </Button>
                  <Button
                    onClick={handleReceiptConfirm}
                    disabled={importing || !editAmount || !editDate}
                    className="bg-[#5C1A0B] hover:bg-[#5C1A0B]/90 text-white"
                  >
                    {importing ? (
                      <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t("dash.uploadingEllipsis")}</>
                    ) : (
                      <><CheckCircle2 className="mr-2 h-4 w-4" /> {t("dash.confirmUpload")}</>
                    )}
                  </Button>
                </>
              ) : (
                <>
                  <Button variant="outline" onClick={() => setImportOpen(false)} disabled={importing}>
                    {t("common.cancel")}
                  </Button>
                  <Button
                    onClick={handleImport}
                    disabled={importing || importFiles.length === 0 || !importJobId || (isSingleFile && !importFileName.trim())}
                    className="bg-[#5C1A0B] hover:bg-[#5C1A0B]/90 text-white"
                  >
                    {importing ? (
                      <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> {importProgress || t("dash.uploadingEllipsis")}</>
                    ) : isSingleReceiptFlow ? (
                      isScannable(firstFile) 
                        ? <><ScanLine className="mr-2 h-4 w-4" /> {t("dash.scanImport")}</>
                        : <><Receipt className="mr-2 h-4 w-4" /> {t("dash.enterDetailsImport")}</>
                    ) : importFiles.length > 1 ? (
                      <><Upload className="mr-2 h-4 w-4" /> {t("dash.importNFiles", { count: importFiles.length })}</>
                    ) : (
                      <><Upload className="mr-2 h-4 w-4" /> {t("dash.import")}</>
                    )}
                  </Button>
                </>
              )}
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={reqOpen} onOpenChange={(open) => { if (!open && !reqSending) setReqOpen(false); }}>
        <DialogContent className="sm:max-w-md max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <LinkIcon className="h-5 w-5" /> {t("dash.reqDialogTitle")}
            </DialogTitle>
          </DialogHeader>

          {reqLink ? (
            <div className="space-y-4 py-2">
              <p className="text-sm text-muted-foreground">
                {t("dash.reqShareDesc")}
              </p>
              <div className="flex items-center gap-2">
                <Input
                  value={reqLink}
                  readOnly
                  className="text-xs font-mono"
                  onClick={(e) => (e.target as HTMLInputElement).select()}
                />
                <Button
                  size="sm"
                  variant="outline"
                  onClick={copyReqLink}
                  className="shrink-0"
                >
                  {reqCopied ? <Check className="h-4 w-4 text-green-600" /> : <Copy className="h-4 w-4" />}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {t("dash.reqSubmittedNote")}
              </p>
            </div>
          ) : (
            <div className="space-y-4 py-2">
              <p className="text-sm text-muted-foreground">
                {t("dash.reqGenerateDesc")}
              </p>
              <div>
                <Label htmlFor="req-email">{t("dash.reqEmailLabel")}</Label>
                <Input
                  id="req-email"
                  type="email"
                  placeholder={t("dash.reqEmailPh")}
                  value={reqEmail}
                  onChange={(e) => setReqEmail(e.target.value)}
                  className="mt-1"
                />
                <p className="text-xs text-muted-foreground mt-1">
                  {t("dash.reqEmailHint")}
                </p>
              </div>
            </div>
          )}

          <DialogFooter>
            {reqLink ? (
              <Button onClick={() => setReqOpen(false)}>{t("dash.reqDone")}</Button>
            ) : (
              <>
                <Button variant="outline" onClick={() => setReqOpen(false)} disabled={reqSending}>{t("common.cancel")}</Button>
                <Button
                  onClick={handleSendReq}
                  disabled={reqSending}
                  className="bg-[#5C1A0B] hover:bg-[#5C1A0B]/90 text-white"
                >
                  {reqSending ? (
                    <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t("dash.generating")}</>
                  ) : (
                    <><Send className="mr-2 h-4 w-4" /> {t("dash.generateLink")}</>
                  )}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </motion.div>
  );
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const base64 = result.split(",")[1];
      resolve(base64);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}
