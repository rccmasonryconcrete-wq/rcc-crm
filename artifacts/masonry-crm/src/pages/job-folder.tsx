import { useEffect, useMemo, useRef, useState } from "react";
import { useRoute, useLocation, useSearch, Link } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useUpdateJob,
  useUpdateLead,
  useUploadJobDocument,
  useDeleteJobDocument,
  useUploadJobPhoto,
  useDeleteJobPhoto,
  useCompleteJobPermit,
  getListPendingPermitsQueryKey,
  getListPendingScheduleLeadsQueryKey,
  getListInvoicesQueryKey,
  getListJobsQueryKey,
  getListScheduleEntriesQueryKey,
  ApiError,
  type StaleWriteConflict,
} from "@workspace/api-client-react";
import { invalidateCustomerData } from "@/lib/queryInvalidation";
import { apiErrorBody } from "@/lib/api-errors";
import { suggestedWorkerPayout, DEFAULT_SUB_PAYOUT_PERCENT } from "@/lib/payout";
import { useT, getCurrentLocale, translate } from "@/lib/i18n";
import { statusAfterReschedule } from "@/lib/jobStatus";
import { PageHeader } from "@/components/layout";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import {
  ArrowLeft,
  FolderOpen,
  Upload,
  Trash2,
  Eye,
  Loader2,
  Phone,
  Mail,
  MapPin,
  Building2,
  FileText,
  Camera,
  ClipboardList,
  PenLine,
  Receipt,
  DollarSign,
  Pencil,
  Save,
  X,
  ImageIcon,
  File as FileIcon,
  Shield,
  CheckCircle2,
  CalendarClock,
  FileDown,
  Map as MapIcon,
} from "lucide-react";
import { fetchServerDocBlob, openServerDoc } from "@/lib/open-server-doc";
import { apiGet, apiSend } from "@/lib/api";
import { Plus, HardHat } from "lucide-react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const MAX_IMAGE_DIMENSION = 1600;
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
          if (blob) resolve(new File([blob], file.name, { type: "image/jpeg" }));
          else resolve(file);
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

async function apiFetch<T = unknown>(path: string): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, { credentials: "include" });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : translate("folder.requestFailed", { status: res.status }));
  return body as T;
}

async function apiMutate<T = unknown>(
  path: string,
  method: "POST" | "DELETE",
  payload?: unknown,
): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    credentials: "include",
    headers: payload !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: payload !== undefined ? JSON.stringify(payload) : undefined,
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : translate("folder.requestFailed", { status: res.status }));
  return body as T;
}

