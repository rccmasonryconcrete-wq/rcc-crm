import { useState, useRef, useEffect } from "react";
import {
  useListJobs,
  useDeleteJob,
  getListJobsQueryKey,
  useListClients,
  useAssignLead,
  useUpdateJob,
  useCreateJobExpense,
  useDeleteJobExpense,
  useUploadJobDocument,
  useDeleteJobDocument,
  useUploadJobPhoto,
  useDeleteJobPhoto,
  getListPendingScheduleLeadsQueryKey,
  getListScheduleEntriesQueryKey,
  useUpdateLead,
  getListInvoicesQueryKey,
  getListRtpLeadsQueryKey,
  useListAwaitingPermitLeads,
  ApiError,
  type StaleWriteConflict,
  type Job,
  type LeadAssignment,
} from "@workspace/api-client-react";
import { useQueryClient, useQuery, useMutation } from "@tanstack/react-query";
import { invalidateCustomerData } from "@/lib/queryInvalidation";
import { isJobInProgress, statusAfterReschedule, todayLocalDate } from "@/lib/jobStatus";
import { useSearch, useLocation } from "wouter";
import { PageHeader } from "@/components/layout";
import { useT, useLocaleFormatters, getCurrentLocale } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Trash2, MapPin, Camera, Receipt, DollarSign, Upload, X, Loader2, ImageIcon, Plus, Search, Phone, Mail, FileText, Building2, CalendarDays, FolderOpen, File, Download, Eye, ZoomIn, UserPlus, User, ShieldAlert, ShieldCheck, CheckCircle2, AlertTriangle, RotateCcw, Clock, Circle, Send, CheckCheck } from "lucide-react";
import { apiSend } from "@/lib/api";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { openServerDoc } from "@/lib/open-server-doc";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { motion } from "framer-motion";
import AwaitingPermitTab from "@/components/awaiting-permit-tab";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const MAX_IMAGE_DIMENSION = 1600;

// "HH:MM" (24h, as stored on the job) -> "h:MM AM/PM" for card display.
function formatArrivalLabel(value: string): string {
  const m = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) return value;
  const h = Number(m[1]);
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m[2]} ${suffix}`;
}
const IMAGE_QUALITY = 0.8;

function compressImage(file: File): Promise<File> {
  return new Promise((resolve) => {
    if (!file.type.startsWith("image/") || file.type === "image/gif") {
      resolve(file);
      return;
    }

    const timeout = setTimeout(() => resolve(file), 10000);

    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      clearTimeout(timeout);
      URL.revokeObjectURL(url);
      let { width, height } = img;
      if (width <= MAX_IMAGE_DIMENSION && height <= MAX_IMAGE_DIMENSION && file.size < 500_000) {
        resolve(file);
        return;
      }
      if (width > height && width > MAX_IMAGE_DIMENSION) {
        height = Math.round(height * (MAX_IMAGE_DIMENSION / width));
        width = MAX_IMAGE_DIMENSION;
      } else if (height > MAX_IMAGE_DIMENSION) {
        width = Math.round(width * (MAX_IMAGE_DIMENSION / height));
        height = MAX_IMAGE_DIMENSION;
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) { resolve(file); return; }
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(new globalThis.File([blob], file.name, { type: "image/jpeg" }));
          } else {
            resolve(file);
          }
        },
        "image/jpeg",
        IMAGE_QUALITY,
      );
    };
    img.onerror = () => { clearTimeout(timeout); URL.revokeObjectURL(url); resolve(file); };
    img.src = url;
  });
}

function fileUrl(driveFileId: string | null, objectPath: string | null): string {
  if (driveFileId) return `${BASE}/api/drive/files/${driveFileId}`;
  if (objectPath) return `${BASE}/api/storage/objects${objectPath}`;
  return "";
}

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}/api${path}`, {
    headers: { "Content-Type": "application/json", ...(options?.headers ?? {}) },
    ...options,
  });
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `Request failed (${res.status})`);
  return body;
}

interface Photo {
  id: number;
  objectPath: string | null;
  driveFileId: string | null;
  caption: string | null;
  workerName: string | null;
  createdAt: string;
}

interface Expense {
  id: number;
  category: string;
  description: string;
  amount: string;
  date: string;
  receiptObjectPath: string | null;
  receiptDriveFileId: string | null;
  workerName: string | null;
  notes: string | null;
}

// Clocked-hours labor summary from GET /jobs/:id/labor. Informational job
// costing (time-clock hours × worker rate, OT premium prorated) — actual
// paid labor lives in payroll, so this is never added into the expense total.
interface JobLaborWorkerRow {
  workerId: number;
  workerName: string;
  classification: string | null;
  hourlyRate: string | null;
  totalMinutes: number;
  totalHours: number;
  regularHours: number;
  overtimeHours: number;
  cost: number | null;
}
interface JobLaborSummary {
  totalMinutes: number;
  totalHours: number;
  totalCost: number | null;
  costIncomplete: boolean;
  workers: JobLaborWorkerRow[];
}

// A likely-duplicate expense returned by POST /ai/check-duplicate-expense.
interface DuplicateCandidate {
  id: number;
  jobId: number;
  jobTitle: string | null;
  date: string;
  amount: string;
  category: string;
  description: string;
  score: number;
}

interface JobDoc {
  id: number;
  objectPath: string | null;
  driveFileId: string | null;
  fileName: string;
  fileType: string | null;
  category: string;
  notes: string | null;
  createdAt: string;
}

const DOC_CATEGORIES = [
  { value: "permit", tKey: "jobspage.cat.permit" },
  { value: "signed-quote", tKey: "jobspage.cat.signedQuote" },
  { value: "survey", tKey: "jobspage.cat.survey" },
  { value: "drawing", tKey: "jobspage.cat.drawing" },
  { value: "receipt", tKey: "jobspage.cat.receipt" },
  { value: "contract", tKey: "jobspage.cat.contract" },
  { value: "general", tKey: "jobspage.cat.general" },
];

const EXPENSE_CATEGORIES = [
  { value: "materials", tKey: "wd.cat.materials" },
  { value: "labor", tKey: "wd.cat.labor" },
  { value: "overhead", tKey: "wd.cat.overhead" },
  { value: "profit", tKey: "wd.cat.profit" },
  { value: "tax", tKey: "wd.cat.tax" },
];

const jobSchema = z.object({
  title: z.string().min(1, "Title is required"),
  clientId: z.coerce.number(),
  jobType: z.string().default("concrete"),
  status: z.string().default("pending"),
  description: z.string().optional(),
  address: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  squareFootage: z.coerce.number().optional().or(z.literal(0)),
  concreteDepth: z.coerce.number().optional().or(z.literal(0)),
  concreteMix: z.string().optional(),
  phase: z.string().optional(),
});

type JobFormValues = z.infer<typeof jobSchema>;

type JobsPageMode = "scheduled" | "in-progress";