interface FolderJob {
  id: number;
  title: string;
  clientId: number;
  clientName: string | null;
  clientEmail: string | null;
  clientPhone: string | null;
  jobType: string;
  status: string;
  description: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  squareFootage: number | null;
  concreteDepth: number | null;
  concreteMix: string | null;
  phase: string | null;
  totalValue: number | null;
  startDate: string | null;
  endDate: string | null;
  permitNeeded: boolean;
  permitCompletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
interface FolderLead {
  id: number;
  rccNumber: string | null;
  company: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
  estimatedValue: number | null;
  projectedStartDate: string | null;
  assignedWorkerId: number | null;
}
interface FolderResponse {
  job: FolderJob;
  lead: FolderLead | null;
  estimateId: number | null;
  documents: JobDoc[];
  photos: Photo[];
  sub: { payoutBase: number | null; payout: number | null; storedPayout?: number | null; payoutPercent?: number | null };
  updatedAt: string;
}
interface JobRow extends FolderJob {
  estimateId: number | null;
  leadId: number | null;
  leadRccNumber: string | null;
  leadCompany: string | null;
  leadAddress: string | null;
  leadPhone: string | null;
  leadEmail: string | null;
  leadEstimatedValue: number | null;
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

interface Photo {
  id: number;
  objectPath: string | null;
  driveFileId: string | null;
  caption: string | null;
  workerName: string | null;
  createdAt: string;
}

interface Deposit {
  id: number;
  amount: string;
  receivedDate: string;
  note: string | null;
  createdAt: string;
}

const FOLDER_QUERY_KEY = (jobId: number) => ["job-folder", jobId] as const;
const DEPOSITS_QUERY_KEY = (jobId: number) => ["job-deposits", jobId] as const;

function todayIso(): string {
  const d = new Date();
  const tz = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - tz).toISOString().slice(0, 10);
}

const formatCurrency = (v: number) =>
  new Intl.NumberFormat(getCurrentLocale(), { style: "currency", currency: "USD" }).format(v);

function isImage(fileType: string | null) {
  return !!fileType && fileType.startsWith("image/");
}

export default function JobFolder() {
  const [, params] = useRoute<{ jobId: string }>("/jobs/:jobId/folder");
  const [, setLocation] = useLocation();
  const searchString = useSearch();
  const jobId = params ? Number(params.jobId) : NaN;
  const validId = Number.isFinite(jobId) && jobId > 0;

  // Where "Back" leads. The retired Completed page used to link here with
  // `?from=completed`; those old links now go back to Invoices (where
  // completed jobs live), everything else returns to Scheduled Leads.
  const backHref =
    new URLSearchParams(searchString).get("from") === "completed" ? "/invoices" : "/jobs";

  const t = useT();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const { data: folder, isLoading: loadingFolder, refetch: refetchFolder } =
    useQuery<FolderResponse>({
      queryKey: FOLDER_QUERY_KEY(jobId),
      queryFn: () => apiFetch<FolderResponse>(`/jobs/${jobId}/folder`),
      enabled: validId,
    });

  const job: JobRow | null = useMemo(() => {
    if (!folder) return null;
    return {
      ...folder.job,
      estimateId: folder.estimateId,
      leadId: folder.lead?.id ?? null,
      leadRccNumber: folder.lead?.rccNumber ?? null,
      leadCompany: folder.lead?.company ?? null,
      leadAddress: folder.lead?.address ?? null,
      leadPhone: folder.lead?.phone ?? folder.job.clientPhone ?? null,
      leadEmail: folder.lead?.email ?? folder.job.clientEmail ?? null,
      leadEstimatedValue: folder.lead?.estimatedValue ?? null,
    };
  }, [folder]);

  const loadingJob = loadingFolder;
  const loadingDocs = loadingFolder;
  const loadingPhotos = loadingFolder;
  const docsData = folder
    ? { documents: folder.documents, updatedAt: folder.updatedAt }
    : undefined;
  const photosData = folder
    ? { photos: folder.photos, updatedAt: folder.updatedAt }
    : undefined;
  const refetchDocs = refetchFolder;
  const refetchPhotos = refetchFolder;
  const refetchJob = refetchFolder;

  // Shared concurrency token: all mutating endpoints on this page are
  // guarded by the same jobs.updatedAt token server-side.
  const latestUpdatedAtRef = useRef<string | null>(null);

  function rollForward(next: string | null | undefined) {
    if (typeof next === "string" && next.length > 0) {
      latestUpdatedAtRef.current = next;
    }
  }

  useEffect(() => { rollForward(docsData?.updatedAt); }, [docsData?.updatedAt]);
  useEffect(() => { rollForward(photosData?.updatedAt); }, [photosData?.updatedAt]);
  useEffect(() => { rollForward(job?.updatedAt); }, [job?.updatedAt]);

  const uploadDocMutation = useUploadJobDocument();
  const deleteDocMutation = useDeleteJobDocument();
  const uploadPhotoMutation = useUploadJobPhoto();
  const deletePhotoMutation = useDeleteJobPhoto();
  const updateJobMutation = useUpdateJob();
  const completeLeadMutation = useUpdateLead();
  const completePermitMutation = useCompleteJobPermit();

  const documents = docsData?.documents ?? [];
  const photos = photosData?.photos ?? [];

  const quoteDocs = useMemo(
    () => documents.filter((d) => d.category === "signed-quote"),
    [documents],
  );
  const specSheetDocs = useMemo(
    () => documents.filter((d) => d.category === "spec-sheet"),
    [documents],
  );
  const drawingDocs = useMemo(
    () => documents.filter((d) => d.category === "drawing"),
    [documents],
  );
  const subInvoiceDocs = useMemo(
    () => documents.filter((d) => d.category === "sub-invoice"),
    [documents],
  );
  const platSurveyDocs = useMemo(
    () => documents.filter((d) => d.category === "plat-of-survey"),
    [documents],
  );
  const hasPermitDoc = useMemo(
    () => documents.some((d) => d.category === "permit"),
    [documents],
  );

  // Server-resolved payout: an explicit admin-set lead payout wins, else the
  // company's suggested percent (Settings, default 61%) of the (always
  // price-synced) estimated value. Recompute the suggestion locally too so the
  // edit UI can show it next to a custom value.
  const subPayoutBase = job?.leadEstimatedValue
    ? Number(job.leadEstimatedValue)
    : null;
  const subPayoutPercent = folder?.sub?.payoutPercent ?? DEFAULT_SUB_PAYOUT_PERCENT;
  const suggestedSubPayout = subPayoutBase != null ? suggestedWorkerPayout(subPayoutBase, subPayoutPercent) : null;
  const storedSubPayout = folder?.sub?.storedPayout ?? null;
  const subPayout = folder?.sub?.payout ?? storedSubPayout ?? suggestedSubPayout;

  // ---------- editable sub payout ----------
  const updateLeadMutation = useUpdateLead();
  const [editingPayout, setEditingPayout] = useState(false);
  const [payoutInput, setPayoutInput] = useState("");
  async function saveSubPayout() {
    if (!job?.leadId) return;
    const cleaned = payoutInput.replace(/[^0-9.]/g, "");
    const parsed = parseFloat(cleaned);
    if (!Number.isFinite(parsed) || parsed < 0) {
      toast({ title: "Enter a valid payout amount", variant: "destructive" });
      return;
    }
    const rounded = Math.round(parsed * 100) / 100;
    try {
      await updateLeadMutation.mutateAsync({ id: job.leadId, data: { payout: rounded } });
      setEditingPayout(false);
      await refetchFolder();
      invalidateCustomerData(queryClient);
      toast({ title: `Sub payout set to ${formatCurrency(rounded)}` });
    } catch (err) {
      toast({
        title: "Couldn't save the sub payout",
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    }
  }
  async function resetSubPayout() {
    if (!job?.leadId) return;
    try {
      await updateLeadMutation.mutateAsync({ id: job.leadId, data: { payout: null } });
      setEditingPayout(false);
      await refetchFolder();
      invalidateCustomerData(queryClient);
      toast({ title: "Sub payout reset to the automatic 61% amount" });
    } catch (err) {
      toast({
        title: "Couldn't reset the sub payout",
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    }
  }

  // ---------- deposits / payment tracker ----------
  const { data: depositsData, isLoading: loadingDeposits } = useQuery<{ deposits: Deposit[] }>({
    queryKey: DEPOSITS_QUERY_KEY(jobId),
    queryFn: () => apiFetch<{ deposits: Deposit[] }>(`/jobs/${jobId}/deposits`),
    enabled: validId,
  });
  const deposits = depositsData?.deposits ?? [];
  const depositsTotal = useMemo(
    () => deposits.reduce((sum, d) => sum + Number(d.amount), 0),
    [deposits],
  );

  const [depositAmount, setDepositAmount] = useState("");
  const [depositDate, setDepositDate] = useState(todayIso());
  const [depositNote, setDepositNote] = useState("");
  const [addingDeposit, setAddingDeposit] = useState(false);
  const [deletingDepositId, setDeletingDepositId] = useState<number | null>(null);

  async function addDeposit() {
    if (!validId) return;
    const amountNum = Number(depositAmount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      toast({ title: t("folder.deposits.invalidAmount"), variant: "destructive" });
      return;
    }
    if (!depositDate) {
      toast({ title: t("folder.deposits.dateRequired"), variant: "destructive" });
      return;
    }
    setAddingDeposit(true);
    try {
      await apiMutate(`/jobs/${jobId}/deposits`, "POST", {
        amount: amountNum,
        receivedDate: depositDate,
        note: depositNote.trim() || undefined,
      });
      setDepositAmount("");
      setDepositDate(todayIso());
      setDepositNote("");
      await queryClient.invalidateQueries({ queryKey: DEPOSITS_QUERY_KEY(jobId) });
      toast({ title: t("folder.deposits.added") });
    } catch (err) {
      toast({
        title: t("folder.deposits.addFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setAddingDeposit(false);
    }
  }

  async function deleteDeposit(id: number) {
    if (!validId) return;
    setDeletingDepositId(id);
    try {
      await apiMutate(`/jobs/${jobId}/deposits/${id}`, "DELETE");
      await queryClient.invalidateQueries({ queryKey: DEPOSITS_QUERY_KEY(jobId) });
      toast({ title: t("folder.deposits.deleted") });
    } catch (err) {
      toast({
        title: t("folder.deposits.deleteFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setDeletingDepositId(null);
    }
  }

  // ---------- shared helpers ----------
  function refreshAll() {
    refetchDocs();
    refetchPhotos();
    refetchJob();
    invalidateCustomerData(queryClient);
  }
  function notifyStaleConflict(kind: "documents" | "photos" | "job", nextUpdatedAt?: unknown) {
    rollForward(typeof nextUpdatedAt === "string" ? nextUpdatedAt : null);
    toast({
      title: kind === "job" ? t("jobf.jobChanged") : kind === "documents" ? t("jobf.docsChanged") : t("jobf.photosChanged"),
      description: t("folder.staleDesc"),
      variant: "destructive",
    });
    refreshAll();
  }
  const notifyDocStaleConflict = (n?: unknown) => notifyStaleConflict("documents", n);
  const notifyPhotoStaleConflict = (n?: unknown) => notifyStaleConflict("photos", n);
  const notifyJobStaleConflict = (n?: unknown) => notifyStaleConflict("job", n);

  // ---------- document upload ----------
  async function uploadDoc(rawFile: File, category: string) {
    if (!validId) return;
    if (!latestUpdatedAtRef.current) {
      toast({ title: t("jobf.jobNotLoaded"), variant: "destructive" });
      return;
    }
    try {
      const file = await compressImage(rawFile);
      const result = await uploadDocMutation.mutateAsync({
        jobId,
        data: {
          file,
          fileName: rawFile.name,
          category,
          expectedUpdatedAt: latestUpdatedAtRef.current,
        },
      });
      latestUpdatedAtRef.current = result.updatedAt;
      refetchDocs();
      invalidateCustomerData(queryClient);
      toast({ title: t("folder.uploaded") });
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyDocStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({
        title: t("folder.uploadFailed"),
        description: err instanceof Error ? err.message : t("folder.failed"),
        variant: "destructive",
      });
    }
  }

  async function deleteDoc(docId: number) {
    if (!validId) return;
    if (!latestUpdatedAtRef.current) {
      toast({ title: t("jobf.jobNotLoaded"), variant: "destructive" });
      return;
    }
    // Deleting the last permit document clears the job's auto permit approval
    // (see DELETE /jobs/:jobId/documents/:docId), which can silently knock the
    // lead out of "ready to schedule." Warn explicitly in that one case.
    const target = documents.find((d) => d.id === docId);
    const isLastPermitDoc =
      target?.category === "permit" &&
      documents.filter((d) => d.category === "permit").length === 1;
    const resetsPermitApproval =
      isLastPermitDoc && !!job?.permitNeeded && !!job?.permitCompletedAt;
    const confirmMessage = resetsPermitApproval
      ? t("folder.confirmDeletePermitReset")
      : t("folder.confirmDeleteFile");
    if (!confirm(confirmMessage)) return;
    try {
      const result = await deleteDocMutation.mutateAsync({
        jobId,
        id: docId,
        params: { expectedUpdatedAt: latestUpdatedAtRef.current },
      });
      latestUpdatedAtRef.current = result.updatedAt;
      refetchDocs();
      invalidateCustomerData(queryClient);
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyDocStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({
        title: t("folder.deleteFailed"),
        description: err instanceof Error ? err.message : t("folder.failed"),
        variant: "destructive",
      });
    }
  }

  // Replace = upload new, then delete old. If upload fails, old stays.
  async function replaceDoc(rawFile: File, oldDocId: number, category: string) {
    if (!validId) return;
    if (!latestUpdatedAtRef.current) {
      toast({ title: t("jobf.jobNotLoaded"), variant: "destructive" });
      return;
    }
    try {
      const file = await compressImage(rawFile);
      const uploaded = await uploadDocMutation.mutateAsync({
        jobId,
        data: {
          file,
          fileName: rawFile.name,
          category,
          expectedUpdatedAt: latestUpdatedAtRef.current,
        },
      });
      latestUpdatedAtRef.current = uploaded.updatedAt;
      const deleted = await deleteDocMutation.mutateAsync({
        jobId,
        id: oldDocId,
        params: { expectedUpdatedAt: latestUpdatedAtRef.current },
      });
      latestUpdatedAtRef.current = deleted.updatedAt;
      refetchDocs();
      invalidateCustomerData(queryClient);
      toast({ title: t("folder.replaced") });
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyDocStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({
        title: t("folder.replaceFailed"),
        description: err instanceof Error ? err.message : t("folder.failed"),
        variant: "destructive",
      });
    }
  }

  // Multi-image photo upload. Sequenced so each response can roll the
  // optimistic-concurrency token forward for the next upload.
  async function uploadPhotos(rawFiles: File[]) {
    if (!validId || rawFiles.length === 0) return;
    if (!latestUpdatedAtRef.current) {
      toast({ title: t("jobf.jobNotLoaded"), variant: "destructive" });
      return;
    }
    let succeeded = 0;
    let failed = 0;
    let staleHit = false;
    for (const rawFile of rawFiles) {
      try {
        const file = await compressImage(rawFile);
        const result = await uploadPhotoMutation.mutateAsync({
          jobId,
          data: {
            file,
            caption: null,
            visibleToClient: "true",
            expectedUpdatedAt: latestUpdatedAtRef.current!,
          },
        });
        latestUpdatedAtRef.current = result.updatedAt;
        succeeded++;
      } catch (err: unknown) {
        failed++;
        if (err instanceof ApiError && err.status === 409) {
          const body = err.data as StaleWriteConflict | null;
          if (body?.code === "stale_write") {
            notifyPhotoStaleConflict(body.current?.updatedAt);
            staleHit = true;
            break;
          }
        }
      }
    }
    refetchPhotos();
    invalidateCustomerData(queryClient);
    if (staleHit) return;
    if (succeeded > 0 && failed === 0) {
      toast({ title: succeeded === 1 ? t("folder.photoUploaded") : t("folder.photosUploaded", { n: succeeded }) });
    } else if (succeeded > 0 && failed > 0) {
      toast({
        title: t("folder.uploadedPartial", { succeeded, failed }),
        variant: "destructive",
      });
    } else if (failed > 0) {
      toast({ title: t("folder.photoUploadFailed"), variant: "destructive" });
    }
  }

  async function updatePhotoCaption(photoId: number, caption: string): Promise<boolean> {
    if (!validId) return false;
    if (!latestUpdatedAtRef.current) {
      toast({ title: t("jobf.jobNotLoaded"), variant: "destructive" });
      return false;
    }
    try {
      const res = await fetch(`${BASE}/api/jobs/${jobId}/photos/${photoId}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          caption: caption.trim() === "" ? null : caption,
          expectedUpdatedAt: latestUpdatedAtRef.current,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.status === 409 && body.code === "stale_write") {
        const current = body.current as { updatedAt?: string } | undefined;
        notifyPhotoStaleConflict(current?.updatedAt);
        return false;
      }
      if (!res.ok) {
        toast({
          title: t("folder.captionSaveFailed"),
          description: typeof body.error === "string" ? body.error : t("folder.requestFailed", { status: res.status }),
          variant: "destructive",
        });
        return false;
      }
      if (typeof body.updatedAt === "string") rollForward(body.updatedAt);
      refetchPhotos();
      toast({ title: t("folder.captionSaved") });
      return true;
    } catch (err) {
      toast({
        title: t("folder.captionSaveFailed"),
        description: err instanceof Error ? err.message : t("folder.failed"),
        variant: "destructive",
      });
      return false;
    }
  }

  async function deletePhoto(photoId: number) {
    if (!validId) return;
    if (!latestUpdatedAtRef.current) {
      toast({ title: t("jobf.jobNotLoaded"), variant: "destructive" });
      return;
    }
    if (!confirm(t("folder.confirmDeletePhoto"))) return;
    try {
      const result = await deletePhotoMutation.mutateAsync({
        jobId,
        id: photoId,
        params: { expectedUpdatedAt: latestUpdatedAtRef.current },
      });
      latestUpdatedAtRef.current = result.updatedAt;
      refetchPhotos();
      invalidateCustomerData(queryClient);
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyPhotoStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({
        title: t("folder.deleteFailed"),
        description: err instanceof Error ? err.message : t("folder.failed"),
        variant: "destructive",
      });
    }
  }

  // ---------- SOW summary edit ----------
  const [editingSow, setEditingSow] = useState(false);
  const [sowText, setSowText] = useState("");
  const [savingSow, setSavingSow] = useState(false);
  useEffect(() => {
    if (job && !editingSow) setSowText(job.description ?? "");
  }, [job, editingSow]);

  async function saveSow() {
    if (!job || !latestUpdatedAtRef.current) return;
    setSavingSow(true);
    try {
      const updated = await updateJobMutation.mutateAsync({
        id: job.id,
        data: {
          title: job.title,
          clientId: job.clientId,
          jobType: job.jobType,
          status: job.status,
          description: sowText,
          address: job.address ?? "",
          city: job.city ?? "",
          state: job.state ?? "",
          ...(job.squareFootage != null ? { squareFootage: job.squareFootage } : {}),
          ...(job.concreteDepth != null ? { concreteDepth: job.concreteDepth } : {}),
          concreteMix: job.concreteMix ?? "",
          phase: job.phase ?? "prep",
          expectedUpdatedAt: latestUpdatedAtRef.current,
        },
      });
      latestUpdatedAtRef.current = updated.updatedAt;
      invalidateCustomerData(queryClient);
      refetchJob();
      setEditingSow(false);
      toast({ title: t("jobf.sowSaved") });
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyJobStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({
        title: t("jobf.saveFailed"),
        description: err instanceof Error ? err.message : t("folder.failed"),
        variant: "destructive",
      });
    } finally {
      setSavingSow(false);
    }
  }

  // ---------- reschedule ----------
  // Sets jobs.startDate only — the calendar derives a virtual entry from it,
  // so no schedule row is created (a row would double-show the job).
  const [rescheduling, setRescheduling] = useState(false);
  const [rescheduleDate, setRescheduleDate] = useState("");
  const [savingReschedule, setSavingReschedule] = useState(false);

  function openReschedule() {
    setRescheduleDate(job?.startDate ?? todayIso());
    setRescheduling(true);
  }

  async function saveReschedule() {
    if (!job || !rescheduleDate) return;
    setSavingReschedule(true);
    try {
      // jobType and status MUST be echoed back: the update schema defaults
      // them ("concrete"/"pending") when omitted, which would silently reset
      // a scheduled job. statusAfterReschedule keeps the badge in sync with
      // the date-driven Scheduled/In Progress split.
      const updated = await updateJobMutation.mutateAsync({
        id: job.id,
        data: {
          title: job.title,
          clientId: job.clientId,
          jobType: job.jobType,
          status: statusAfterReschedule(job, rescheduleDate),
          startDate: rescheduleDate,
          expectedUpdatedAt: latestUpdatedAtRef.current ?? job.updatedAt,
        },
      });
      latestUpdatedAtRef.current = updated.updatedAt;
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListScheduleEntriesQueryKey() });
      refetchFolder();
      setRescheduling(false);
      toast({
        title: t("jobspage.jobRescheduled"),
        description: t("schedule.jobRescheduledDesc", {
          title: job.title,
          date: new Date(rescheduleDate + "T12:00:00").toLocaleDateString(getCurrentLocale(), {
            month: "short",
            day: "numeric",
          }),
        }),
      });
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          setRescheduling(false);
          notifyJobStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({
        title: t("jobspage.couldNotRescheduleJob"),
        description: err instanceof Error ? err.message : t("folder.failed"),
        variant: "destructive",
      });
    } finally {
      setSavingReschedule(false);
    }
  }

  // ---------- permit ----------
  const permitFileInputRef = useRef<HTMLInputElement>(null);
  const [uploadingPermit, setUploadingPermit] = useState(false);
  const [completingPermit, setCompletingPermit] = useState(false);

  function startPermitUpload() {
    if (permitFileInputRef.current) permitFileInputRef.current.value = "";
    permitFileInputRef.current?.click();
  }

  async function handlePermitFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingPermit(true);
    try {
      await uploadDoc(file, "permit");
    } finally {
      setUploadingPermit(false);
      if (permitFileInputRef.current) permitFileInputRef.current.value = "";
    }
  }

  async function markPermitComplete() {
    if (!validId) return;
    if (!hasPermitDoc) {
      toast({
        title: t("jobf.uploadPermitFirst"),
        description: t("jobf.uploadPermitFirstDesc"),
        variant: "destructive",
      });
      return;
    }
    if (!latestUpdatedAtRef.current) {
      toast({ title: t("jobf.jobNotLoaded"), variant: "destructive" });
      return;
    }
    setCompletingPermit(true);
    try {
      const result = await completePermitMutation.mutateAsync({
        jobId,
        data: { expectedUpdatedAt: latestUpdatedAtRef.current },
      });
      // Roll the optimistic-concurrency token forward — the server bumped
      // updatedAt to the same instant as permitCompletedAt, so subsequent
      // mutations on this page should reuse that value.
      rollForward(result.permitCompletedAt);
      toast({ title: t("jobf.permitComplete") });
      refetchFolder();
      queryClient.invalidateQueries({ queryKey: getListPendingPermitsQueryKey() });
    } catch (err: unknown) {
      const body = apiErrorBody<{ error?: string; code?: string; current?: { updatedAt?: string } }>(err);
      const status = err instanceof ApiError ? err.status : undefined;
      if (status === 409 && body?.code === "stale_write") {
        notifyJobStaleConflict(body.current?.updatedAt);
        return;
      }
      toast({
        title: t("jobf.permitFailed"),
        description: body?.error || (err instanceof Error ? err.message : null) || t("folder.failed"),
        variant: "destructive",
      });
    } finally {
      setCompletingPermit(false);
    }
  }

  // ---------- complete job ----------
  // Mirrors the "Complete Job" flow on the Jobs grid card. The lead path
  // (PUT /leads/:id stage="completed") atomically creates the draft invoice
  // AND flips the linked job to "completed"; jobs without a linked lead fall
  // back to just marking the job completed. Same mutations, invalidations,
  // and toasts as jobs.tsx so behavior and i18n stay consistent.
  const [confirmingComplete, setConfirmingComplete] = useState(false);
  const isCompleted = job?.status === "completed";

  // Downloadable Work Order PDF (scope, sub payout, address, scheduled
  // date, company info). Fetched in-context via openServerDoc so the
  // auth-gated download never drops the session (see open-server-doc.ts).
  const [downloadingWorkOrder, setDownloadingWorkOrder] = useState(false);
  async function downloadWorkOrder() {
    if (!job) return;
    setDownloadingWorkOrder(true);
    try {
      const result = await openServerDoc({
        url: `${BASE}/api/jobs/${job.id}/work-order.pdf`,
        download: true,
        fileName: `sub-spec-sheet-${job.title.replace(/[^a-zA-Z0-9 _-]+/g, "").trim().replace(/\s+/g, "-") || job.id}.pdf`,
        fetchInit: { credentials: "include" },
      });
      if (!result.ok) {
        toast({ title: t("jobf.workOrderFailed"), description: result.message, variant: "destructive" });
      }
    } finally {
      setDownloadingWorkOrder(false);
    }
  }

  function confirmComplete() {
    if (!job) return;
    const onDone = () => {
      invalidateCustomerData(queryClient);
      queryClient.invalidateQueries({ queryKey: getListPendingScheduleLeadsQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
      queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
      toast(
        job.leadId
          ? { title: t("jobspage.jobCompleted"), description: t("jobspage.jobCompletedDesc") }
          : { title: t("jobspage.jobCompleted"), description: t("jobspage.jobCompletedNoInvoiceDesc") },
      );
      setConfirmingComplete(false);
      setLocation("/jobs");
    };
    const onErr = () => {
      toast({ title: t("status.error"), description: t("jobspage.failedToCompleteJob"), variant: "destructive" });
      setConfirmingComplete(false);
    };
    if (job.leadId) {
      completeLeadMutation.mutate({ id: job.leadId, data: { stage: "completed" } }, { onSuccess: onDone, onError: onErr });
    } else {
      updateJobMutation.mutate(
        // jobType echoed back — the update schema defaults it to "concrete"
        // when omitted, which would silently retype e.g. a masonry job.
        { id: job.id, data: { title: job.title, clientId: job.clientId, jobType: job.jobType, status: "completed", expectedUpdatedAt: latestUpdatedAtRef.current ?? job.updatedAt } },
        { onSuccess: onDone, onError: onErr },
      );
    }
  }

  // ---------- viewer ----------
  // Inline preview modal (plats, drawings, spec sheets, photos, …). The
  // document is fetched in-context via fetchServerDocBlob — pointing the
  // iframe straight at the auth-gated streaming endpoint can drop the
  // session in an installed PWA and log the user out (see open-server-doc.ts).
  const [viewingDoc, setViewingDoc] = useState<{ blobUrl: string; isImage: boolean } | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const viewingDocRef = useRef<typeof viewingDoc>(null);
  viewingDocRef.current = viewingDoc;

  function closeViewer() {
    setViewingDoc((current) => {
      if (current) URL.revokeObjectURL(current.blobUrl);
      return null;
    });
  }

  // Release the blob URL if the user navigates away with the viewer open.
  useEffect(() => {
    return () => {
      if (viewingDocRef.current) URL.revokeObjectURL(viewingDocRef.current.blobUrl);
    };
  }, []);

  async function openDocPreview(url: string) {
    if (loadingPreview) return;
    setLoadingPreview(true);
    try {
      const result = await fetchServerDocBlob(url, { credentials: "include" });
      if (!result.ok || !result.blobUrl) {
        toast({
          title: t("folder.filePreview"),
          description: result.message,
          variant: "destructive",
        });
        return;
      }
      setViewingDoc((current) => {
        if (current) URL.revokeObjectURL(current.blobUrl);
        return {
          blobUrl: result.blobUrl!,
          isImage: (result.contentType ?? "").startsWith("image/"),
        };
      });
    } finally {
      setLoadingPreview(false);
    }
  }

  if (!validId) {
    return (
      <div className="p-6">
        <p className="text-destructive">{t("jobf.invalidId")}</p>
        <Link href={backHref} className="text-primary underline">{t("jobf.backToLeads")}</Link>
      </div>
    );
  }

  if (loadingJob || !job) {
    return (
      <div className="p-6 space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  return (
    <div className="w-full space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="sm" onClick={() => setLocation(backHref)} data-testid="button-back">
            <ArrowLeft className="h-4 w-4 mr-1" /> {t("btn.back")}
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={downloadWorkOrder}
            disabled={downloadingWorkOrder}
            data-testid="button-download-work-order"
          >
            {downloadingWorkOrder ? (
              <Loader2 className="h-4 w-4 mr-1 animate-spin" />
            ) : (
              <FileDown className="h-4 w-4 mr-1" />
            )}
            {t("jobf.workOrderPdf")}
          </Button>
          {isCompleted ? (
            <Badge
              variant="outline"
              className="border-green-500 text-green-700 bg-green-50 dark:bg-green-950/30 flex items-center gap-1"
              data-testid="badge-job-completed"
            >
              <CheckCircle2 className="h-3.5 w-3.5" /> {t("jobspage.jobCompleted")}
            </Badge>
          ) : (
            <Button
              size="sm"
              onClick={() => setConfirmingComplete(true)}
              disabled={completeLeadMutation.isPending || updateJobMutation.isPending}
              className="bg-green-600 text-white hover:bg-green-700"
              data-testid="button-complete-job"
            >
              <CheckCircle2 className="h-4 w-4 mr-1" /> {t("jobspage.completeJob")}
            </Button>
          )}
        </div>
      </div>

      <PageHeader
        title={job.leadRccNumber ? t("jobf.titleWithRcc", { rcc: job.leadRccNumber, title: job.title }) : job.title}
        description={t("jobf.subtitle")}
      />

      {/* Header card: client + SOW summary */}
      <Card className="rounded-2xl border-border/50">
        <div className="bg-primary/5 px-5 py-3 border-b border-border/30 flex flex-wrap items-center gap-2">
          <FolderOpen className="h-5 w-5 text-primary" />
          <h2 className="font-semibold">{t("jobf.overview")}</h2>
          <Badge variant="outline" className="ml-2">
            {job.status.replace("_", " ").toUpperCase()}
          </Badge>
          {job.permitNeeded && (
            job.permitCompletedAt ? (
              <Badge
                variant="outline"
                className="border-green-500 text-green-700 bg-green-50 dark:bg-green-950/30 flex items-center gap-1"
                data-testid="badge-permit-complete"
              >
                <CheckCircle2 className="h-3.5 w-3.5" /> {t("jobf.permitCompleteBadge")}
              </Badge>
            ) : (
              <>
                <Badge
                  variant="outline"
                  className="border-amber-500 text-amber-700 bg-amber-50 dark:bg-amber-950/30 flex items-center gap-1"
                  data-testid="badge-permit-needed"
                >
                  <Shield className="h-3.5 w-3.5" /> {t("jobf.permitNeeded")}
                </Badge>
                <div className="ml-auto flex flex-wrap items-center gap-2">
                  <input
                    ref={permitFileInputRef}
                    type="file"
                    accept=".pdf,image/*"
                    className="hidden"
                    onChange={handlePermitFileSelected}
                    data-testid="input-permit-upload"
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={startPermitUpload}
                    disabled={uploadingPermit || uploadDocMutation.isPending}
                    data-testid="button-upload-permit"
                  >
                    {uploadingPermit ? (
                      <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />
                    ) : (
                      <Upload className="h-3.5 w-3.5 mr-1" />
                    )}
                    {hasPermitDoc ? "Replace permit" : "Upload permit"}
                  </Button>
                  <Button
                    size="sm"
                    onClick={markPermitComplete}
                    disabled={completingPermit || !hasPermitDoc}
                    data-testid="button-complete-permit"
                  >
                    {completingPermit ? (
                      <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />
                    ) : (
                      <CheckCircle2 className="h-3.5 w-3.5 mr-1" />
                    )}
                    Mark complete
                  </Button>
                </div>
              </>
            )
          )}
        </div>
        <CardContent className="p-5 grid gap-6 md:grid-cols-2">
          <div className="space-y-2">
            <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">Client</h3>
            <div className="font-medium">{job.clientName}</div>
            {job.leadCompany && (
              <div className="text-sm text-muted-foreground flex items-center">
                <Building2 className="h-3.5 w-3.5 mr-2 shrink-0" /> {job.leadCompany}
              </div>
            )}
            {(job.address || job.leadAddress) && (
              <div className="text-sm text-muted-foreground flex items-center">
                <MapPin className="h-3.5 w-3.5 mr-2 shrink-0" />
                {job.address || job.leadAddress}
                {job.city ? `, ${job.city}` : ""}
                {job.state ? `, ${job.state}` : ""}
              </div>
            )}
            {job.leadPhone && (
              <div className="text-sm text-muted-foreground flex items-center">
                <Phone className="h-3.5 w-3.5 mr-2 shrink-0" /> {job.leadPhone}
              </div>
            )}
            {job.leadEmail && (
              <div className="text-sm text-muted-foreground flex items-center">
                <Mail className="h-3.5 w-3.5 mr-2 shrink-0" /> {job.leadEmail}
              </div>
            )}
            {job.totalValue != null && (
              <div className="text-sm flex items-center pt-1">
                <DollarSign className="h-3.5 w-3.5 mr-2 shrink-0 text-green-600" />
                <span className="font-semibold">{formatCurrency(Number(job.totalValue))}</span>
                <span className="text-muted-foreground ml-2 text-xs">job total</span>
              </div>
            )}
            <div className="text-sm flex flex-wrap items-center gap-2 pt-1">
              <CalendarClock className="h-3.5 w-3.5 shrink-0 text-primary" />
              <span className="text-muted-foreground text-xs uppercase tracking-wide font-semibold">
                {t("jobf.startDateLabel")}
              </span>
              {job.startDate ? (
                <span className="font-medium" data-testid="text-job-start-date">
                  {new Date(job.startDate + "T12:00:00").toLocaleDateString(getCurrentLocale(), {
                    weekday: "short",
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                  })}
                </span>
              ) : (
                <span className="text-muted-foreground italic" data-testid="text-job-start-date">
                  {t("jobf.notScheduled")}
                </span>
              )}
              {!isCompleted && (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-2"
                  onClick={openReschedule}
                  data-testid="button-reschedule-job"
                >
                  <Pencil className="h-3 w-3 mr-1" /> {t("jobf.reschedule")}
                </Button>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
                Scope of Work
              </h3>
              {!editingSow ? (
                <Button variant="ghost" size="sm" onClick={() => setEditingSow(true)} data-testid="button-edit-sow">
                  <Pencil className="h-3.5 w-3.5 mr-1" /> Edit
                </Button>
              ) : (
                <div className="flex gap-1">
                  <Button variant="ghost" size="sm" onClick={() => { setEditingSow(false); setSowText(job.description ?? ""); }}>
                    <X className="h-3.5 w-3.5" />
                  </Button>
                  <Button size="sm" onClick={saveSow} disabled={savingSow} data-testid="button-save-sow">
                    {savingSow ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <><Save className="h-3.5 w-3.5 mr-1" /> Save</>}
                  </Button>
                </div>
              )}
            </div>
            {editingSow ? (
              <Textarea
                value={sowText}
                onChange={(e) => setSowText(e.target.value)}
                rows={6}
                placeholder={t("jobf.sowPlaceholder")}
                data-testid="textarea-sow"
              />
            ) : (
              <p className="text-sm whitespace-pre-wrap text-foreground/90 min-h-[80px]">
                {job.description?.trim() || (
                  <span className="text-muted-foreground italic">No scope of work yet. Click Edit to add one.</span>
                )}
              </p>
            )}
            {(job.squareFootage || job.concreteDepth || job.concreteMix) && (
              <div className="text-xs text-muted-foreground pt-2 grid grid-cols-3 gap-2">
                {job.squareFootage ? <div><span className="font-medium">Sq ft:</span> {job.squareFootage}</div> : <div />}
                {job.concreteDepth ? <div><span className="font-medium">Depth:</span> {job.concreteDepth}"</div> : <div />}
                {job.concreteMix ? <div><span className="font-medium">Mix:</span> {job.concreteMix}</div> : <div />}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Quote section */}
      <FolderSection
        icon={<FileText className="h-5 w-5 text-primary" />}
        title="Quote"
        description="Live quote, signed quote PDF, and quote editor."
        actions={
          job.estimateId ? (
            <Link href={`/edit-quote/${job.estimateId}`}>
              <Button variant="outline" size="sm" data-testid="button-edit-quote">
                <PenLine className="h-3.5 w-3.5 mr-1" /> Edit Quote
              </Button>
            </Link>
          ) : null
        }
      >
        {job.estimateId && (
          <div
            className="flex items-center gap-3 p-3 border rounded-lg bg-primary/5 mb-3"
            data-testid="row-live-estimate"
          >
            <div className="h-10 w-10 rounded bg-primary/10 flex items-center justify-center shrink-0">
              <FileText className="h-5 w-5 text-primary" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="font-medium text-sm">Live Quote (current draft)</div>
              <div className="text-xs text-muted-foreground">
                Always reflects the latest line items in the editor.
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <Link href={`/view-quote/${job.estimateId}`}>
                <Button variant="ghost" size="sm" data-testid="button-view-live-quote">
                  <Eye className="h-3.5 w-3.5" />
                </Button>
              </Link>
              <Link href={`/edit-quote/${job.estimateId}`}>
                <Button variant="ghost" size="sm" data-testid="button-edit-live-quote">
                  <Pencil className="h-3.5 w-3.5" />
                </Button>
              </Link>
            </div>
          </div>
        )}
        <DocList
          docs={quoteDocs}
          loading={loadingDocs}
          category="signed-quote"
          uploadLabel="Upload signed quote"
          accept=".pdf,image/*"
          onUpload={(f) => uploadDoc(f, "signed-quote")}
          onDelete={deleteDoc}
          onReplace={(f, oldId) => replaceDoc(f, oldId, "signed-quote")}
          onView={openDocPreview}
          uploading={uploadDocMutation.isPending}
          emptyText="No signed quote uploaded yet."
        />
      </FolderSection>

      {/* Photos section */}
      <FolderSection
        icon={<Camera className="h-5 w-5 text-primary" />}
        title="Photos"
        description="Before, during, and after photos for this job."
      >
        <PhotoGrid
          photos={photos}
          loading={loadingPhotos}
          onUpload={uploadPhotos}
          onDelete={deletePhoto}
          onEditCaption={updatePhotoCaption}
          uploading={uploadPhotoMutation.isPending}
          onView={openDocPreview}
        />
      </FolderSection>

      {/* Concrete Spec Sheet section */}
      <FolderSection
        icon={<ClipboardList className="h-5 w-5 text-primary" />}
        title="Concrete Spec Sheet"
        description="Mix design, depth, rebar, and PSI requirements."
      >
        <DocList
          docs={specSheetDocs}
          loading={loadingDocs}
          category="spec-sheet"
          uploadLabel="Upload spec sheet"
          accept=".pdf,image/*,.doc,.docx"
          onUpload={(f) => uploadDoc(f, "spec-sheet")}
          onDelete={deleteDoc}
          onReplace={(f, oldId) => replaceDoc(f, oldId, "spec-sheet")}
          onView={openDocPreview}
          uploading={uploadDocMutation.isPending}
          emptyText="No spec sheet uploaded yet."
        />
      </FolderSection>

      {/* Drawings section */}
      <FolderSection
        icon={<PenLine className="h-5 w-5 text-primary" />}
        title="Drawings"
        description="Site drawings, layouts, and elevation sketches."
      >
        <DocList
          docs={drawingDocs}
          loading={loadingDocs}
          category="drawing"
          uploadLabel="Upload drawing"
          accept=".pdf,image/*"
          onUpload={(f) => uploadDoc(f, "drawing")}
          onDelete={deleteDoc}
          onReplace={(f, oldId) => replaceDoc(f, oldId, "drawing")}
          onView={openDocPreview}
          uploading={uploadDocMutation.isPending}
          emptyText="No drawings uploaded yet."
        />
      </FolderSection>

      {/* Plat of Survey section — customer uploads arrive here via the
          public plat-upload link emailed after signing a permit job. */}
      <FolderSection
        icon={<MapIcon className="h-5 w-5 text-primary" />}
        title="Plat of Survey"
        description="Plats of survey uploaded by the customer or the team for the permit."
      >
        <DocList
          docs={platSurveyDocs}
          loading={loadingDocs}
          category="plat-of-survey"
          uploadLabel="Upload plat of survey"
          accept=".pdf,image/*"
          onUpload={(f) => uploadDoc(f, "plat-of-survey")}
          onDelete={deleteDoc}
          onReplace={(f, oldId) => replaceDoc(f, oldId, "plat-of-survey")}
          onView={openDocPreview}
          uploading={uploadDocMutation.isPending}
          emptyText="No plat of survey uploaded yet."
        />
      </FolderSection>

      {/* Sub Pricing section */}
      <FolderSection
        icon={<Receipt className="h-5 w-5 text-primary" />}
        title="Sub Pricing"
        description="What the sub gets paid plus any uploaded invoices or transactions from the sub."
      >
        <div className="rounded-xl border bg-muted/30 p-4 mb-3">
          {subPayout != null ? (
            <div className="flex items-center justify-between gap-3">
              <div className="flex-1">
                <div className="text-xs text-muted-foreground uppercase tracking-wide">Sub Payout</div>
                {editingPayout ? (
                  <div className="mt-1 flex items-center gap-2">
                    <Input
                      type="text"
                      inputMode="decimal"
                      value={payoutInput}
                      onChange={(e) => setPayoutInput(e.target.value)}
                      className="max-w-[160px]"
                      data-testid="input-sub-payout"
                    />
                    <Button
                      size="sm"
                      onClick={saveSubPayout}
                      disabled={updateLeadMutation.isPending}
                      data-testid="button-save-sub-payout"
                    >
                      {updateLeadMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditingPayout(false)}>
                      Cancel
                    </Button>
                    {storedSubPayout != null && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={resetSubPayout}
                        disabled={updateLeadMutation.isPending}
                        data-testid="button-reset-sub-payout"
                      >
                        Reset to auto
                      </Button>
                    )}
                  </div>
                ) : (
                  <div className="text-2xl font-semibold text-green-700" data-testid="text-sub-payout">
                    {formatCurrency(subPayout)}
                  </div>
                )}
                <div className="text-xs text-muted-foreground mt-1">
                  {storedSubPayout != null && suggestedSubPayout != null && storedSubPayout !== suggestedSubPayout
                    ? `Custom amount (suggested: ${formatCurrency(suggestedSubPayout)}). Updates automatically if the quote price changes.`
                    : subPayoutBase != null
                      ? t("jobf.subPayoutAutoNote", { price: formatCurrency(subPayoutBase), percent: String(subPayoutPercent) })
                      : "Follows the quote price automatically."}
                </div>
              </div>
              <div className="flex flex-col items-end gap-2">
                <DollarSign className="h-8 w-8 text-green-500/60" />
                {job?.leadId != null && !editingPayout && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setPayoutInput(subPayout != null ? String(subPayout) : "");
                      setEditingPayout(true);
                    }}
                    data-testid="button-edit-sub-payout"
                  >
                    Edit
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="text-sm text-muted-foreground">
              No estimated lead value set yet, so the sub payout can't be computed.
            </div>
          )}
        </div>
        <DocList
          docs={subInvoiceDocs}
          loading={loadingDocs}
          category="sub-invoice"
          uploadLabel="Upload sub invoice / transaction"
          accept=".pdf,image/*"
          onUpload={(f) => uploadDoc(f, "sub-invoice")}
          onDelete={deleteDoc}
          onReplace={(f, oldId) => replaceDoc(f, oldId, "sub-invoice")}
          onView={openDocPreview}
          uploading={uploadDocMutation.isPending}
          emptyText="No sub invoices or transactions uploaded yet."
        />
      </FolderSection>

      {/* Payments / deposits tracker */}
      <FolderSection
        icon={<DollarSign className="h-5 w-5 text-primary" />}
        title={t("folder.deposits.title")}
        description={t("folder.deposits.description")}
      >
        <div className="rounded-xl border bg-muted/30 p-4 mb-4">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-xs text-muted-foreground uppercase tracking-wide">{t("folder.deposits.totalLabel")}</div>
              <div className="text-2xl font-semibold text-green-700">{formatCurrency(depositsTotal)}</div>
              <div className="text-xs text-muted-foreground">
                {t("folder.deposits.count", { n: deposits.length })}
              </div>
            </div>
            <DollarSign className="h-8 w-8 text-green-500/60" />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-[140px_160px_1fr_auto] gap-2 items-end mb-4">
          <div>
            <label className="text-xs text-muted-foreground mb-1 block">{t("folder.deposits.amount")}</label>
            <Input
              type="number"
              step="0.01"
              min="0"
              inputMode="decimal"
              placeholder="0.00"
              value={depositAmount}
              onChange={(e) => setDepositAmount(e.target.value)}
              className="rounded-xl text-right"
              data-testid="input-deposit-amount"
            />
          </div>
          <div>
            <label className="text-xs text-muted-foreground mb-1 block">{t("folder.deposits.date")}</label>
            <Input
              type="date"
              value={depositDate}
              onChange={(e) => setDepositDate(e.target.value)}
              className="rounded-xl"
              data-testid="input-deposit-date"
            />
          </div>
          <div>
            <label className="text-xs text-muted-foreground mb-1 block">
              {t("folder.deposits.note")} <span className="text-muted-foreground/70">{t("common.optional")}</span>
            </label>
            <Input
              placeholder={t("folder.deposits.notePlaceholder")}
              value={depositNote}
              onChange={(e) => setDepositNote(e.target.value)}
              className="rounded-xl"
              data-testid="input-deposit-note"
            />
          </div>
          <Button
            type="button"
            onClick={addDeposit}
            disabled={addingDeposit}
            className="rounded-xl gap-1"
            data-testid="button-add-deposit"
          >
            {addingDeposit ? <Loader2 className="h-4 w-4 animate-spin" /> : <DollarSign className="h-4 w-4" />}
            {t("folder.deposits.add")}
          </Button>
        </div>

        {loadingDeposits ? (
          <div className="space-y-2">
            <Skeleton className="h-12 w-full rounded-xl" />
            <Skeleton className="h-12 w-full rounded-xl" />
          </div>
        ) : deposits.length === 0 ? (
          <div className="text-sm text-muted-foreground py-2">{t("folder.deposits.empty")}</div>
        ) : (
          <div className="space-y-2">
            {deposits.map((d) => (
              <div
                key={d.id}
                className="flex items-center justify-between gap-3 rounded-xl border bg-background px-4 py-3"
                data-testid={`row-deposit-${d.id}`}
              >
                <div className="min-w-0">
                  <div className="font-semibold text-green-700">{formatCurrency(Number(d.amount))}</div>
                  <div className="text-xs text-muted-foreground">
                    {d.receivedDate}
                    {d.note ? <span className="text-foreground/70"> · {d.note}</span> : null}
                  </div>
                </div>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-9 w-9 text-muted-foreground hover:text-destructive shrink-0"
                  onClick={() => deleteDeposit(d.id)}
                  disabled={deletingDepositId === d.id}
                  title={t("btn.delete")}
                  data-testid={`button-delete-deposit-${d.id}`}
                >
                  {deletingDepositId === d.id ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Trash2 className="h-4 w-4" />
                  )}
                </Button>
              </div>
            ))}
          </div>
        )}
      </FolderSection>

      {/* Certified Payroll (WH-347) section */}
      <FolderSection
        icon={<HardHat className="h-5 w-5 text-primary" />}
        title={t("certifiedPayroll.section.title")}
        description={t("certifiedPayroll.section.description")}
      >
        <CertifiedPayrollSection jobId={jobId} />
      </FolderSection>

      {/* Viewer */}
      {viewingDoc && (
        <div
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
          onClick={closeViewer}
        >
          <div className="relative max-w-5xl w-full max-h-[90vh] bg-background rounded-xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <button
              onClick={closeViewer}
              className="absolute top-2 right-2 z-10 h-8 w-8 rounded-full bg-background/80 flex items-center justify-center hover:bg-background"
              data-testid="button-close-viewer"
            >
              <X className="h-4 w-4" />
            </button>
            {viewingDoc.isImage ? (
              // Images render in an <img> (pinch-zoom friendly on mobile,
              // unlike an iframe-wrapped image).
              <div className="w-full h-[85vh] flex items-center justify-center bg-background overflow-auto">
                <img
                  src={viewingDoc.blobUrl}
                  alt="File preview"
                  className="max-w-full max-h-full object-contain"
                  data-testid="img-doc-preview"
                />
              </div>
            ) : (
              <iframe src={viewingDoc.blobUrl} className="w-full h-[85vh] bg-background" title="File preview" data-testid="iframe-doc-preview" />
            )}
          </div>
        </div>
      )}

      <Dialog open={rescheduling} onOpenChange={(o) => !o && setRescheduling(false)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("jobf.rescheduleTitle")}</DialogTitle>
            <DialogDescription>{t("jobf.rescheduleDesc")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="reschedule-date">
              {t("jobf.newStartDate")}
            </label>
            <Input
              id="reschedule-date"
              type="date"
              value={rescheduleDate}
              onChange={(e) => setRescheduleDate(e.target.value)}
              data-testid="input-reschedule-date"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRescheduling(false)} disabled={savingReschedule}>
              {t("common.cancel")}
            </Button>
            <Button
              onClick={saveReschedule}
              disabled={savingReschedule || !rescheduleDate}
              data-testid="button-confirm-reschedule"
            >
              {savingReschedule ? (
                <Loader2 className="h-4 w-4 mr-1 animate-spin" />
              ) : (
                <CalendarClock className="h-4 w-4 mr-1" />
              )}
              {t("jobf.reschedule")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirmingComplete} onOpenChange={(o) => !o && setConfirmingComplete(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("jobspage.completeJobQ")}</AlertDialogTitle>
            <AlertDialogDescription>
              {job.leadId ? t("jobspage.completeJobDesc") : t("jobspage.completeJobNoInvoiceDesc")}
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
    </div>
  );
}

// --- subcomponents -------------------------------------------------------

function FolderSection({
  icon,
  title,
  description,
  actions,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  description?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Card className="rounded-2xl border-border/50">
      <div className="bg-primary/5 px-5 py-3 border-b border-border/30 flex items-center justify-between">
        <div className="flex items-center gap-2">
          {icon}
          <div>
            <h2 className="font-semibold leading-tight">{title}</h2>
            {description && <div className="text-xs text-muted-foreground">{description}</div>}
          </div>
        </div>
        {actions}
      </div>
      <CardContent className="p-5">{children}</CardContent>
    </Card>
  );
}

// --- Certified Payroll (WH-347) ------------------------------------------

interface CpSettings {
  certifiedPayrollEnabled: boolean;
  cpProjectName: string | null;
  cpContractNumber: string | null;
  cpAwardingAgency: string | null;
}
interface CpClassification {
  id?: number;
  name: string;
  baseWage: string | number;
  fringeRate: string | number;
}
interface CpReport {
  id: number;
  payrollNumber: number;
  weekStart: string;
  weekEnding: string;
  warnings: unknown[];
  warningsAcknowledgedAt: string | null;
  warningsAcknowledgedBy: string | null;
  createdAt: string;
  updatedAt: string;
}
interface CpData {
  settings: CpSettings;
  classifications: CpClassification[];
  reports: CpReport[];
}
interface CpPreviewWarning {
  code: string;
  workerId: number;
  workerName: string;
  detail?: string;
}
interface CpPreviewRow {
  workerName: string;
  classification: string | null;
  straightHours: number;
  overtimeHours: number;
  grossThisProject: number;
}
interface CpPreview {
  report: {
    weekStart: string;
    weekEnding: string;
    rows: CpPreviewRow[];
    totalGrossThisProject: number;
  };
  warnings: CpPreviewWarning[];
}

// Snap an ISO date (YYYY-MM-DD) to the preceding Sunday (inclusive).
function precedingSunday(iso: string): string {
  const d = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  d.setDate(d.getDate() - d.getDay());
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const CP_QUERY_KEY = (jobId: number) => ["certified-payroll", jobId] as const;

function CertifiedPayrollSection({ jobId }: { jobId: number }) {
  const t = useT();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const validId = Number.isFinite(jobId) && jobId > 0;

  const { data, isLoading } = useQuery<CpData>({
    queryKey: CP_QUERY_KEY(jobId),
    queryFn: () => apiGet<CpData>(`/jobs/${jobId}/certified-payroll`),
    enabled: validId,
  });

  // Settings form state.
  const [enabled, setEnabled] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [contractNumber, setContractNumber] = useState("");
  const [awardingAgency, setAwardingAgency] = useState("");
  const [savingSettings, setSavingSettings] = useState(false);

  // Classifications editor state.
  const [rows, setRows] = useState<CpClassification[]>([]);
  const [savingClasses, setSavingClasses] = useState(false);

  // Week picker + preview state.
  const [weekStart, setWeekStart] = useState("");
  const [preview, setPreview] = useState<CpPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [regeneratingId, setRegeneratingId] = useState<number | null>(null);
  const [downloadingId, setDownloadingId] = useState<number | null>(null);
  // Compliance acknowledgment prompt: set when the server refuses generation
  // over blocking warnings (unapproved week / missing classification).
  const [ackPrompt, setAckPrompt] = useState<{
    week: string;
    isRegenerate: boolean;
    reportId?: number;
    warnings: CpPreviewWarning[];
  } | null>(null);

  // Hydrate the local form state whenever server data arrives.
  useEffect(() => {
    // Guard `settings` too: tests (and unexpected server errors) can resolve
    // this fetch with a body that isn't the expected shape.
    if (!data?.settings) return;
    setEnabled(Boolean(data.settings.certifiedPayrollEnabled));
    setProjectName(data.settings.cpProjectName ?? "");
    setContractNumber(data.settings.cpContractNumber ?? "");
    setAwardingAgency(data.settings.cpAwardingAgency ?? "");
    setRows(
      data.classifications.map((c) => ({
        id: c.id,
        name: c.name,
        baseWage: String(c.baseWage ?? ""),
        fringeRate: String(c.fringeRate ?? ""),
      })),
    );
  }, [data]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: CP_QUERY_KEY(jobId) });

  async function saveSettings() {
    setSavingSettings(true);
    try {
      await apiSend(`/jobs/${jobId}/certified-payroll/settings`, "PUT", {
        certifiedPayrollEnabled: enabled,
        cpProjectName: projectName.trim() || undefined,
        cpContractNumber: contractNumber.trim() || undefined,
        cpAwardingAgency: awardingAgency.trim() || undefined,
      });
      await refresh();
      toast({ title: t("certifiedPayroll.settingsSaved") });
    } catch (err) {
      toast({
        title: t("certifiedPayroll.settingsSaveFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setSavingSettings(false);
    }
  }

  async function saveClassifications() {
    if (rows.some((r) => !r.name.trim())) {
      toast({ title: t("certifiedPayroll.classifications.nameRequired"), variant: "destructive" });
      return;
    }
    setSavingClasses(true);
    try {
      await apiSend(`/jobs/${jobId}/certified-payroll/classifications`, "PUT", {
        classifications: rows.map((r) => ({
          name: r.name.trim(),
          baseWage: Number(r.baseWage) || 0,
          fringeRate: Number(r.fringeRate) || 0,
        })),
      });
      await refresh();
      toast({ title: t("certifiedPayroll.classifications.saved") });
    } catch (err) {
      toast({
        title: t("certifiedPayroll.classifications.saveFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setSavingClasses(false);
    }
  }

  function onWeekChange(value: string) {
    if (!value) {
      setWeekStart("");
      return;
    }
    const sunday = precedingSunday(value);
    setWeekStart(sunday);
    if (sunday !== value) {
      toast({ title: t("certifiedPayroll.weekPicker.snapped", { date: sunday }) });
    }
  }

  async function loadPreview() {
    if (!weekStart) return;
    setPreviewing(true);
    setPreview(null);
    try {
      const res = await apiGet<CpPreview>(
        `/jobs/${jobId}/certified-payroll/preview?weekStart=${weekStart}`,
      );
      setPreview(res);
    } catch (err) {
      toast({
        title: t("certifiedPayroll.preview.failed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setPreviewing(false);
    }
  }

  async function generateReport(
    week: string,
    isRegenerate: boolean,
    reportId?: number,
    acknowledgeWarnings = false,
  ) {
    if (!week) return;
    if (isRegenerate) setRegeneratingId(reportId ?? null);
    else setGenerating(true);
    try {
      const res = await fetch(`${BASE}/api/jobs/${jobId}/certified-payroll/reports`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ weekStart: week, acknowledgeWarnings }),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        // Compliance gate: blocking warnings need an explicit per-generation
        // acknowledgment — surface them in a confirm dialog instead of a toast.
        if (res.status === 409 && body.code === "warnings_ack_required") {
          setAckPrompt({
            week,
            isRegenerate,
            reportId,
            warnings: Array.isArray(body.blockingWarnings)
              ? (body.blockingWarnings as CpPreviewWarning[])
              : [],
          });
          return;
        }
        throw new Error(typeof body.error === "string" ? body.error : translate("folder.requestFailed", { status: res.status }));
      }
      await refresh();
      toast({ title: t(isRegenerate ? "certifiedPayroll.reports.regenerated" : "certifiedPayroll.generated") });
    } catch (err) {
      toast({
        title: t("certifiedPayroll.generateFailed"),
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setGenerating(false);
      setRegeneratingId(null);
    }
  }

  async function downloadPdf(report: CpReport) {
    setDownloadingId(report.id);
    try {
      const res = await openServerDoc({
        url: `${BASE}/api/certified-payroll/reports/${report.id}/pdf`,
        download: true,
        fileName: `WH-347-${report.payrollNumber}.pdf`,
        fetchInit: { credentials: "include" },
      });
      if (!res.ok) {
        toast({
          title: t("certifiedPayroll.reports.downloadFailed"),
          description: res.message,
          variant: "destructive",
        });
      }
    } finally {
      setDownloadingId(null);
    }
  }

  if (isLoading) {
    return (
      <div className="space-y-2">
        <Skeleton className="h-10 w-full rounded-xl" />
        <Skeleton className="h-24 w-full rounded-xl" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Settings */}
      <div className="space-y-4">
        <label className="flex items-center gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            data-testid="checkbox-cp-enabled"
          />
          <span className="text-sm font-medium">{t("certifiedPayroll.enabledLabel")}</span>
        </label>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="text-xs text-muted-foreground mb-1 block">{t("certifiedPayroll.projectName")}</label>
            <Input value={projectName} onChange={(e) => setProjectName(e.target.value)} className="rounded-xl" data-testid="input-cp-project-name" />
          </div>
          <div>
            <label className="text-xs text-muted-foreground mb-1 block">{t("certifiedPayroll.contractNumber")}</label>
            <Input value={contractNumber} onChange={(e) => setContractNumber(e.target.value)} className="rounded-xl" data-testid="input-cp-contract-number" />
          </div>
          <div>
            <label className="text-xs text-muted-foreground mb-1 block">{t("certifiedPayroll.awardingAgency")}</label>
            <Input value={awardingAgency} onChange={(e) => setAwardingAgency(e.target.value)} className="rounded-xl" data-testid="input-cp-awarding-agency" />
          </div>
        </div>
        <Button onClick={saveSettings} disabled={savingSettings} className="rounded-xl gap-1" data-testid="button-cp-save-settings">
          {savingSettings ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          {t("certifiedPayroll.saveSettings")}
        </Button>
      </div>

      {/* Work classifications */}
      <div className="space-y-3 border-t border-border/40 pt-4">
        <div>
          <h3 className="font-semibold text-sm">{t("certifiedPayroll.classifications.title")}</h3>
          <p className="text-xs text-muted-foreground">{t("certifiedPayroll.classifications.description")}</p>
        </div>
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("certifiedPayroll.classifications.empty")}</p>
        ) : (
          <div className="space-y-2">
            <div className="hidden sm:grid grid-cols-[1fr_140px_140px_auto] gap-2 text-xs text-muted-foreground">
              <span>{t("certifiedPayroll.classifications.name")}</span>
              <span>{t("certifiedPayroll.classifications.baseWage")}</span>
              <span>{t("certifiedPayroll.classifications.fringeRate")}</span>
              <span />
            </div>
            {rows.map((row, i) => (
              <div key={i} className="grid grid-cols-1 sm:grid-cols-[1fr_140px_140px_auto] gap-2 items-center" data-testid={`row-cp-classification-${i}`}>
                <Input
                  value={row.name}
                  onChange={(e) => setRows((prev) => prev.map((r, j) => (j === i ? { ...r, name: e.target.value } : r)))}
                  placeholder={t("certifiedPayroll.classifications.name")}
                  className="rounded-xl"
                  data-testid={`input-cp-class-name-${i}`}
                />
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  inputMode="decimal"
                  value={String(row.baseWage)}
                  onChange={(e) => setRows((prev) => prev.map((r, j) => (j === i ? { ...r, baseWage: e.target.value } : r)))}
                  placeholder="0.00"
                  className="rounded-xl text-right"
                  data-testid={`input-cp-class-base-${i}`}
                />
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  inputMode="decimal"
                  value={String(row.fringeRate)}
                  onChange={(e) => setRows((prev) => prev.map((r, j) => (j === i ? { ...r, fringeRate: e.target.value } : r)))}
                  placeholder="0.00"
                  className="rounded-xl text-right"
                  data-testid={`input-cp-class-fringe-${i}`}
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="h-9 w-9 text-muted-foreground hover:text-destructive"
                  onClick={() => setRows((prev) => prev.filter((_, j) => j !== i))}
                  title={t("certifiedPayroll.classifications.remove")}
                  data-testid={`button-cp-remove-class-${i}`}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            ))}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="rounded-xl gap-1"
            onClick={() => setRows((prev) => [...prev, { name: "", baseWage: "", fringeRate: "" }])}
            data-testid="button-cp-add-class"
          >
            <Plus className="h-4 w-4" /> {t("certifiedPayroll.classifications.add")}
          </Button>
          <Button onClick={saveClassifications} disabled={savingClasses} className="rounded-xl gap-1" data-testid="button-cp-save-classes">
            {savingClasses ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {t("certifiedPayroll.classifications.save")}
          </Button>
        </div>
      </div>

      {/* Week picker + preview + generate */}
      {enabled ? (
        <div className="space-y-3 border-t border-border/40 pt-4">
          <div className="flex flex-wrap items-end gap-2">
            <div>
              <label className="text-xs text-muted-foreground mb-1 block">{t("certifiedPayroll.weekPicker.label")}</label>
              <Input
                type="date"
                value={weekStart}
                onChange={(e) => onWeekChange(e.target.value)}
                className="rounded-xl"
                data-testid="input-cp-week-start"
              />
            </div>
            <Button
              type="button"
              variant="outline"
              className="rounded-xl gap-1"
              onClick={loadPreview}
              disabled={!weekStart || previewing}
              data-testid="button-cp-preview"
            >
              {previewing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Eye className="h-4 w-4" />}
              {t("certifiedPayroll.preview.button")}
            </Button>
            <Button
              type="button"
              className="rounded-xl gap-1"
              onClick={() => generateReport(weekStart, false)}
              disabled={!weekStart || generating}
              data-testid="button-cp-generate"
            >
              {generating ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
              {t("certifiedPayroll.generate")}
            </Button>
          </div>

          {preview && (
            <div className="rounded-xl border bg-muted/30 p-4 space-y-3">
              <h4 className="text-sm font-semibold">
                {t("certifiedPayroll.preview.title", { weekEnding: preview.report.weekEnding })}
              </h4>
              {preview.warnings.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {preview.warnings.map((w, i) => (
                    <Badge key={i} variant="destructive" data-testid={`badge-cp-warning-${i}`}>
                      {w.workerName}: {t(`certifiedPayroll.warning.${w.code}`)}
                      {w.detail ? ` — ${w.detail}` : ""}
                    </Badge>
                  ))}
                </div>
              )}
              {preview.report.rows.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t("certifiedPayroll.preview.empty")}</p>
              ) : (
                <div className="overflow-x-auto rounded border bg-background">
                  <table className="w-full text-xs">
                    <thead className="bg-muted/50 text-muted-foreground">
                      <tr>
                        <th className="text-left font-medium px-3 py-2">{t("certifiedPayroll.preview.col.worker")}</th>
                        <th className="text-left font-medium px-3 py-2">{t("certifiedPayroll.preview.col.classification")}</th>
                        <th className="text-right font-medium px-3 py-2">{t("certifiedPayroll.preview.col.st")}</th>
                        <th className="text-right font-medium px-3 py-2">{t("certifiedPayroll.preview.col.ot")}</th>
                        <th className="text-right font-medium px-3 py-2">{t("certifiedPayroll.preview.col.gross")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.report.rows.map((r, i) => (
                        <tr key={i} className="border-t" data-testid={`row-cp-preview-${i}`}>
                          <td className="px-3 py-2">{r.workerName}</td>
                          <td className="px-3 py-2">{r.classification ?? "—"}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{r.straightHours}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{r.overtimeHours}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{formatCurrency(r.grossThisProject)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <p className="text-sm font-medium">
                {t("certifiedPayroll.preview.totalGross", { amount: formatCurrency(preview.report.totalGrossThisProject) })}
              </p>
            </div>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground border-t border-border/40 pt-4">{t("certifiedPayroll.notEnabled")}</p>
      )}

      {/* Blocking-warning acknowledgment prompt */}
      <AlertDialog open={ackPrompt !== null} onOpenChange={(open) => { if (!open) setAckPrompt(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("certifiedPayroll.ack.title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("certifiedPayroll.ack.description")}</AlertDialogDescription>
          </AlertDialogHeader>
          {ackPrompt && ackPrompt.warnings.length > 0 && (
            <ul className="space-y-1 text-sm" data-testid="list-cp-ack-warnings">
              {ackPrompt.warnings.map((w, i) => (
                <li key={i} className="flex items-start gap-2" data-testid={`item-cp-ack-warning-${i}`}>
                  <Shield className="h-4 w-4 mt-0.5 text-destructive shrink-0" />
                  <span>
                    <span className="font-medium">{w.workerName}</span>: {t(`certifiedPayroll.warning.${w.code}`)}
                    {w.detail ? ` — ${w.detail}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-cp-ack-cancel">{t("certifiedPayroll.ack.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              data-testid="button-cp-ack-confirm"
              onClick={() => {
                if (!ackPrompt) return;
                const { week, isRegenerate, reportId } = ackPrompt;
                setAckPrompt(null);
                void generateReport(week, isRegenerate, reportId, true);
              }}
            >
              {t("certifiedPayroll.ack.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Reports history */}
      <div className="space-y-2 border-t border-border/40 pt-4">
        <h3 className="font-semibold text-sm">{t("certifiedPayroll.reports.title")}</h3>
        {(data?.reports ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("certifiedPayroll.reports.empty")}</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-muted-foreground text-xs">
                <tr>
                  <th className="text-left font-medium px-3 py-2">{t("certifiedPayroll.reports.col.payrollNumber")}</th>
                  <th className="text-left font-medium px-3 py-2">{t("certifiedPayroll.reports.col.weekEnding")}</th>
                  <th className="text-left font-medium px-3 py-2">{t("certifiedPayroll.reports.col.warnings")}</th>
                  <th className="text-right font-medium px-3 py-2">{t("certifiedPayroll.reports.col.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {(data?.reports ?? []).map((r) => {
                  const warningCount = Array.isArray(r.warnings) ? r.warnings.length : 0;
                  return (
                    <tr key={r.id} className="border-t" data-testid={`row-cp-report-${r.id}`}>
                      <td className="px-3 py-2 font-mono">{r.payrollNumber}</td>
                      <td className="px-3 py-2">{r.weekEnding}</td>
                      <td className="px-3 py-2">
                        {warningCount > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="destructive" data-testid={`badge-cp-report-warnings-${r.id}`}>
                              {t("certifiedPayroll.reports.warningCount", { count: warningCount })}
                            </Badge>
                            {r.warningsAcknowledgedAt && (
                              <Badge variant="outline" data-testid={`badge-cp-report-ack-${r.id}`}>
                                {t("certifiedPayroll.reports.acknowledgedBy", {
                                  name: r.warningsAcknowledgedBy ?? "—",
                                  date: new Date(r.warningsAcknowledgedAt).toLocaleString(getCurrentLocale(), {
                                    dateStyle: "medium",
                                    timeStyle: "short",
                                  }),
                                })}
                              </Badge>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">{t("certifiedPayroll.reports.noWarnings")}</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex items-center justify-end gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="rounded-xl gap-1"
                            onClick={() => downloadPdf(r)}
                            disabled={downloadingId === r.id}
                            data-testid={`button-cp-download-${r.id}`}
                          >
                            {downloadingId === r.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileDown className="h-3.5 w-3.5" />}
                            {t("certifiedPayroll.reports.download")}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="rounded-xl"
                            onClick={() => generateReport(r.weekStart, true, r.id)}
                            disabled={regeneratingId === r.id}
                            data-testid={`button-cp-regenerate-${r.id}`}
                          >
                            {regeneratingId === r.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : t("certifiedPayroll.reports.regenerate")}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function DocList({
  docs,
  loading,
  category,
  uploadLabel,
  accept,
  onUpload,
  onDelete,
  onReplace,
  onView,
  uploading,
  emptyText,
}: {
  docs: JobDoc[];
  loading: boolean;
  category: string;
  uploadLabel: string;
  accept: string;
  onUpload: (f: File) => void;
  onDelete: (id: number) => void;
  onReplace: (f: File, oldId: number) => void;
  onView: (url: string) => void;
  uploading: boolean;
  emptyText: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceRefs = useRef<Map<number, HTMLInputElement>>(new Map());

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <input
          ref={inputRef}
          type="file"
          accept={accept}
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (inputRef.current) inputRef.current.value = "";
            if (f) onUpload(f);
          }}
          data-testid={`input-upload-${category}`}
        />
        <Button
          variant="outline"
          size="sm"
          onClick={() => inputRef.current?.click()}
          disabled={uploading}
          data-testid={`button-upload-${category}`}
        >
          {uploading ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <Upload className="h-3.5 w-3.5 mr-1" />}
          {uploadLabel}
        </Button>
      </div>

      {loading ? (
        <Skeleton className="h-20 w-full" />
      ) : docs.length === 0 ? (
        <div className="text-sm text-muted-foreground italic">{emptyText}</div>
      ) : (
        <div className="space-y-2">
          {docs.map((doc) => {
            const url = fileUrl(doc.driveFileId, doc.objectPath);
            return (
              <div
                key={doc.id}
                className="flex items-center gap-3 p-3 border rounded-lg bg-card"
                data-testid={`row-doc-${doc.id}`}
              >
                <div className="h-10 w-10 rounded bg-muted flex items-center justify-center shrink-0">
                  {isImage(doc.fileType) ? (
                    <ImageIcon className="h-5 w-5 text-muted-foreground" />
                  ) : (
                    <FileIcon className="h-5 w-5 text-muted-foreground" />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="font-medium text-sm truncate">{doc.fileName}</div>
                  <div className="text-xs text-muted-foreground">
                    {new Date(doc.createdAt).toLocaleDateString()}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {url && (
                    <Button variant="ghost" size="sm" onClick={() => onView(url)} data-testid={`button-view-doc-${doc.id}`}>
                      <Eye className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  <input
                    ref={(el) => {
                      if (el) replaceRefs.current.set(doc.id, el);
                      else replaceRefs.current.delete(doc.id);
                    }}
                    type="file"
                    accept={accept}
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      const el = replaceRefs.current.get(doc.id);
                      if (el) el.value = "";
                      if (f) onReplace(f, doc.id);
                    }}
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => replaceRefs.current.get(doc.id)?.click()}
                    disabled={uploading}
                    data-testid={`button-replace-doc-${doc.id}`}
                    title="Replace"
                  >
                    <Upload className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => onDelete(doc.id)}
                    data-testid={`button-delete-doc-${doc.id}`}
                    title="Delete"
                  >
                    <Trash2 className="h-3.5 w-3.5 text-destructive" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function PhotoGrid({
  photos,
  loading,
  onUpload,
  onDelete,
  onEditCaption,
  uploading,
  onView,
}: {
  photos: Photo[];
  loading: boolean;
  onUpload: (files: File[]) => void;
  onDelete: (id: number) => void;
  onEditCaption: (id: number, caption: string) => Promise<boolean>;
  uploading: boolean;
  onView: (url: string) => void;
}) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editingText, setEditingText] = useState("");
  const [savingCaption, setSavingCaption] = useState(false);

  function startEdit(p: Photo) {
    setEditingId(p.id);
    setEditingText(p.caption ?? "");
  }
  function cancelEdit() {
    setEditingId(null);
    setEditingText("");
  }
  async function saveEdit(id: number) {
    setSavingCaption(true);
    const ok = await onEditCaption(id, editingText);
    setSavingCaption(false);
    if (ok) cancelEdit();
  }
  return (
    <div className="space-y-3">
      <div>
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => {
            const list = e.target.files;
            const files = list ? Array.from(list) : [];
            if (inputRef.current) inputRef.current.value = "";
            if (files.length > 0) onUpload(files);
          }}
          data-testid="input-upload-photo"
        />
        <Button
          variant="outline"
          size="sm"
          onClick={() => inputRef.current?.click()}
          disabled={uploading}
          data-testid="button-upload-photo"
        >
          {uploading ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <Camera className="h-3.5 w-3.5 mr-1" />}
          Upload photos
        </Button>
        <span className="text-xs text-muted-foreground ml-2">
          You can select multiple images at once.
        </span>
      </div>
      {loading ? (
        <Skeleton className="h-32 w-full" />
      ) : photos.length === 0 ? (
        <div className="text-sm text-muted-foreground italic">No photos yet.</div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
          {photos.map((p) => {
            const url = fileUrl(p.driveFileId, p.objectPath);
            return (
              <div
                key={p.id}
                className="relative group rounded-lg overflow-hidden border bg-muted aspect-square"
                data-testid={`tile-photo-${p.id}`}
              >
                {url ? (
                  <img
                    src={url}
                    alt={p.caption ?? ""}
                    className="w-full h-full object-cover cursor-pointer"
                    onClick={() => onView(url)}
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center">
                    <ImageIcon className="h-8 w-8 text-muted-foreground" />
                  </div>
                )}
                <div className="absolute top-1 right-1 flex gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
                  <button
                    onClick={() => startEdit(p)}
                    className="h-6 w-6 rounded-full bg-black/60 text-white flex items-center justify-center"
                    title="Edit caption"
                    data-testid={`button-edit-photo-${p.id}`}
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                  <button
                    onClick={() => onDelete(p.id)}
                    className="h-6 w-6 rounded-full bg-black/60 text-white flex items-center justify-center"
                    title="Delete photo"
                    data-testid={`button-delete-photo-${p.id}`}
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
                {editingId === p.id ? (
                  <div className="absolute bottom-0 left-0 right-0 bg-black/80 p-1 flex gap-1">
                    <Input
                      value={editingText}
                      onChange={(e) => setEditingText(e.target.value)}
                      placeholder={t("jobf.captionPlaceholder")}
                      className="h-7 text-xs bg-background/90"
                      data-testid={`input-caption-${p.id}`}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") { e.preventDefault(); saveEdit(p.id); }
                        if (e.key === "Escape") { e.preventDefault(); cancelEdit(); }
                      }}
                      autoFocus
                    />
                    <button
                      onClick={() => saveEdit(p.id)}
                      disabled={savingCaption}
                      className="h-7 w-7 rounded bg-primary text-primary-foreground flex items-center justify-center disabled:opacity-50"
                      title="Save"
                      data-testid={`button-save-caption-${p.id}`}
                    >
                      {savingCaption ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                    </button>
                    <button
                      onClick={cancelEdit}
                      className="h-7 w-7 rounded bg-muted text-foreground flex items-center justify-center"
                      title="Cancel"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ) : p.caption ? (
                  <div className="absolute bottom-0 left-0 right-0 bg-black/60 text-white text-[10px] px-2 py-1 truncate">
                    {p.caption}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