export default function Jobs({ mode = "scheduled" }: { mode?: JobsPageMode } = {}) {
  const t = useT();
  const { formatCurrency } = useLocaleFormatters();
  const [searchQuery, setSearchQuery] = useState("");
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [expenseJobId, setExpenseJobId] = useState<number | null>(null);
  const [expenseTab, setExpenseTab] = useState<"photos" | "documents" | "expenses">("photos");
  const [addingExpense, setAddingExpense] = useState(false);
  const [expenseForm, setExpenseForm] = useState({ category: "materials", description: "", amount: "", date: new Date().toISOString().slice(0, 10), notes: "" });
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [submittingExpense, setSubmittingExpense] = useState(false);
  // Fuzzy duplicate matches surfaced before saving an expense (task-429).
  // Non-empty means the entered expense looks like one already on file; the
  // form shows them and lets the user "Save anyway" or "Skip — already entered".
  const [dupCandidates, setDupCandidates] = useState<DuplicateCandidate[]>([]);
  const [checkingDup, setCheckingDup] = useState(false);
  // Receipt is held in component state until the user submits the expense —
  // the file isn't sent to Drive until POST /jobs/:jobId/expenses runs. That
  // way, dialog cancels, navigation, and network errors before submit can't
  // leak orphan Drive uploads.
  const [pendingReceiptFile, setPendingReceiptFile] = useState<File | null>(null);
  const [pendingPhotoFile, setPendingPhotoFile] = useState<File | null>(null);
  const [pendingPhotoPreview, setPendingPhotoPreview] = useState<string | null>(null);
  const [viewingMedia, setViewingMedia] = useState<{ url: string; caption: string; type: "image" | "pdf" | "other" } | null>(null);
  const [uploadingDoc, setUploadingDoc] = useState(false);
  const [docCategory, setDocCategory] = useState("general");
  const [docNotes, setDocNotes] = useState("");
  const [deletingJobId, setDeletingJobId] = useState<number | null>(null);
  const [scheduleJob, setScheduleJob] = useState<{ job: Job; date: string } | null>(null);
  const [completingJob, setCompletingJob] = useState<Job | null>(null);
  const [savingJob, setSavingJob] = useState(false);
  const [jobConflictOpen, setJobConflictOpen] = useState(false);
  const [reloadingJob, setReloadingJob] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const receiptInputRef = useRef<HTMLInputElement>(null);
  const docInputRef = useRef<HTMLInputElement>(null);

  const searchString = useSearch();
  const [, setLocation] = useLocation();

  // Scheduled Leads page tabs: the normal scheduled view vs the jobs whose
  // permit application is submitted and waiting on the city. The active tab
  // is driven by the "?tab=" query param so deep links (notifications, the
  // Operations page, bookmarks) can open Awaiting Permit directly and the
  // choice survives a refresh. Plain /jobs stays on Scheduled.
  const jobsTab: "scheduled" | "awaiting-permit" =
    mode === "scheduled" && new URLSearchParams(searchString).get("tab") === "awaiting-permit"
      ? "awaiting-permit"
      : "scheduled";
  const setJobsTab = (tab: "scheduled" | "awaiting-permit") => {
    setLocation(tab === "awaiting-permit" ? "/jobs?tab=awaiting-permit" : "/jobs", { replace: true });
  };
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const { data: jobs, isLoading } = useListJobs();
  // Awaiting-permit count for the tab badge (only relevant on the
  // Scheduled Leads view; the In Progress page has no tab bar).
  const { data: awaitingPermitLeads = [] } = useListAwaitingPermitLeads({
    query: { enabled: mode === "scheduled" },
  });
  const awaitingPermitJobCount = new Set(awaitingPermitLeads.map((l) => l.jobId)).size;
  const { data: clients } = useListClients();
  const deleteMutation = useDeleteJob();
  const assignMutation = useAssignLead();
  const updateJobMutation = useUpdateJob();
  const completeLeadMutation = useUpdateLead();
  const createExpenseMutation = useCreateJobExpense();
  const deleteExpenseMutation = useDeleteJobExpense();
  const uploadDocMutation = useUploadJobDocument();
  const deleteDocMutation = useDeleteJobDocument();
  const uploadPhotoMutation = useUploadJobPhoto();
  const deletePhotoMutation = useDeleteJobPhoto();

  type WorkerOption = { id: number; name: string; status?: string | null };
  const { data: workers = [] } = useQuery<WorkerOption[]>({
    queryKey: ["workers-active"],
    queryFn: async () => {
      const res = await fetch(`${BASE}/api/workers`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch workers");
      return res.json();
    },
  });
  const activeWorkers = workers.filter((w) => (w.status ?? "active") === "active");
  const workersById = new Map(workers.map((w) => [w.id, w] as const));

  const [assigningJob, setAssigningJob] = useState<Job | null>(null);
  // Multi-worker assignment: a scheduled-lead job can have any number of
  // workers, with one designated as the primary (foreman). Only the
  // primary sees pricing/payout in the worker portal.
  const [selectedWorkerIds, setSelectedWorkerIds] = useState<number[]>([]);
  const [primaryWorkerId, setPrimaryWorkerId] = useState<number | null>(null);

  function openAssignDialog(job: Job) {
    setAssigningJob(job);
    // Prefer the new `leadAssignedWorkers` array; fall back to the
    // legacy single-worker pointer so the dialog never opens empty for
    // an already-assigned job from older API responses.
    const existing: Array<{ workerId: number; isPrimary: boolean }> =
      job.leadAssignedWorkers && job.leadAssignedWorkers.length > 0
        ? job.leadAssignedWorkers
        : job.leadAssignedWorkerId
          ? [{ workerId: job.leadAssignedWorkerId, isPrimary: true }]
          : [];
    setSelectedWorkerIds(existing.map((a) => a.workerId));
    setPrimaryWorkerId(existing.find((a) => a.isPrimary)?.workerId ?? null);
  }

  function toggleAssignWorker(id: number) {
    setSelectedWorkerIds((prev) => {
      if (prev.includes(id)) {
        const next = prev.filter((w) => w !== id);
        setPrimaryWorkerId((cur) => (cur === id ? (next[0] ?? null) : cur));
        return next;
      }
      const next = [...prev, id];
      setPrimaryWorkerId((cur) => cur ?? id);
      return next;
    });
  }

  async function handleAssignWorker() {
    if (!assigningJob || !assigningJob.leadId) {
      toast({ title: t("jobspage.cannotAssign"), description: t("jobspage.notLinkedToLead"), variant: "destructive" });
      return;
    }
    if (selectedWorkerIds.length > 0 && (primaryWorkerId == null || !selectedWorkerIds.includes(primaryWorkerId))) {
      toast({ title: t("jobspage.pickPrimary"), description: t("jobspage.choosePrimaryHint"), variant: "destructive" });
      return;
    }
    try {
      await assignMutation.mutateAsync({
        id: assigningJob.leadId,
        data: {
          workerIds: selectedWorkerIds,
          primaryWorkerId: selectedWorkerIds.length > 0 ? primaryWorkerId : null,
        },
      });
      // Worker assignment hits the leads endpoint and the assigned worker
      // is shown on both the Lead Pipeline and the Scheduled Leads cards,
      // so refresh both lists (plus clients to be safe).
      invalidateCustomerData(queryClient);
      const count = selectedWorkerIds.length;
      toast({
        title: count === 0 ? t("jobspage.assignmentRemoved") : count === 1 ? t("jobspage.employeeAssigned") : t("jobspage.crewAssigned"),
        description: count === 0
          ? t("jobspage.noLongerAssigned")
          : count === 1
            ? t("jobspage.assignedTo", { name: workersById.get(selectedWorkerIds[0])?.name ?? t("jobspage.workerFallback") })
            : t("jobspage.assignedToCrew", { count, name: workersById.get(primaryWorkerId!)?.name ?? t("jobspage.workerFallback") }),
      });
      setAssigningJob(null);
    } catch (err: any) {
      toast({ title: t("status.error"), description: err?.message || t("jobspage.failedToAssign"), variant: "destructive" });
    }
  }

  const { data: photosData, isLoading: loadingPhotos } = useQuery<{ photos: Photo[]; updatedAt: string }>({
    queryKey: ["job-photos", expenseJobId],
    queryFn: () => apiFetch(`/jobs/${expenseJobId}/photos`) as unknown as Promise<{ photos: Photo[]; updatedAt: string }>,
    enabled: !!expenseJobId && expenseTab === "photos",
  });
  const photos = photosData?.photos;

  // Track the latest known job updatedAt locally so a sequence of photo
  // edits (upload → delete → upload) chains correctly without waiting for
  // the photos query to refetch in between. Roll forward on every successful
  // server response. Initialize from the photos GET, with the listJobs row
  // as a fallback while the photos query is loading.
  const photoUpdatedAtRef = useRef<string | null>(null);
  useEffect(() => {
    if (photosData?.updatedAt) photoUpdatedAtRef.current = photosData.updatedAt;
  }, [photosData?.updatedAt]);
  useEffect(() => {
    if (photoUpdatedAtRef.current) return;
    const job = (jobs ?? []).find((j: any) => j.id === expenseJobId);
    if (job?.updatedAt) photoUpdatedAtRef.current = job.updatedAt;
  }, [jobs, expenseJobId]);
  useEffect(() => {
    // Reset when switching jobs so we don't reuse another job's token.
    photoUpdatedAtRef.current = null;
  }, [expenseJobId]);

  function notifyPhotoStaleConflict(nextUpdatedAt?: unknown) {
    if (typeof nextUpdatedAt === "string") {
      photoUpdatedAtRef.current = nextUpdatedAt;
    }
    toast({
      title: t("jobspage.photosChangedElsewhere"),
      description: t("jobspage.photosChangedDesc"),
      variant: "destructive",
    });
    if (expenseJobId != null) {
      queryClient.invalidateQueries({ queryKey: ["job-photos", expenseJobId] });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
    }
  }

  const { data: expensesData, isLoading: loadingExpenses } = useQuery<{ expenses: Expense[]; updatedAt: string }>({
    queryKey: ["job-expenses", expenseJobId],
    queryFn: () => apiFetch(`/jobs/${expenseJobId}/expenses`) as unknown as Promise<{ expenses: Expense[]; updatedAt: string }>,
    enabled: !!expenseJobId && expenseTab === "expenses",
  });
  const expenses = expensesData?.expenses;

  // Clocked labor from the time clock: hours + estimated cost per worker for
  // this job. Informational job-costing — NOT part of the expense total
  // (actual paid labor is recorded via payroll).
  const { data: laborData, isLoading: loadingLabor } = useQuery<JobLaborSummary>({
    queryKey: ["job-labor", expenseJobId],
    queryFn: () => apiFetch(`/jobs/${expenseJobId}/labor`) as unknown as Promise<JobLaborSummary>,
    enabled: !!expenseJobId && expenseTab === "expenses",
  });

  // Mirror the photo / document concurrency token: track the latest known
  // job updatedAt so a sequence of expense edits chains correctly without
  // waiting for the expenses query to refetch in between.
  const expenseUpdatedAtRef = useRef<string | null>(null);
  useEffect(() => {
    if (expensesData?.updatedAt) expenseUpdatedAtRef.current = expensesData.updatedAt;
  }, [expensesData?.updatedAt]);
  useEffect(() => {
    if (expenseUpdatedAtRef.current) return;
    const job = (jobs ?? []).find((j: any) => j.id === expenseJobId);
    if (job?.updatedAt) expenseUpdatedAtRef.current = job.updatedAt;
  }, [jobs, expenseJobId]);
  useEffect(() => {
    expenseUpdatedAtRef.current = null;
  }, [expenseJobId]);

  function notifyExpenseStaleConflict(nextUpdatedAt?: unknown) {
    if (typeof nextUpdatedAt === "string") {
      expenseUpdatedAtRef.current = nextUpdatedAt;
    }
    toast({
      title: t("jobspage.expensesChangedElsewhere"),
      description: t("jobspage.expensesChangedDesc"),
      variant: "destructive",
    });
    if (expenseJobId != null) {
      queryClient.invalidateQueries({ queryKey: ["job-expenses", expenseJobId] });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
    }
  }

  const { data: documentsData, isLoading: loadingDocs } = useQuery<{ documents: JobDoc[]; updatedAt: string }>({
    queryKey: ["job-documents", expenseJobId],
    queryFn: () => apiFetch(`/jobs/${expenseJobId}/documents`) as unknown as Promise<{ documents: JobDoc[]; updatedAt: string }>,
    enabled: !!expenseJobId && expenseTab === "documents",
  });
  const documents = documentsData?.documents;

  // Mirror the photo concurrency token: track the latest known job
  // updatedAt so a sequence of document edits chains correctly without
  // waiting for the documents query to refetch in between.
  const docUpdatedAtRef = useRef<string | null>(null);
  useEffect(() => {
    if (documentsData?.updatedAt) docUpdatedAtRef.current = documentsData.updatedAt;
  }, [documentsData?.updatedAt]);
  useEffect(() => {
    if (docUpdatedAtRef.current) return;
    const job = (jobs ?? []).find((j: any) => j.id === expenseJobId);
    if (job?.updatedAt) docUpdatedAtRef.current = job.updatedAt;
  }, [jobs, expenseJobId]);
  useEffect(() => {
    docUpdatedAtRef.current = null;
  }, [expenseJobId]);

  function notifyDocStaleConflict(nextUpdatedAt?: unknown) {
    if (typeof nextUpdatedAt === "string") {
      docUpdatedAtRef.current = nextUpdatedAt;
    }
    toast({
      title: t("jobspage.docsChangedElsewhere"),
      description: t("jobspage.docsChangedDesc"),
      variant: "destructive",
    });
    if (expenseJobId != null) {
      queryClient.invalidateQueries({ queryKey: ["job-documents", expenseJobId] });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
    }
  }

  const form = useForm<JobFormValues>({
    resolver: zodResolver(jobSchema),
    defaultValues: { title: "", clientId: 0, jobType: "concrete", status: "pending", description: "", address: "", city: "", state: "", squareFootage: undefined, concreteDepth: undefined, concreteMix: "", phase: "prep" }
  });

  useEffect(() => {
    if (!jobs || jobs.length === 0) return;
    const params = new URLSearchParams(searchString);
    const editId = params.get("edit");
    const expensesId = params.get("expenses");
    if (editId) {
      const job = jobs.find((j: any) => j.id === Number(editId));
      if (job) {
        handleEdit(job);
        setLocation("/jobs", { replace: true });
      }
    } else if (expensesId) {
      // Legacy "?expenses=:id" → Job Folder.
      const job = jobs.find((j: any) => j.id === Number(expensesId));
      if (job) {
        setLocation(`/jobs/${job.id}/folder`, { replace: true });
      } else {
        setLocation("/jobs", { replace: true });
      }
    }
  }, [jobs, searchString]);

  const onSubmit = async (data: JobFormValues) => {
    if (!editingId) return;
    const editingJob = (jobs ?? []).find((j: any) => j.id === editingId);
    if (!editingJob?.updatedAt) {
      toast({ title: t("jobspage.failedToUpdateJob"), variant: "destructive" });
      return;
    }
    setSavingJob(true);
    try {
      await updateJobMutation.mutateAsync({
        id: editingId,
        data: { ...data, expectedUpdatedAt: editingJob.updatedAt },
      });

      // A job edit changes title/status/address/phase that are surfaced
      // on the Lead Pipeline cards too, so invalidate leads + jobs +
      // clients together.
      invalidateCustomerData(queryClient);
      toast({ title: t("jobspage.jobUpdated") });
      handleCloseDialog();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          setJobConflictOpen(true);
          return;
        }
      }
      toast({ title: t("jobspage.failedToUpdateJob"), variant: "destructive" });
    } finally {
      setSavingJob(false);
    }
  };

  const handleEdit = (job: any) => {
    setEditingId(job.id);
    form.reset({ title: job.title, clientId: job.clientId, jobType: job.jobType, status: job.status, description: job.description || "", address: job.address || "", city: job.city || "", state: job.state || "", squareFootage: job.squareFootage || undefined, concreteDepth: job.concreteDepth || undefined, concreteMix: job.concreteMix || "", phase: job.phase || "prep" });
    setIsDialogOpen(true);
  };

  const handleDelete = (id: number) => {
    setDeletingJobId(id);
  };

  // View an uploaded permit document. Fetch it in-context (admin cookie /
  // worker-token wrapper) rather than via a raw <a> navigation, which can
  // drop the session in a new tab / installed PWA and log the user out
  // with a 404. A missing file surfaces as an in-app toast.
  const [viewingPermitJobId, setViewingPermitJobId] = useState<number | null>(null);
  const handleViewPermit = async (job: Job) => {
    if (!job.permitDocDriveFileId || viewingPermitJobId === job.id) return;
    setViewingPermitJobId(job.id);
    try {
      const result = await openServerDoc({
        url: `${BASE}/api/drive/files/${job.permitDocDriveFileId}`,
        fetchInit: { credentials: "include" },
      });
      if (!result.ok) {
        toast({
          title: t("jobspage.permitViewFailed"),
          description: result.message,
          variant: "destructive",
        });
      }
    } finally {
      setViewingPermitJobId(null);
    }
  };

  const confirmComplete = () => {
    if (!completingJob) return;
    const job = completingJob;
    // The lead-completion path (PUT /leads/:id stage="completed") atomically
    // creates the draft invoice AND flips the linked job to "completed" — so
    // the card drops off Scheduled Leads and shows up under Invoicing in one
    // shot. Jobs created without a linked lead (no leadId) can't be invoiced
    // that way, so fall back to just marking the job completed.
    const onDone = () => {
      invalidateCustomerData(queryClient);
      queryClient.invalidateQueries({ queryKey: getListPendingScheduleLeadsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
      // Only the lead path creates a draft invoice; the no-lead fallback just
      // marks the job complete, so don't promise an invoice in that case.
      toast(
        job.leadId
          ? { title: t("jobspage.jobCompleted"), description: t("jobspage.jobCompletedDesc") }
          : { title: t("jobspage.jobCompleted"), description: t("jobspage.jobCompletedNoInvoiceDesc") },
      );
      setCompletingJob(null);
    };
    const onErr = () => {
      toast({ title: t("status.error"), description: t("jobspage.failedToCompleteJob"), variant: "destructive" });
      setCompletingJob(null);
    };
    if (job.leadId) {
      completeLeadMutation.mutate({ id: job.leadId, data: { stage: "completed" } }, { onSuccess: onDone, onError: onErr });
    } else {
      updateJobMutation.mutate(
        { id: job.id, data: { title: job.title, clientId: job.clientId, status: "completed", expectedUpdatedAt: job.updatedAt } },
        { onSuccess: onDone, onError: onErr },
      );
    }
  };

  const confirmDelete = () => {
    if (deletingJobId === null) return;
    deleteMutation.mutate({ id: deletingJobId }, {
      onSuccess: () => {
        // Deleting a job removes its corresponding row from the lead
        // pipeline view as well, so invalidate all customer-data caches.
        invalidateCustomerData(queryClient);
        toast({ title: t("jobspage.jobDeleted"), description: t("jobspage.jobDeletedDesc") });
        setDeletingJobId(null);
      },
      onError: () => {
        toast({ title: t("status.error"), description: t("jobspage.failedToDeleteJob"), variant: "destructive" });
        setDeletingJobId(null);
      },
    });
  };

  const handleCloseDialog = () => { setIsDialogOpen(false); setTimeout(() => { setEditingId(null); form.reset(); }, 200); };

  const openExpenses = (jobId: number) => { setExpenseJobId(jobId); setExpenseTab("photos"); setAddingExpense(false); };

  const handlePhotoSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const compressed = await compressImage(file);
    setPendingPhotoFile(compressed);
    setPendingPhotoPreview(URL.createObjectURL(compressed));
    if (photoInputRef.current) photoInputRef.current.value = "";
  };

  const cancelPhotoPreview = () => {
    if (pendingPhotoPreview) URL.revokeObjectURL(pendingPhotoPreview);
    setPendingPhotoFile(null);
    setPendingPhotoPreview(null);
  };

  const confirmPhotoUpload = async (label: "Before" | "After") => {
    if (!pendingPhotoFile || !expenseJobId) return;
    if (!photoUpdatedAtRef.current) {
      toast({ title: t("jobspage.jobNotLoaded"), variant: "destructive" });
      return;
    }
    setUploadingPhoto(true);
    try {
      const result = await uploadPhotoMutation.mutateAsync({
        jobId: expenseJobId,
        data: {
          file: pendingPhotoFile,
          caption: label,
          visibleToClient: "true",
          expectedUpdatedAt: photoUpdatedAtRef.current,
        },
      });
      photoUpdatedAtRef.current = result.updatedAt;
      queryClient.invalidateQueries({ queryKey: ["job-photos", expenseJobId] });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
      toast({ title: t("jobspage.photoUploaded", { label: t(label === "Before" ? "status.before" : "status.after") }) });
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyPhotoStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({ title: t("jobspage.uploadFailed"), description: err instanceof Error ? err.message : t("status.failed"), variant: "destructive" });
    } finally {
      setUploadingPhoto(false);
      cancelPhotoPreview();
    }
  };

  const handleReceiptSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawFile = e.target.files?.[0];
    if (receiptInputRef.current) receiptInputRef.current.value = "";
    if (!rawFile) return;
    // Stage the file in memory only — the Drive upload happens atomically as
    // part of the submit request, so abandoning the dialog can't leak files.
    setPendingReceiptFile(rawFile);
  };

  // Ask the backend whether this expense looks like one already on file.
  // Read-only; failures are swallowed so a hiccup never blocks saving.
  const checkDuplicateExpense = async (): Promise<DuplicateCandidate[]> => {
    const amountNum = Number(expenseForm.amount);
    if (!Number.isFinite(amountNum) || !expenseForm.date) return [];
    setCheckingDup(true);
    try {
      const body = await apiFetch("/ai/check-duplicate-expense", {
        method: "POST",
        body: JSON.stringify({
          amount: amountNum,
          date: expenseForm.date,
          category: expenseForm.category,
          description: expenseForm.description,
        }),
      }) as { candidates?: DuplicateCandidate[] };
      return Array.isArray(body.candidates) ? body.candidates : [];
    } catch {
      return [];
    } finally {
      setCheckingDup(false);
    }
  };

  const submitExpense = async (skipDupCheck = false) => {
    if (!expenseJobId || !expenseForm.description || !expenseForm.amount) return;
    if (!expenseUpdatedAtRef.current) {
      toast({ title: t("jobspage.jobNotLoaded"), variant: "destructive" });
      return;
    }
    // Before the first save attempt, cross-reference existing expenses and
    // surface likely duplicates for review. "Save anyway" re-invokes with
    // skipDupCheck so the confirmed save goes straight through.
    if (!skipDupCheck) {
      const candidates = await checkDuplicateExpense();
      if (candidates.length > 0) {
        setDupCandidates(candidates);
        return;
      }
    }
    setDupCandidates([]);
    setSubmittingExpense(true);
    try {
      const compressedReceipt = pendingReceiptFile
        ? await compressImage(pendingReceiptFile)
        : undefined;
      const result = await createExpenseMutation.mutateAsync({
        jobId: expenseJobId,
        data: {
          category: expenseForm.category,
          description: expenseForm.description,
          amount: Number(expenseForm.amount),
          date: expenseForm.date,
          notes: expenseForm.notes || null,
          expectedUpdatedAt: expenseUpdatedAtRef.current,
          ...(compressedReceipt ? { file: compressedReceipt } : {}),
        },
      });
      // The server short-circuits to a "skipped as duplicate" 200 when the
      // (company, date, amount, materials) tuple already matches an
      // existing expense — surface that as an informational toast rather
      // than treating it as a failure (and rather than silently pretending
      // a new row was logged).
      const skipBody = result as unknown as { skipped?: string; date?: string; amount?: string };
      if (skipBody?.skipped === "duplicate") {
        expenseUpdatedAtRef.current = result.updatedAt;
        setAddingExpense(false);
        setPendingReceiptFile(null);
        setDupCandidates([]);
        setExpenseForm({ category: "materials", description: "", amount: "", date: new Date().toISOString().slice(0, 10), notes: "" });
        toast({
          title: t("jobspage.duplicateReceiptSkipped"),
          description: t("jobspage.duplicateReceiptDesc", { date: skipBody.date ?? expenseForm.date, amount: `$${skipBody.amount ?? expenseForm.amount}` }),
        });
        return;
      }
      expenseUpdatedAtRef.current = result.updatedAt;
      queryClient.invalidateQueries({ queryKey: ["job-expenses", expenseJobId] });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
      setAddingExpense(false);
      setPendingReceiptFile(null);
      setDupCandidates([]);
      setExpenseForm({ category: "materials", description: "", amount: "", date: new Date().toISOString().slice(0, 10), notes: "" });
      toast({ title: t("jobspage.expenseLogged") });
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          // Server already cleaned up any staged Drive upload on conflict, so
          // just drop our local file reference too — a retry would otherwise
          // re-upload a stale file unnecessarily.
          setPendingReceiptFile(null);
          notifyExpenseStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({ title: t("jobspage.failedToSaveExpense"), description: err instanceof Error ? err.message : t("status.error"), variant: "destructive" });
    } finally {
      setSubmittingExpense(false);
    }
  };

  const deletePhoto = async (photoId: number) => {
    if (!expenseJobId) return;
    if (!photoUpdatedAtRef.current) {
      toast({ title: t("jobspage.jobNotLoaded"), variant: "destructive" });
      return;
    }
    try {
      const result = await deletePhotoMutation.mutateAsync({
        jobId: expenseJobId,
        id: photoId,
        params: { expectedUpdatedAt: photoUpdatedAtRef.current },
      });
      photoUpdatedAtRef.current = result.updatedAt;
      queryClient.invalidateQueries({ queryKey: ["job-photos", expenseJobId] });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyPhotoStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({ title: t("jobspage.deleteFailed"), description: err instanceof Error ? err.message : t("status.failed"), variant: "destructive" });
    }
  };

  const deleteExpense = async (expId: number) => {
    if (!expenseJobId) return;
    if (!expenseUpdatedAtRef.current) {
      toast({ title: t("jobspage.jobNotLoaded"), variant: "destructive" });
      return;
    }
    try {
      const result = await deleteExpenseMutation.mutateAsync({
        jobId: expenseJobId,
        id: expId,
        params: { expectedUpdatedAt: expenseUpdatedAtRef.current },
      });
      expenseUpdatedAtRef.current = result.updatedAt;
      queryClient.invalidateQueries({ queryKey: ["job-expenses", expenseJobId] });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyExpenseStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({ title: t("jobspage.deleteFailed"), description: err instanceof Error ? err.message : t("status.failed"), variant: "destructive" });
    }
  };

  const handleDocUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawFile = e.target.files?.[0];
    if (!rawFile || !expenseJobId) return;
    if (!docUpdatedAtRef.current) {
      toast({ title: t("jobspage.jobNotLoaded"), variant: "destructive" });
      if (docInputRef.current) docInputRef.current.value = "";
      return;
    }
    setUploadingDoc(true);
    try {
      const file = await compressImage(rawFile);
      const result = await uploadDocMutation.mutateAsync({
        jobId: expenseJobId,
        data: {
          file,
          fileName: rawFile.name,
          category: docCategory,
          notes: docNotes || undefined,
          expectedUpdatedAt: docUpdatedAtRef.current,
        },
      });
      docUpdatedAtRef.current = result.updatedAt;
      queryClient.invalidateQueries({ queryKey: ["job-documents", expenseJobId] });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
      setDocNotes("");
      setDocCategory("general");
      toast({ title: t("jobspage.documentUploaded") });
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyDocStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({ title: t("jobspage.uploadFailed"), description: err instanceof Error ? err.message : t("status.failed"), variant: "destructive" });
    } finally {
      setUploadingDoc(false);
      if (docInputRef.current) docInputRef.current.value = "";
    }
  };

  const deleteDocument = async (docId: number) => {
    if (!expenseJobId) return;
    if (!docUpdatedAtRef.current) {
      toast({ title: t("jobspage.jobNotLoaded"), variant: "destructive" });
      return;
    }
    try {
      const result = await deleteDocMutation.mutateAsync({
        jobId: expenseJobId,
        id: docId,
        params: { expectedUpdatedAt: docUpdatedAtRef.current },
      });
      docUpdatedAtRef.current = result.updatedAt;
      queryClient.invalidateQueries({ queryKey: ["job-documents", expenseJobId] });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyDocStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({ title: t("jobspage.deleteFailed"), description: err instanceof Error ? err.message : t("status.failed"), variant: "destructive" });
    }
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'completed': return 'bg-green-500/10 text-green-700 border-green-200';
      case 'in_progress': return 'bg-primary/10 text-primary border-primary/20';
      case 'scheduled': return 'bg-blue-500/10 text-blue-700 border-blue-200';
      default: return 'bg-muted text-muted-foreground border-border';
    }
  };

  const expenseJobTitle = jobs?.find(j => j.id === expenseJobId)?.title ?? "";
  const expenseTotal = (expenses ?? []).reduce((s, e) => s + Number(e.amount), 0);

  const filteredJobs = (jobs ?? [])
    .filter((job: Job) => {
      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase();
      // Strip non-alphanumerics so "RCC#4391", "rcc 4391", and "4391" all match.
      const qNorm = q.replace(/[^a-z0-9]/g, "");
      const rccNorm = (job.leadRccNumber || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      return (
        job.title?.toLowerCase().includes(q) ||
        job.clientName?.toLowerCase().includes(q) ||
        job.address?.toLowerCase().includes(q) ||
        job.leadAddress?.toLowerCase().includes(q) ||
        job.leadPhone?.toLowerCase().includes(q) ||
        job.leadEmail?.toLowerCase().includes(q) ||
        job.status?.toLowerCase().includes(q) ||
        job.jobType?.toLowerCase().includes(q) ||
        (qNorm && rccNorm && rccNorm.includes(qNorm))
      );
    })
    // Newest-created job/lead first (descending), oldest at the bottom.
    .sort(
      (a: Job, b: Job) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

  const today = todayLocalDate();
  // Date-driven partition shared by the two pages that render this component:
  //   - "in-progress": jobs whose start date is today or earlier
  //   - "scheduled":   everything else — future-dated jobs AND undated jobs
  //     (the latter surface in a "Ready to Schedule" section).
  // Every job lands in exactly one of the two lists, which keeps the page in
  // sync with the Operations launchpad counts (/jobs = total - inProgress).
  const visibleJobs = filteredJobs.filter((job: Job) =>
    mode === "in-progress" ? isJobInProgress(job, today) : !isJobInProgress(job, today),
  );
  // Split the scheduled list into undated ("Ready to Schedule") and dated jobs.
  // filter() preserves filteredJobs' newest-created-first order. In-progress
  // mode shows all its jobs together (no ready-to-schedule section).
  const readyToScheduleJobs =
    mode === "scheduled"
      ? visibleJobs.filter((job: Job) => !(job.startDate ?? "").trim())
      : [];
  const datedJobs =
    mode === "scheduled"
      ? visibleJobs.filter((job: Job) => !!(job.startDate ?? "").trim())
      : visibleJobs;

  // Reflect the persisted status of any jobs whose start date has arrived to
  // "in_progress" so the status badge matches where the job now lives. We
  // fire on EVERY visit to either jobs surface (Scheduled Leads *and* In
  // Progress) — not just /in-progress — so the persisted status stays in
  // sync by date even for users who never open the In Progress page. We pass
  // the browser-local `today` so the flip lines up exactly with the
  // date-driven partition above (a server-side flip would use UTC and could
  // mark a job in_progress a day before it moves off Scheduled Leads for
  // US-timezone users). Runs once per mount; the backend call is idempotent
  // and only refetches the list when it actually changed something.
  useEffect(() => {
    let cancelled = false;
    apiFetch("/jobs/advance-in-progress", {
      method: "POST",
      body: JSON.stringify({ today }),
    })
      .then((r) => {
        if (!cancelled && (r as { updated?: number })?.updated) {
          queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Pull a scheduled/in-progress job back into the RTP pipeline: the server
  // clears the start date, resets status to pending, and reverts the client's
  // scheduled leads to stage "rtp".
  const [movingBackJobId, setMovingBackJobId] = useState<number | null>(null);

  // Scheduled-leads prep checklist actions (share pay sheet with the
  // assigned sub, send the client a schedule update). Both hit untyped
  // endpoints that email and stamp a done-marker on the job.
  const [sharingPaySheetJobId, setSharingPaySheetJobId] = useState<number | null>(null);
  const [notifyingClientJobId, setNotifyingClientJobId] = useState<number | null>(null);
  const handleSharePaySheet = async (job: Job) => {
    setSharingPaySheetJobId(job.id);
    try {
      await apiSend(`/jobs/${job.id}/share-pay-sheet`, "POST");
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
      toast({ title: t("jobspage.paySheetSharedToast") });
    } catch (err) {
      toast({
        title: t("jobspage.paySheetShareFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setSharingPaySheetJobId(null);
    }
  };
  const handleNotifyClientSchedule = async (job: Job) => {
    setNotifyingClientJobId(job.id);
    try {
      await apiSend(`/jobs/${job.id}/notify-client-schedule`, "POST");
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
      toast({ title: t("jobspage.clientUpdatedToast") });
    } catch (err) {
      toast({
        title: t("jobspage.clientUpdateFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setNotifyingClientJobId(null);
    }
  };

  // In-progress checklist actions. "50% deposit paid" is derived from the
  // Payment Tracker sum the jobs list now returns (depositsTotal vs. half
  // the job's total value); the Record payment dialog appends a tracker row.
  // "Arrival time" is a plain stored value set via an untyped endpoint.
  const [recordDepositJob, setRecordDepositJob] = useState<Job | null>(null);
  const [depositAmount, setDepositAmount] = useState("");
  const [depositNote, setDepositNote] = useState("");
  const [savingDeposit, setSavingDeposit] = useState(false);
  const [arrivalJob, setArrivalJob] = useState<Job | null>(null);
  const [arrivalTimeInput, setArrivalTimeInput] = useState("");
  const [savingArrival, setSavingArrival] = useState(false);
  // One-tap "email the client their crew arrival time" (mirrors the
  // Scheduled checklist's Send update button — emails and stamps a
  // done-marker on the job).
  const [notifyingArrivalJobId, setNotifyingArrivalJobId] = useState<number | null>(null);
  const handleNotifyClientArrival = async (job: Job) => {
    setNotifyingArrivalJobId(job.id);
    try {
      await apiSend(`/jobs/${job.id}/notify-client-arrival`, "POST");
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
      toast({ title: t("jobspage.arrivalNotifiedToast") });
    } catch (err) {
      toast({
        title: t("jobspage.arrivalNotifyFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setNotifyingArrivalJobId(null);
    }
  };

  const submitRecordDeposit = async () => {
    if (!recordDepositJob) return;
    const amount = Number(depositAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast({ title: t("jobspage.invalidPaymentAmount"), variant: "destructive" });
      return;
    }
    setSavingDeposit(true);
    try {
      await apiSend(`/jobs/${recordDepositJob.id}/deposits`, "POST", {
        amount,
        receivedDate: todayLocalDate(),
        note: depositNote.trim() || undefined,
      });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
      queryClient.invalidateQueries({ queryKey: ["job-deposits", recordDepositJob.id] });
      toast({ title: t("jobspage.paymentRecorded") });
      setRecordDepositJob(null);
      setDepositAmount("");
      setDepositNote("");
    } catch (err) {
      toast({
        title: t("jobspage.paymentRecordFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setSavingDeposit(false);
    }
  };

  const submitArrivalTime = async () => {
    if (!arrivalJob) return;
    if (!arrivalTimeInput.trim()) {
      toast({ title: t("jobspage.arrivalTimeRequired"), variant: "destructive" });
      return;
    }
    setSavingArrival(true);
    try {
      await apiSend(`/jobs/${arrivalJob.id}/arrival-time`, "POST", { arrivalTime: arrivalTimeInput.trim() });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
      toast({ title: t("jobspage.arrivalSaved") });
      setArrivalJob(null);
      setArrivalTimeInput("");
    } catch (err) {
      toast({
        title: t("jobspage.arrivalSaveFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setSavingArrival(false);
    }
  };

  const handleMoveBackToRtp = async (job: Job) => {
    if (movingBackJobId) return;
    if (!confirm(t("jobspage.moveBackToRtpConfirm", { title: job.title }))) return;
    setMovingBackJobId(job.id);
    try {
      const res = await fetch(`${BASE}/api/jobs/${job.id}/move-back-to-rtp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || "Failed to move job back to RTP");
      }
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListPendingScheduleLeadsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListScheduleEntriesQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListRtpLeadsQueryKey() });
      toast({ title: t("jobspage.movedBackToRtp"), description: t("jobspage.movedBackToRtpDesc", { title: job.title }) });
    } catch (err) {
      toast({
        title: t("jobspage.couldNotMoveBackToRtp"),
        description: err instanceof Error ? err.message : t("status.failed"),
        variant: "destructive",
      });
    } finally {
      setMovingBackJobId(null);
    }
  };

  // Schedule an existing job (one that has no start date yet) by setting its
  // startDate. Unlike handleScheduleNow this updates the job in place rather
  // than creating one from a lead — setting startDate alone makes exactly one
  // virtual calendar entry; we deliberately do NOT add a schedule row.
  const handleScheduleJob = (job: Job, startDate: string) => {
    // A job that already has a start date is being rescheduled; one without
    // is being scheduled for the first time. Both just set startDate (no
    // schedule row), but the messaging differs.
    const isReschedule = !!(job.startDate ?? "").trim();
    updateJobMutation.mutate(
      {
        id: job.id,
        data: {
          title: job.title,
          clientId: job.clientId,
          // jobType and status MUST be echoed back: the update schema
          // defaults them ("concrete"/"pending") when omitted, which would
          // silently reset them on a schedule/reschedule.
          jobType: job.jobType,
          status: statusAfterReschedule(job, startDate),
          startDate: startDate || null,
          expectedUpdatedAt: job.updatedAt,
        },
      },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
          queryClient.invalidateQueries({ queryKey: getListPendingScheduleLeadsQueryKey() });
          queryClient.invalidateQueries({ queryKey: getListScheduleEntriesQueryKey() });
          setScheduleJob(null);
          toast({
            title: isReschedule ? t("jobspage.jobRescheduled") : t("jobspage.jobScheduled"),
            description: isReschedule
              ? t("jobspage.jobRescheduledDesc", { title: job.title })
              : t("jobspage.jobScheduledDesc", { title: job.title }),
          });
          setLocation(`${BASE}/schedule`);
        },
        onError: (err) => {
          if (err instanceof ApiError && err.status === 409) {
            const body = err.data as StaleWriteConflict | null;
            if (body?.code === "stale_write") {
              setScheduleJob(null);
              setJobConflictOpen(true);
              return;
            }
          }
          toast({
            title: isReschedule ? t("jobspage.couldNotRescheduleJob") : t("jobspage.couldNotScheduleJob"),
            description: err instanceof Error ? err.message : t("status.failed"),
            variant: "destructive",
          });
        },
      },
    );
  };

  const renderJobCard = (job: Job, readyToSchedule: boolean) => (
    <Card
      key={job.id}
      className={`cursor-pointer hover:shadow-lg transition-shadow rounded-2xl overflow-hidden ${
        readyToSchedule
          ? "border-2 border-dashed border-amber-300 bg-amber-50/30"
          : "border-border/50"
      }`}
      onClick={() =>
        readyToSchedule
          ? setScheduleJob({ job, date: (job.startDate ?? "").trim() || job.leadProjectedStartDate || new Date().toISOString().slice(0, 10) })
          : setLocation(`/jobs/${job.id}/folder`)
      }
      data-testid={`card-job-${job.id}`}
    >
      <div className={`px-4 py-3 flex items-center justify-between border-b ${readyToSchedule ? "bg-amber-100/60 border-amber-200/60" : "bg-primary/5 border-border/30"}`}>
        <div className="flex items-center gap-2 min-w-0">
          <FolderOpen className={`h-5 w-5 shrink-0 ${readyToSchedule ? "text-amber-700" : "text-primary"}`} />
          <span className="font-semibold text-sm truncate">{job.leadRccNumber ? `RCC# ${job.leadRccNumber}` : job.title}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0" onClick={e => e.stopPropagation()}>
          <button
            onClick={() => setLocation(`/jobs/${job.id}/folder`)}
            className="h-7 w-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
            title={t("jobspage.openJobFolder")}
            data-testid={`button-open-folder-${job.id}`}
          >
            <FolderOpen className="h-3.5 w-3.5" />
          </button>
          {!readyToSchedule && (
            <button
              onClick={() => setScheduleJob({ job, date: (job.startDate ?? "").trim() || job.leadProjectedStartDate || new Date().toISOString().slice(0, 10) })}
              className="h-7 w-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
              title={t("jobspage.reschedule")}
              data-testid={`button-reschedule-job-${job.id}`}
            >
              <CalendarDays className="h-3.5 w-3.5" />
            </button>
          )}
          {!readyToSchedule && (
            <button
              onClick={() => void handleMoveBackToRtp(job)}
              disabled={movingBackJobId === job.id}
              className="h-7 w-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-amber-700 hover:bg-amber-100 transition-colors"
              title={t("jobspage.moveBackToRtp")}
              data-testid={`button-move-back-rtp-${job.id}`}
            >
              {movingBackJobId === job.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
            </button>
          )}
          {job.estimateId && (
            <button
              onClick={() => setLocation(`/view-quote/${job.estimateId}`)}
              className="h-7 w-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
              title={t("jobspage.viewQuote")}
            >
              <FileText className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            onClick={() => openAssignDialog(job)}
            className="h-7 w-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
            title={t("jobspage.assignToEmployee")}
            data-testid={`button-assign-job-${job.id}`}
          >
            <UserPlus className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={() => setCompletingJob(job)}
            className="h-7 w-7 rounded-lg flex items-center justify-center text-green-600 hover:text-green-700 hover:bg-green-100 transition-colors"
            title={t("jobspage.completeJob")}
            data-testid={`button-complete-job-${job.id}`}
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={() => handleDelete(job.id)}
            className="h-7 w-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
            title={t("btn.delete")}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      <CardContent className="p-4 space-y-2">
        <div className="flex items-center gap-1.5">
          <span className="font-medium text-foreground text-sm">{job.clientName}</span>
          {mode === "scheduled" && !!(job as any).depositEmailSentAt && (
            <span
              className="inline-flex items-center shrink-0 text-sky-500"
              title={t("jobspage.depositEmailSent")}
              aria-label={t("jobspage.depositEmailSent")}
              data-testid={`icon-deposit-email-sent-${job.id}`}
            >
              <CheckCheck className="w-4 h-4" />
            </span>
          )}
        </div>
        {job.leadCompany && (
          <div className="text-xs text-muted-foreground flex items-center">
            <Building2 className="h-3 w-3 mr-1.5 shrink-0" /> {job.leadCompany}
          </div>
        )}
        <div className="text-xs text-muted-foreground flex items-center">
          <MapPin className="h-3 w-3 mr-1.5 shrink-0" /> {job.address || t("jobspage.noAddress")}
        </div>
        {job.leadPhone && (
          <div className="text-xs text-muted-foreground flex items-center">
            <Phone className="h-3 w-3 mr-1.5 shrink-0" /> {job.leadPhone}
          </div>
        )}
        {job.leadProjectedStartDate && (
          <div className="text-xs text-muted-foreground flex items-center">
            <CalendarDays className="h-3 w-3 mr-1.5 shrink-0" /> {t("jobspage.start", { date: job.leadProjectedStartDate })}
          </div>
        )}
        {job.leadRccNumber && (
          <div className="text-xs text-muted-foreground">RCC# {job.leadRccNumber}</div>
        )}
        {job.leadAssignedWorkers && job.leadAssignedWorkers.length > 0 ? (
          <div className="flex items-center gap-1.5 text-xs flex-wrap">
            <User className="h-3 w-3 text-blue-500 shrink-0" />
            {job.leadAssignedWorkers.map((a: LeadAssignment) => (
              <Badge
                key={a.workerId}
                className={`${
                  a.isPrimary
                    ? "bg-blue-100 text-blue-800 hover:bg-blue-100 dark:bg-blue-900/40 dark:text-blue-300"
                    : "bg-secondary text-muted-foreground hover:bg-secondary"
                } text-[10px] font-medium`}
                data-testid={`badge-assigned-${job.id}-${a.workerId}`}
              >
                {a.workerName ?? workersById.get(a.workerId)?.name ?? `#${a.workerId}`}
                {a.isPrimary && <span className="ml-1">★</span>}
              </Badge>
            ))}
          </div>
        ) : job.leadAssignedWorkerId && workersById.get(job.leadAssignedWorkerId) && (
          <div className="flex items-center gap-1.5 text-xs">
            <User className="h-3 w-3 text-blue-500 shrink-0" />
            <Badge className="bg-blue-100 text-blue-800 hover:bg-blue-100 dark:bg-blue-900/40 dark:text-blue-300 text-[10px] font-medium" data-testid={`badge-assigned-${job.id}`}>
              {workersById.get(job.leadAssignedWorkerId)!.name}
            </Badge>
          </div>
        )}
        {mode === "scheduled" && (() => {
          // RTP-style prep checklist: each row shows done/not-done plus a
          // button that performs the task. "Contractor assigned" and "Lead
          // scheduled" are derived; the two email stamps come from the job.
          const j = job as any;
          const contractorAssigned =
            (j.leadAssignedWorkers?.length ?? 0) > 0 || !!j.leadAssignedWorkerId;
          const leadScheduled = !!(job.startDate ?? "").trim();
          const paySheetShared = !!j.subPaySheetSharedAt;
          const clientUpdated = !!j.clientScheduleNotifiedAt;
          const mark = (done: boolean) =>
            done ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" />
            ) : (
              <Circle className="h-4 w-4 shrink-0 text-muted-foreground/40" />
            );
          return (
            <div
              className="space-y-2 pt-2 border-t border-border/30"
              onClick={(e) => e.stopPropagation()}
              data-testid={`checklist-scheduled-${job.id}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-sm font-medium">
                  {mark(contractorAssigned)} {t("jobspage.chkContractorAssigned")}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 text-xs"
                  onClick={() => openAssignDialog(job)}
                  data-testid={`button-chk-assign-${job.id}`}
                >
                  <UserPlus className="h-3 w-3" /> {t("jobspage.chkAssignBtn")}
                </Button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-sm font-medium">
                  {mark(paySheetShared)} {t("jobspage.chkPaySheetShared")}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 text-xs"
                  disabled={!contractorAssigned || sharingPaySheetJobId === job.id}
                  title={!contractorAssigned ? t("jobspage.chkAssignFirst") : undefined}
                  onClick={() => void handleSharePaySheet(job)}
                  data-testid={`button-chk-share-paysheet-${job.id}`}
                >
                  {sharingPaySheetJobId === job.id ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Send className="h-3 w-3" />
                  )}{" "}
                  {t("jobspage.chkShareBtn")}
                </Button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-sm font-medium">
                  {mark(leadScheduled)} {t("jobspage.chkLeadScheduled")}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 text-xs"
                  onClick={() => setScheduleJob({ job, date: (job.startDate ?? "").trim() || job.leadProjectedStartDate || new Date().toISOString().slice(0, 10) })}
                  data-testid={`button-chk-schedule-${job.id}`}
                >
                  <CalendarDays className="h-3 w-3" /> {t("jobspage.chkScheduleBtn")}
                </Button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-sm font-medium">
                  {mark(clientUpdated)} {t("jobspage.chkClientUpdated")}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 text-xs"
                  disabled={!leadScheduled || notifyingClientJobId === job.id}
                  title={!leadScheduled ? t("jobspage.chkScheduleFirst") : undefined}
                  onClick={() => void handleNotifyClientSchedule(job)}
                  data-testid={`button-chk-notify-client-${job.id}`}
                >
                  {notifyingClientJobId === job.id ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Mail className="h-3 w-3" />
                  )}{" "}
                  {t("jobspage.chkUpdateBtn")}
                </Button>
              </div>
            </div>
          );
        })()}
        {mode === "in-progress" && (() => {
          // RTP-style checklist for jobs already underway: has the client
          // paid half yet, when does the crew arrive, and wrap it up.
          // "50% deposit paid" derives from the Payment Tracker sum; with no
          // quote total on file, any recorded payment counts (same
          // convention as the RTP 25% box).
          const j = job as any;
          const total = job.totalValue != null ? Number(job.totalValue) : 0;
          const paid = j.depositsTotal != null ? Number(j.depositsTotal) : 0;
          const goal = total > 0 ? total / 2 : null;
          const depositPaid = goal != null ? paid >= goal : paid > 0;
          const arrival = typeof j.arrivalTime === "string" ? j.arrivalTime.trim() : "";
          const mark = (done: boolean) =>
            done ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600" />
            ) : (
              <Circle className="h-4 w-4 shrink-0 text-muted-foreground/40" />
            );
          return (
            <div
              className="space-y-2 pt-2 border-t border-border/30"
              onClick={(e) => e.stopPropagation()}
              data-testid={`checklist-inprogress-${job.id}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-sm font-medium">
                  {mark(depositPaid)}
                  <span className="flex flex-col">
                    <span>{t("jobspage.chkDepositPaid")}</span>
                    {goal != null && (
                      <span className="text-[10px] font-normal text-muted-foreground">
                        {t("jobspage.chkDepositProgress", {
                          paid: `$${paid.toLocaleString()}`,
                          goal: `$${goal.toLocaleString()}`,
                        })}
                      </span>
                    )}
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 text-xs"
                  onClick={() => { setDepositAmount(""); setDepositNote(""); setRecordDepositJob(job); }}
                  data-testid={`button-chk-record-deposit-${job.id}`}
                >
                  <DollarSign className="h-3 w-3" /> {t("jobspage.chkRecordBtn")}
                </Button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-sm font-medium">
                  {mark(!!arrival)}
                  <span>
                    {t("jobspage.chkArrivalTime")}
                    {arrival && (
                      <span className="ml-1 font-normal text-muted-foreground">
                        · {formatArrivalLabel(arrival)}
                      </span>
                    )}
                  </span>
                </span>
                <span className="flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1 text-xs"
                    onClick={() => { setArrivalTimeInput(arrival || "08:00"); setArrivalJob(job); }}
                    data-testid={`button-chk-arrival-${job.id}`}
                  >
                    <Clock className="h-3 w-3" /> {t("jobspage.chkSetTimeBtn")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1 text-xs"
                    disabled={!arrival || notifyingArrivalJobId === job.id}
                    title={!arrival ? t("jobspage.chkSetTimeFirst") : undefined}
                    onClick={() => void handleNotifyClientArrival(job)}
                    data-testid={`button-chk-notify-arrival-${job.id}`}
                  >
                    {notifyingArrivalJobId === job.id ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Mail className="h-3 w-3" />
                    )}{" "}
                    {j.arrivalNotifiedAt ? t("jobspage.chkEmailedBtn") : t("jobspage.chkEmailClientBtn")}
                  </Button>
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-sm font-medium">
                  {mark(job.status === "completed")} {t("jobspage.chkJobComplete")}
                </span>
                <Button
                  size="sm"
                  className="h-7 gap-1 text-xs bg-green-600 text-white hover:bg-green-700"
                  onClick={() => setCompletingJob(job)}
                  data-testid={`button-chk-complete-${job.id}`}
                >
                  <CheckCircle2 className="h-3 w-3" /> {t("jobspage.chkCompleteBtn")}
                </Button>
              </div>
            </div>
          );
        })()}
        <div className="flex items-center gap-2 pt-1 border-t border-border/30 flex-wrap">
          {readyToSchedule && (
            <Badge
              variant="outline"
              className="text-[10px] bg-amber-100 text-amber-800 border-amber-300 flex items-center gap-1"
              data-testid={`badge-ready-to-schedule-${job.id}`}
            >
              <CalendarDays className="h-3 w-3" /> {t("jobspage.readyToScheduleBadge")}
            </Badge>
          )}
          <Badge variant="outline" className={`text-[10px] ${getStatusColor(job.status)}`}>{t(`jobspage.status.${job.status}`).toUpperCase()}</Badge>
          {job.permitNeeded && (
            job.permitCompletedAt ? (
              job.permitDocDriveFileId ? (
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); void handleViewPermit(job); }}
                  disabled={viewingPermitJobId === job.id}
                  title={t("jobspage.viewPermitComplete")}
                  data-testid={`badge-permit-complete-${job.id}`}
                >
                  <Badge
                    variant="outline"
                    className="text-[10px] bg-green-100 text-green-800 border-green-300 flex items-center gap-1 cursor-pointer hover:bg-green-200"
                  >
                    {viewingPermitJobId === job.id
                      ? <Loader2 className="h-3 w-3 animate-spin" />
                      : <ShieldCheck className="h-3 w-3" />} {t("jobspage.permitOnFile")}
                  </Badge>
                </button>
              ) : (
                <Badge
                  variant="outline"
                  className="text-[10px] bg-green-100 text-green-800 border-green-300 flex items-center gap-1"
                  data-testid={`badge-permit-complete-${job.id}`}
                >
                  <ShieldCheck className="h-3 w-3" /> {t("jobspage.permitOnFile")}
                </Badge>
              )
            ) : job.permitDocDriveFileId ? (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); void handleViewPermit(job); }}
                disabled={viewingPermitJobId === job.id}
                title={t("jobspage.viewPermit")}
                data-testid={`badge-permit-view-${job.id}`}
              >
                <Badge
                  variant="outline"
                  className="text-[10px] bg-yellow-100 text-yellow-900 border-yellow-300 flex items-center gap-1 cursor-pointer hover:bg-yellow-200"
                >
                  {viewingPermitJobId === job.id
                    ? <Loader2 className="h-3 w-3 animate-spin" />
                    : <ShieldCheck className="h-3 w-3" />} {t("jobspage.viewPermitBadge")}
                </Badge>
              </button>
            ) : (
              <Badge
                variant="outline"
                className="text-[10px] bg-yellow-100 text-yellow-900 border-yellow-300 flex items-center gap-1"
                data-testid={`badge-permit-needed-${job.id}`}
              >
                <ShieldAlert className="h-3 w-3" /> {t("jobspage.permitNeeded")}
              </Badge>
            )
          )}
          {job.totalValue && <span className="text-xs font-semibold text-foreground">${Number(job.totalValue).toLocaleString()}</span>}
        </div>
        {readyToSchedule && (
          <Button
            size="sm"
            onClick={(e) => { e.stopPropagation(); setScheduleJob({ job, date: (job.startDate ?? "").trim() || job.leadProjectedStartDate || new Date().toISOString().slice(0, 10) }); }}
            className="w-full mt-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white"
            data-testid={`button-schedule-job-${job.id}`}
          >
            <CalendarDays className="h-4 w-4 mr-1" />
            {t("jobspage.scheduleNow")}
          </Button>
        )}
      </CardContent>
    </Card>
  );

  // Tab bar shown at the top of the Scheduled Leads page only (the In
  // Progress view reuses this component without tabs).
  const tabBar = mode === "scheduled" && (
    <div className="mb-4 flex items-center gap-1 rounded-xl bg-muted p-1 w-fit" role="tablist">
      <button
        type="button"
        role="tab"
        aria-selected={jobsTab === "scheduled"}
        onClick={() => setJobsTab("scheduled")}
        className={`px-4 py-1.5 rounded-lg text-sm font-medium transition-colors ${
          jobsTab === "scheduled"
            ? "bg-background shadow text-foreground"
            : "text-muted-foreground hover:text-foreground"
        }`}
        data-testid="tab-jobs-scheduled"
      >
        {t("jobstabs.scheduled")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={jobsTab === "awaiting-permit"}
        onClick={() => setJobsTab("awaiting-permit")}
        className={`px-4 py-1.5 rounded-lg text-sm font-medium transition-colors inline-flex items-center gap-1.5 ${
          jobsTab === "awaiting-permit"
            ? "bg-background shadow text-foreground"
            : "text-muted-foreground hover:text-foreground"
        }`}
        data-testid="tab-jobs-awaiting-permit"
      >
        {t("jobstabs.awaitingPermit")}
        {awaitingPermitJobCount > 0 && (
          <span
            className="text-[10px] font-semibold rounded-full bg-sky-100 text-sky-700 px-1.5 py-0.5"
            data-testid="badge-awaiting-permit-count"
          >
            {awaitingPermitJobCount}
          </span>
        )}
      </button>
    </div>
  );

  // Awaiting Permit tab replaces the whole scheduled view (search, list,
  // dialogs) — those belong to the scheduled tab only.
  if (mode === "scheduled" && jobsTab === "awaiting-permit") {
    return (
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full">
        <PageHeader title={t("page.jobs.title")} description={t("awaitPermit.desc")} />
        {tabBar}
        <AwaitingPermitTab />
      </motion.div>
    );
  }

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full">
      <PageHeader
        title={mode === "in-progress" ? t("page.inProgress.title") : t("page.jobs.title")}
        description={mode === "in-progress" ? t("page.inProgress.desc") : t("page.jobs.desc")}
      />

      {tabBar}

      <div className="mb-4 relative max-w-sm">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
        <Input
          placeholder={t("form.searchByNameRcc")}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="pl-9"
        />
      </div>


      <Dialog open={!!scheduleJob} onOpenChange={(open) => { if (!open) setScheduleJob(null); }}>
        <DialogContent className="sm:max-w-[420px] rounded-2xl p-6 border-border/50 shadow-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader className="mb-2">
            <DialogTitle className="text-xl font-display">
              {(scheduleJob?.job.startDate ?? "").trim() ? t("jobspage.rescheduleJob") : t("jobspage.scheduleNow")}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-2">
            <label className="text-sm font-medium">{t("schedule.date")}</label>
            <Input
              type="date"
              value={scheduleJob?.date ?? ""}
              onChange={(e) => setScheduleJob((prev) => (prev ? { ...prev, date: e.target.value } : prev))}
              className="bg-background rounded-xl h-11"
              data-testid="input-schedule-job-date"
            />
          </div>
          <DialogFooter className="mt-4">
            <Button
              disabled={updateJobMutation.isPending || !scheduleJob?.date}
              onClick={() => { if (scheduleJob) handleScheduleJob(scheduleJob.job, scheduleJob.date); }}
              className="rounded-xl bg-amber-600 hover:bg-amber-700 text-white"
              data-testid="button-confirm-schedule-job"
            >
              {updateJobMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <CalendarDays className="h-4 w-4 mr-1" />}
              {updateJobMutation.isPending
                ? ((scheduleJob?.job.startDate ?? "").trim() ? t("jobspage.reschedulingJob") : t("jobspage.schedulingJob"))
                : ((scheduleJob?.job.startDate ?? "").trim() ? t("jobspage.reschedule") : t("jobspage.scheduleNow"))}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
        <DialogContent className="sm:max-w-[700px] rounded-2xl p-0 overflow-hidden border-border/50 shadow-2xl max-h-[90vh] flex flex-col">
          <div className="bg-secondary/50 p-6 border-b border-border/50 shrink-0">
            <DialogTitle className="text-2xl font-display">{t("jobspage.editJob")}</DialogTitle>
          </div>
          <form onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col flex-1 overflow-hidden">
            <div className="p-6 space-y-6 overflow-y-auto">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2 sm:col-span-2">
                  <label className="text-sm font-medium text-foreground">{t("jobspage.jobTitle")} *</label>
                  <Input {...form.register("title")} className="bg-background rounded-xl h-11" placeholder={t("jobspage.jobTitlePlaceholder")} />
                  {form.formState.errors.title && <p className="text-destructive text-xs">{form.formState.errors.title.message}</p>}
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">{t("jobspage.client")} *</label>
                  <Select onValueChange={(val) => form.setValue("clientId", Number(val))} value={form.watch("clientId") ? String(form.watch("clientId")) : undefined}>
                    <SelectTrigger className="bg-background rounded-xl h-11"><SelectValue placeholder={t("jobspage.selectClient")} /></SelectTrigger>
                    <SelectContent>{clients?.map(c => <SelectItem key={c.id} value={String(c.id)}>{c.firstName} {c.lastName}</SelectItem>)}</SelectContent>
                  </Select>
                  {form.formState.errors.clientId && <p className="text-destructive text-xs">{form.formState.errors.clientId.message}</p>}
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">{t("jobspage.status")}</label>
                  <Select onValueChange={(val) => form.setValue("status", val)} value={form.watch("status")}>
                    <SelectTrigger className="bg-background rounded-xl h-11"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="pending">{t("jobspage.status.pending")}</SelectItem>
                      <SelectItem value="scheduled">{t("jobspage.status.scheduled")}</SelectItem>
                      <SelectItem value="in_progress">{t("jobspage.status.in_progress")}</SelectItem>
                      <SelectItem value="on_hold">{t("jobspage.status.on_hold")}</SelectItem>
                      <SelectItem value="active">{t("jobspage.status.active")}</SelectItem>
                      <SelectItem value="completed">{t("jobspage.status.completed")}</SelectItem>
                      <SelectItem value="cancelled">{t("jobspage.status.cancelled")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="sm:col-span-2 py-2"><div className="h-px bg-border/50 w-full" /></div>
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">{t("jobspage.jobType")}</label>
                  <Select onValueChange={(val) => form.setValue("jobType", val)} value={form.watch("jobType")}>
                    <SelectTrigger className="bg-background rounded-xl h-11"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="concrete">{t("jobspage.type.concrete")}</SelectItem>
                      <SelectItem value="block">{t("jobspage.type.block")}</SelectItem>
                      <SelectItem value="pavers">{t("jobspage.type.pavers")}</SelectItem>
                      <SelectItem value="stamped">{t("jobspage.type.stamped")}</SelectItem>
                      <SelectItem value="repair">{t("jobspage.type.repair")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">{t("jobspage.phase")}</label>
                  <Select onValueChange={(val) => form.setValue("phase", val)} value={form.watch("phase")}>
                    <SelectTrigger className="bg-background rounded-xl h-11"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="prep">{t("jobspage.phase.prep")}</SelectItem>
                      <SelectItem value="pour">{t("jobspage.phase.pour")}</SelectItem>
                      <SelectItem value="cure">{t("jobspage.phase.cure")}</SelectItem>
                      <SelectItem value="finish">{t("jobspage.phase.finish")}</SelectItem>
                      <SelectItem value="cleanup">{t("jobspage.phase.cleanup")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">{t("jobspage.sqFootage")}</label>
                  <Input type="number" {...form.register("squareFootage")} className="bg-background rounded-xl h-11" placeholder="0" />
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">{t("jobspage.depthInches")}</label>
                  <Input type="number" step="0.5" {...form.register("concreteDepth")} className="bg-background rounded-xl h-11" placeholder="4" />
                </div>
                <div className="space-y-2 sm:col-span-2">
                  <label className="text-sm font-medium text-foreground">{t("jobspage.concreteMix")}</label>
                  <Input {...form.register("concreteMix")} className="bg-background rounded-xl h-11" placeholder={t("jobspage.concreteMixPlaceholder")} />
                </div>
                <div className="space-y-2 sm:col-span-2">
                  <label className="text-sm font-medium text-foreground">{t("form.address")}</label>
                  <Input {...form.register("address")} className="bg-background rounded-xl h-11" placeholder={t("jobspage.addressPlaceholder")} />
                </div>
              </div>
            </div>
            <DialogFooter className="p-6 border-t border-border/50 shrink-0 bg-background">
              <Button type="button" variant="outline" onClick={handleCloseDialog} className="rounded-xl h-11">{t("common.cancel")}</Button>
              <Button type="submit" disabled={savingJob} className="rounded-xl h-11 bg-primary">
                {savingJob ? t("jobspage.saving") : t("btn.saveChanges")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array(6).fill(0).map((_, i) => <Skeleton key={i} className="h-48 rounded-2xl" />)}
        </div>
      ) : visibleJobs.length === 0 ? (
        <div className="text-center py-16 text-muted-foreground">
          {searchQuery
            ? t("jobspage.noMatchingLeads")
            : mode === "in-progress"
              ? t("jobspage.noInProgress")
              : t("jobspage.noLeads")}
        </div>
      ) : visibleJobs.length === 0 ? null : mode === "scheduled" ? (
        <div className="space-y-6">
          {readyToScheduleJobs.length > 0 && (
            <div>
              <div className="flex items-center gap-2 mb-3">
                <CalendarDays className="h-4 w-4 text-amber-600" />
                <h2 className="text-sm font-semibold tracking-wide uppercase text-amber-700">{t("jobspage.readyToSchedule")}</h2>
                <Badge variant="outline" className="bg-amber-50 text-amber-800 border-amber-300 text-[10px]">
                  {readyToScheduleJobs.length}
                </Badge>
                <span className="text-xs text-muted-foreground ml-1">{t("jobspage.readyToScheduleHint")}</span>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {readyToScheduleJobs.map((job: Job) => renderJobCard(job, true))}
              </div>
            </div>
          )}
          {datedJobs.length > 0 && (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {datedJobs.map((job: Job) => renderJobCard(job, false))}
            </div>
          )}
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {visibleJobs.map((job: Job) => renderJobCard(job, false))}
        </div>
      )}

      {/* Job Folder Dialog */}
      <Dialog open={!!expenseJobId} onOpenChange={open => !open && setExpenseJobId(null)}>
        <DialogContent
          className="sm:max-w-[750px] rounded-2xl p-0 overflow-hidden border-border/50 shadow-2xl max-h-[90vh] flex flex-col"
          onInteractOutside={e => e.preventDefault()}
          onPointerDownOutside={e => e.preventDefault()}
        >
          <div className="bg-secondary/50 p-5 border-b border-border/50 shrink-0">
            <div className="flex items-center gap-2">
              <FolderOpen className="h-5 w-5 text-primary" />
              <DialogTitle className="text-xl font-display">{expenseJobTitle}</DialogTitle>
            </div>
            <div className="flex flex-wrap gap-2 mt-3">
              <button
                onClick={() => { setExpenseTab("photos"); setAddingExpense(false); }}
                className={`px-4 py-1.5 rounded-lg text-sm font-medium transition-colors ${expenseTab === "photos" ? "bg-primary text-white" : "bg-muted/50 text-muted-foreground hover:bg-muted"}`}
              >
                <Camera className="h-3.5 w-3.5 inline mr-1.5" />{t("jobspage.pictures")}
              </button>
              <button
                onClick={() => { setExpenseTab("documents"); setAddingExpense(false); }}
                className={`px-4 py-1.5 rounded-lg text-sm font-medium transition-colors ${expenseTab === "documents" ? "bg-primary text-white" : "bg-muted/50 text-muted-foreground hover:bg-muted"}`}
              >
                <FileText className="h-3.5 w-3.5 inline mr-1.5" />{t("jobspage.documents")}
              </button>
              <button
                onClick={() => { setExpenseTab("expenses"); setAddingExpense(false); }}
                className={`px-4 py-1.5 rounded-lg text-sm font-medium transition-colors ${expenseTab === "expenses" ? "bg-primary text-white" : "bg-muted/50 text-muted-foreground hover:bg-muted"}`}
              >
                <Receipt className="h-3.5 w-3.5 inline mr-1.5" />{t("jobspage.expenses")}
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-5">
            {/* ── PICTURES TAB ── */}
            {expenseTab === "photos" && (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <p className="text-sm text-muted-foreground">{t("jobspage.photosHint")}</p>
                  <Button size="sm" variant="outline" className="rounded-xl" disabled={uploadingPhoto || !!pendingPhotoPreview} onClick={() => photoInputRef.current?.click()}>
                    {uploadingPhoto ? <Loader2 className="h-4 w-4 animate-spin" /> : <Camera className="h-4 w-4 mr-1" />}
                    {uploadingPhoto ? t("common.uploading") : t("jobspage.addPhoto")}
                  </Button>
                </div>

                {pendingPhotoPreview && (
                  <div className="rounded-xl border-2 border-primary/30 bg-primary/5 p-4 space-y-3">
                    <div className="relative aspect-video rounded-lg overflow-hidden bg-muted max-h-48 mx-auto">
                      <img src={pendingPhotoPreview} alt={t("jobspage.previewAlt")} className="w-full h-full object-contain" />
                    </div>
                    <p className="text-center text-sm font-medium text-foreground">{t("jobspage.beforeOrAfter")}</p>
                    <div className="flex items-center justify-center gap-3">
                      <Button
                        size="sm"
                        variant="outline"
                        className="rounded-xl min-w-[100px] border-blue-300 text-blue-700 hover:bg-blue-50"
                        disabled={uploadingPhoto}
                        onClick={() => confirmPhotoUpload("Before")}
                      >
                        {uploadingPhoto ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : null}
                        {t("status.before")}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="rounded-xl min-w-[100px] border-green-300 text-green-700 hover:bg-green-50"
                        disabled={uploadingPhoto}
                        onClick={() => confirmPhotoUpload("After")}
                      >
                        {uploadingPhoto ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : null}
                        {t("status.after")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="rounded-xl"
                        disabled={uploadingPhoto}
                        onClick={cancelPhotoPreview}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                )}

                {loadingPhotos ? (
                  <div className="grid grid-cols-3 gap-3">{Array(3).fill(0).map((_, i) => <Skeleton key={i} className="aspect-square rounded-xl" />)}</div>
                ) : !photos?.length && !pendingPhotoPreview ? (
                  <div className="text-center py-10 text-muted-foreground text-sm">
                    <ImageIcon className="h-10 w-10 mx-auto mb-2 text-muted-foreground/30" />
                    {t("jobspage.noPhotos")}
                  </div>
                ) : (
                  <div className="grid grid-cols-3 gap-3">
                    {(photos ?? []).map(p => {
                      const photoUrl = fileUrl(p.driveFileId, p.objectPath);
                      return (
                        <div key={p.id} className="relative aspect-square rounded-xl overflow-hidden bg-muted border border-border/50">
                          <img
                            src={photoUrl}
                            alt={p.caption ?? t("status.photo")}
                            className="w-full h-full object-cover cursor-pointer"
                            onClick={() => setViewingMedia({ url: photoUrl, caption: p.caption ?? t("status.photo"), type: "image" })}
                            onError={e => { (e.target as HTMLImageElement).style.display = "none"; }}
                          />
                          {p.caption && (
                            <div className={`absolute top-2 left-2 px-2 py-0.5 rounded-md text-xs font-bold uppercase tracking-wide shadow-sm pointer-events-none ${
                              p.caption === "Before" ? "bg-blue-600 text-white" :
                              p.caption === "After" ? "bg-green-600 text-white" :
                              "bg-black/60 text-white"
                            }`}>
                              {p.caption}
                            </div>
                          )}
                          <div className="absolute bottom-0 left-0 right-0 flex items-center justify-between px-1.5 py-1 bg-gradient-to-t from-black/60 to-transparent">
                            <button
                              onClick={() => setViewingMedia({ url: photoUrl, caption: p.caption ?? t("status.photo"), type: "image" })}
                              className="h-7 w-7 rounded-full bg-white/20 backdrop-blur-sm flex items-center justify-center text-white hover:bg-white/40 transition-colors"
                              title={t("btn.view")}
                            >
                              <ZoomIn className="h-3.5 w-3.5" />
                            </button>
                            <button
                              onClick={() => confirm(t("jobspage.deletePhotoConfirm")) && deletePhoto(p.id)}
                              className="h-7 w-7 rounded-full bg-white/20 backdrop-blur-sm flex items-center justify-center text-white hover:bg-red-500/80 transition-colors"
                              title={t("btn.delete")}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* ── DOCUMENTS TAB ── */}
            {expenseTab === "documents" && (
              <div className="space-y-4">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <p className="text-sm text-muted-foreground">{t("jobspage.docsHint")}</p>
                  <div className="flex items-center gap-2 flex-wrap">
                    <select
                      value={docCategory}
                      onChange={e => setDocCategory(e.target.value)}
                      className="h-9 rounded-xl border border-input bg-background px-3 text-sm"
                    >
                      {DOC_CATEGORIES.map(c => <option key={c.value} value={c.value}>{t(c.tKey)}</option>)}
                    </select>
                    <Input
                      value={docNotes}
                      onChange={e => setDocNotes(e.target.value)}
                      placeholder={t("jobspage.notesOptional")}
                      className="rounded-xl text-sm h-9 w-36 bg-background"
                    />
                    <Button size="sm" variant="outline" className="rounded-xl" disabled={uploadingDoc} onClick={() => docInputRef.current?.click()}>
                      {uploadingDoc ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4 mr-1" />}
                      {uploadingDoc ? t("common.uploading") : t("btn.upload")}
                    </Button>
                  </div>
                </div>

                {loadingDocs ? (
                  <div className="space-y-2">{Array(3).fill(0).map((_, i) => <Skeleton key={i} className="h-14 rounded-xl" />)}</div>
                ) : !documents?.length ? (
                  <div className="text-center py-10 text-muted-foreground text-sm">
                    <File className="h-10 w-10 mx-auto mb-2 text-muted-foreground/30" />
                    {t("jobspage.noDocs")}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {documents.map(doc => {
                      const docUrl = fileUrl(doc.driveFileId, doc.objectPath);
                      const docMediaType: "image" | "pdf" | "other" = doc.fileType?.startsWith("image/") ? "image" : doc.fileType === "application/pdf" ? "pdf" : "other";
                      return (
                        <div key={doc.id} className="flex items-center gap-3 p-3 rounded-xl bg-muted/30 border border-border/40">
                          <div className="h-9 w-9 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
                            {doc.fileType?.startsWith("image/") ? (
                              <ImageIcon className="h-4 w-4 text-primary" />
                            ) : doc.fileType === "application/pdf" ? (
                              <FileText className="h-4 w-4 text-red-600" />
                            ) : (
                              <File className="h-4 w-4 text-primary" />
                            )}
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-sm font-medium text-foreground truncate">{doc.fileName}</span>
                              <Badge variant="outline" className="text-[10px] px-1.5 py-0 shrink-0">{(() => { const found = DOC_CATEGORIES.find(c => c.value === doc.category); return found ? t(found.tKey) : doc.category; })()}</Badge>
                            </div>
                            <div className="text-xs text-muted-foreground mt-0.5">
                              {new Date(doc.createdAt).toLocaleDateString(getCurrentLocale(), { month: "short", day: "numeric", year: "numeric" })}
                              {doc.notes && ` · ${doc.notes}`}
                            </div>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              onClick={() => setViewingMedia({ url: docUrl, caption: doc.fileName, type: docMediaType })}
                              className="h-8 w-8 rounded-lg flex items-center justify-center text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
                              title={t("status.preview")}
                            >
                              <Eye className="h-4 w-4" />
                            </button>
                            <a
                              href={docUrl}
                              download={doc.fileName}
                              className="h-8 w-8 rounded-lg flex items-center justify-center text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
                              title={t("jobspage.download")}
                            >
                              <Download className="h-4 w-4" />
                            </a>
                            <button
                              onClick={() => confirm(t("jobspage.deleteDocConfirm")) && deleteDocument(doc.id)}
                              className="h-8 w-8 rounded-lg flex items-center justify-center text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
                              title={t("btn.delete")}
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* ── EXPENSES TAB ── */}
            {expenseTab === "expenses" && (
              <div className="space-y-4">
                {/* Clocked labor from the time clock (informational — never
                    added to the expense total, which would double-count
                    against payroll). */}
                {loadingLabor ? (
                  <Skeleton className="h-16 rounded-xl" />
                ) : laborData && laborData.workers.length > 0 ? (
                  <div className="rounded-xl border border-border/50 bg-muted/30 p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        <Clock className="h-4 w-4 text-primary" />
                        <span className="text-sm font-semibold text-foreground">{t("jobspage.clockedLabor")}</span>
                      </div>
                      <span className="text-sm font-semibold text-foreground">
                        {t("jobspage.clockedTotal", {
                          hours: laborData.totalHours.toFixed(2),
                          amount: laborData.totalCost !== null
                            ? `${laborData.costIncomplete ? "≥ " : ""}${formatCurrency(laborData.totalCost)}`
                            : "—",
                        })}
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      {laborData.workers.map(w => (
                        <div key={w.workerId} className="flex items-center justify-between gap-2 text-sm">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="text-foreground truncate">{w.workerName}</span>
                            {w.classification === "1099" && (
                              <Badge variant="outline" className="text-[10px] px-1.5 py-0 shrink-0">1099</Badge>
                            )}
                            {w.overtimeHours > 0 && (
                              <Badge variant="outline" className="text-[10px] px-1.5 py-0 shrink-0 border-amber-300 text-amber-700">
                                {t("jobspage.clockedOt", { hours: w.overtimeHours.toFixed(2) })}
                              </Badge>
                            )}
                          </div>
                          <div className="flex items-center gap-3 shrink-0 text-muted-foreground">
                            <span>{t("jobspage.clockedHours", { hours: w.totalHours.toFixed(2) })}</span>
                            <span className="font-medium text-foreground min-w-[70px] text-right">
                              {w.cost !== null ? formatCurrency(w.cost) : t("jobspage.clockedNoRate")}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                    <p className="text-xs text-muted-foreground">{t("jobspage.clockedLaborHint")}</p>
                  </div>
                ) : null}

                <div className="flex items-center justify-between">
                  {expenses?.length ? (
                    <span className="text-sm font-semibold text-foreground">{t("jobspage.totalLabel", { amount: formatCurrency(expenseTotal) })}</span>
                  ) : <span />}
                  <Button size="sm" variant="outline" className="rounded-xl" onClick={() => { setAddingExpense(v => !v); setDupCandidates([]); }}>
                    <Plus className="h-4 w-4 mr-1" /> {t("jobspage.addExpense")}
                  </Button>
                </div>

                {addingExpense && (
                  <div className="bg-muted/40 rounded-xl p-4 border border-border/50 space-y-3">
                    <h4 className="text-sm font-semibold text-foreground">{t("jobspage.newExpense")}</h4>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-muted-foreground">{t("form.category")}</label>
                        <select
                          value={expenseForm.category}
                          onChange={e => setExpenseForm(f => ({ ...f, category: e.target.value }))}
                          className="w-full h-9 rounded-xl border border-input bg-background px-3 text-sm"
                        >
                          {EXPENSE_CATEGORIES.map(c => <option key={c.value} value={c.value}>{t(c.tKey)}</option>)}
                        </select>
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-muted-foreground">{t("wd.expense.date")}</label>
                        <Input type="date" value={expenseForm.date} onChange={e => setExpenseForm(f => ({ ...f, date: e.target.value }))} className="rounded-xl h-9 bg-background" />
                      </div>
                      <div className="space-y-1 sm:col-span-2">
                        <label className="text-xs font-medium text-muted-foreground">{t("form.description")} *</label>
                        <Input value={expenseForm.description} onChange={e => setExpenseForm(f => ({ ...f, description: e.target.value }))} className="rounded-xl h-9 bg-background" placeholder={t("jobspage.descriptionPlaceholder")} />
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-muted-foreground">{t("jobspage.amount")} *</label>
                        <Input type="number" step="0.01" value={expenseForm.amount} onChange={e => setExpenseForm(f => ({ ...f, amount: e.target.value }))} className="rounded-xl h-9 bg-background" placeholder="0.00" />
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-muted-foreground">{t("jobspage.receipt")}</label>
                        {pendingReceiptFile ? (
                          <div className="flex items-center gap-1 text-xs text-green-700">
                            {t("jobspage.receiptAttached")} <button onClick={() => setPendingReceiptFile(null)} disabled={submittingExpense}><X className="h-3 w-3 ml-1" /></button>
                          </div>
                        ) : (
                          <Button type="button" size="sm" variant="outline" className="rounded-xl h-9 w-full text-xs" disabled={submittingExpense} onClick={() => receiptInputRef.current?.click()}>
                            <Upload className="h-3 w-3 mr-1" />
                            {t("jobspage.attachReceipt")}
                          </Button>
                        )}
                      </div>
                      <div className="space-y-1 sm:col-span-2">
                        <label className="text-xs font-medium text-muted-foreground">{t("form.notes")}</label>
                        <Input value={expenseForm.notes} onChange={e => setExpenseForm(f => ({ ...f, notes: e.target.value }))} className="rounded-xl h-9 bg-background" placeholder={t("form.optional")} />
                      </div>
                    </div>
                    {checkingDup && (
                      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <Loader2 className="h-3 w-3 animate-spin" /> {t("dupCheck.checking")}
                      </p>
                    )}
                    {dupCandidates.length > 0 && (
                      <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-2">
                        <div className="flex items-center gap-1.5 text-sm font-semibold text-amber-800">
                          <AlertTriangle className="h-4 w-4" /> {t("dupCheck.title")}
                        </div>
                        <p className="text-xs text-amber-700">{t("dupCheck.desc")}</p>
                        <ul className="space-y-1">
                          {dupCandidates.map(c => {
                            const scannedAmt = Number.parseFloat(expenseForm.amount);
                            const candAmt = Number.parseFloat(c.amount);
                            const diff = Number.isFinite(scannedAmt) && Number.isFinite(candAmt) ? Math.abs(candAmt - scannedAmt) : NaN;
                            return (
                              <li key={c.id} className="text-xs text-amber-900">
                                {c.jobTitle
                                  ? t("dupCheck.lineWithJob", { description: c.description, amount: c.amount, date: c.date, job: c.jobTitle })
                                  : t("dupCheck.line", { description: c.description, amount: c.amount, date: c.date })}
                                {Number.isFinite(diff) && (
                                  <span className="font-semibold"> · {diff < 0.005 ? t("dupCheck.amountExact") : t("dupCheck.amountDiff", { diff: diff.toFixed(2) })}</span>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                    <div className="flex gap-2 justify-end">
                      {dupCandidates.length > 0 ? (
                        <>
                          <Button size="sm" variant="outline" className="rounded-xl" disabled={submittingExpense} onClick={() => { setAddingExpense(false); setPendingReceiptFile(null); setDupCandidates([]); setExpenseForm({ category: "materials", description: "", amount: "", date: new Date().toISOString().slice(0, 10), notes: "" }); }}>{t("dupCheck.skip")}</Button>
                          <Button size="sm" className="rounded-xl bg-primary" disabled={submittingExpense} onClick={() => submitExpense(true)}>
                            {submittingExpense ? <Loader2 className="h-3 w-3 animate-spin mr-1" /> : null}
                            {t("dupCheck.saveAnyway")}
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button size="sm" variant="outline" className="rounded-xl" disabled={submittingExpense || checkingDup} onClick={() => { setAddingExpense(false); setPendingReceiptFile(null); setDupCandidates([]); }}>{t("common.cancel")}</Button>
                          <Button size="sm" className="rounded-xl bg-primary" disabled={submittingExpense || checkingDup} onClick={() => submitExpense()}>
                            {(submittingExpense || checkingDup) ? <Loader2 className="h-3 w-3 animate-spin mr-1" /> : null}
                            {submittingExpense ? t("jobspage.saving") : t("jobspage.saveExpense")}
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                )}

                {loadingExpenses ? (
                  <div className="space-y-2">{Array(3).fill(0).map((_, i) => <Skeleton key={i} className="h-12 rounded-xl" />)}</div>
                ) : !expenses?.length ? (
                  <div className="text-center py-10 text-muted-foreground text-sm">
                    <DollarSign className="h-10 w-10 mx-auto mb-2 text-muted-foreground/30" />
                    {t("jobspage.noExpenses")}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {expenses.map(e => (
                      <div key={e.id} className="flex items-center gap-3 p-3 rounded-xl bg-muted/30 border border-border/40 group">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <Badge variant="outline" className="text-xs shrink-0">{(() => { const found = EXPENSE_CATEGORIES.find(c => c.value === e.category); return found ? t(found.tKey) : e.category; })()}</Badge>
                            <span className="text-sm text-foreground truncate">{e.description}</span>
                          </div>
                          <div className="text-xs text-muted-foreground mt-0.5">{e.date}{e.workerName ? ` · ${e.workerName}` : ""}</div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {(e.receiptDriveFileId || e.receiptObjectPath) && (
                            <a href={fileUrl(e.receiptDriveFileId, e.receiptObjectPath)} target="_blank" rel="noopener noreferrer" className="text-xs text-primary hover:underline">{t("jobspage.receipt")}</a>
                          )}
                          <span className="font-semibold text-foreground text-sm">{formatCurrency(Number(e.amount))}</span>
                          <button onClick={() => confirm(t("jobspage.deleteExpenseConfirm")) && deleteExpense(e.id)} className="text-muted-foreground/30 hover:text-destructive hidden group-hover:block">
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
          <input ref={photoInputRef} type="file" accept="image/*" className="hidden" onChange={handlePhotoSelect} />
          <input ref={receiptInputRef} type="file" accept="image/*,.pdf" className="hidden" onChange={handleReceiptSelect} />
          <input ref={docInputRef} type="file" accept="image/*,.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt" className="hidden" onChange={handleDocUpload} />
        </DialogContent>
      </Dialog>

      <AlertDialog open={jobConflictOpen} onOpenChange={setJobConflictOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("jobspage.jobChangedElsewhere")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("jobspage.jobChangedDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogAction
              disabled={reloadingJob}
              onClick={async (e) => {
                e.preventDefault();
                setReloadingJob(true);
                try {
                  // Pull the freshest copy of every customer-data cache,
                  // not just jobs, so the user sees the same up-to-date
                  // data after dismissing the conflict dialog.
                  invalidateCustomerData(queryClient);
                  await queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
                } finally {
                  setReloadingJob(false);
                  setJobConflictOpen(false);
                  handleCloseDialog();
                }
              }}
            >
              {reloadingJob ? t("jobspage.reloading") : t("jobspage.reloadLatest")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={completingJob !== null} onOpenChange={(o) => !o && setCompletingJob(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("jobspage.completeJobQ")}</AlertDialogTitle>
            <AlertDialogDescription>
              {completingJob?.leadId ? t("jobspage.completeJobDesc") : t("jobspage.completeJobNoInvoiceDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={confirmComplete} className="bg-green-600 text-white hover:bg-green-700">
              {(completeLeadMutation.isPending || updateJobMutation.isPending) ? t("jobspage.completingJob") : t("jobspage.completeJob")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={recordDepositJob !== null} onOpenChange={(o) => { if (!o) setRecordDepositJob(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("jobspage.recordPaymentTitle")}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            {t("jobspage.recordPaymentDesc", { title: recordDepositJob?.title ?? "" })}
          </p>
          <div className="space-y-3">
            <div className="space-y-1">
              <label className="text-sm font-medium">{t("jobspage.paymentAmount")}</label>
              <Input
                type="number"
                min="0"
                step="0.01"
                inputMode="decimal"
                value={depositAmount}
                onChange={(e) => setDepositAmount(e.target.value)}
                placeholder="0.00"
                data-testid="input-record-deposit-amount"
              />
            </div>
            <div className="space-y-1">
              <label className="text-sm font-medium">{t("jobspage.paymentNote")}</label>
              <Input
                value={depositNote}
                onChange={(e) => setDepositNote(e.target.value)}
                data-testid="input-record-deposit-note"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRecordDepositJob(null)} disabled={savingDeposit}>
              {t("common.cancel")}
            </Button>
            <Button onClick={() => void submitRecordDeposit()} disabled={savingDeposit} data-testid="button-save-record-deposit">
              {savingDeposit ? <Loader2 className="h-4 w-4 animate-spin" /> : t("jobspage.recordPaymentSave")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={arrivalJob !== null} onOpenChange={(o) => { if (!o) setArrivalJob(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("jobspage.arrivalDialogTitle")}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            {t("jobspage.arrivalDialogDesc", { title: arrivalJob?.title ?? "" })}
          </p>
          <Input
            type="time"
            value={arrivalTimeInput}
            onChange={(e) => setArrivalTimeInput(e.target.value)}
            data-testid="input-arrival-time"
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setArrivalJob(null)} disabled={savingArrival}>
              {t("common.cancel")}
            </Button>
            <Button onClick={() => void submitArrivalTime()} disabled={savingArrival} data-testid="button-save-arrival-time">
              {savingArrival ? <Loader2 className="h-4 w-4 animate-spin" /> : t("jobspage.arrivalSave")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={deletingJobId !== null} onOpenChange={(o) => !o && setDeletingJobId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("jobspage.deleteJobQ")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("jobspage.deleteJobDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              {deleteMutation.isPending ? t("jobspage.deletingJob") : t("jobspage.deleteJob")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {viewingMedia && (
        <div className="fixed inset-0 z-[100] bg-black/90 flex flex-col" onClick={() => setViewingMedia(null)}>
          <div className="flex items-center justify-between px-4 py-3 shrink-0">
            <span className="text-white text-sm font-medium truncate max-w-[60%]">{viewingMedia.caption}</span>
            <div className="flex items-center gap-2">
              <a
                href={viewingMedia.url}
                download
                onClick={e => e.stopPropagation()}
                className="h-9 px-3 rounded-lg bg-white/15 backdrop-blur-sm flex items-center justify-center text-white hover:bg-white/25 transition-colors text-sm gap-1.5"
              >
                <Download className="h-4 w-4" />
                {t("jobspage.save")}
              </a>
              <button
                onClick={() => setViewingMedia(null)}
                className="h-9 w-9 rounded-lg bg-white/15 backdrop-blur-sm flex items-center justify-center text-white hover:bg-white/25 transition-colors"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>
          <div className="flex-1 flex items-center justify-center overflow-auto p-4" onClick={e => e.stopPropagation()}>
            {viewingMedia.type === "image" ? (
              <img src={viewingMedia.url} alt={viewingMedia.caption} className="max-w-full max-h-full object-contain rounded-lg" />
            ) : viewingMedia.type === "pdf" ? (
              <iframe src={viewingMedia.url} className="w-full h-full rounded-lg bg-white" title={viewingMedia.caption} />
            ) : (
              <div className="text-center text-white space-y-4">
                <File className="h-16 w-16 mx-auto text-white/50" />
                <p className="text-lg font-medium">{viewingMedia.caption}</p>
                <p className="text-sm text-white/60">{t("jobspage.cannotPreview")}</p>
              </div>
            )}
          </div>
        </div>
      )}

      <Dialog open={!!assigningJob} onOpenChange={open => !open && setAssigningJob(null)}>
        <DialogContent className="sm:max-w-md rounded-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("jobspage.assignToEmployee")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              {t("jobspage.crewFor", { name: assigningJob?.leadRccNumber ? `RCC# ${assigningJob.leadRccNumber}` : (assigningJob?.title ?? "") })}
            </p>
            {activeWorkers.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t("jobspage.noActiveEmployees")}
              </p>
            ) : (
              <ul className="space-y-1 max-h-72 overflow-y-auto rounded-md border border-border/50 p-2">
                {activeWorkers.map((w) => {
                  const checked = selectedWorkerIds.includes(w.id);
                  const isPrimary = primaryWorkerId === w.id;
                  return (
                    <li key={w.id} className="flex items-center justify-between gap-2 py-1.5 px-2 rounded hover:bg-secondary/40">
                      <label className="flex items-center gap-2 flex-1 cursor-pointer">
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border-border"
                          checked={checked}
                          onChange={() => toggleAssignWorker(w.id)}
                          data-testid={`checkbox-assign-worker-${w.id}`}
                        />
                        <span className="text-sm">{w.name}</span>
                      </label>
                      {checked && (
                        <label className="flex items-center gap-1 text-xs text-muted-foreground cursor-pointer">
                          <input
                            type="radio"
                            name="jobs-primary-worker"
                            className="h-3.5 w-3.5"
                            checked={isPrimary}
                            onChange={() => setPrimaryWorkerId(w.id)}
                            data-testid={`radio-primary-worker-${w.id}`}
                          />
                          {t("jobspage.foreman")}
                        </label>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAssigningJob(null)}>{t("common.cancel")}</Button>
            <Button onClick={handleAssignWorker} disabled={assignMutation.isPending} data-testid="button-confirm-assign">
              {assignMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : null}
              {t("jobspage.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </motion.div>
  );
}
