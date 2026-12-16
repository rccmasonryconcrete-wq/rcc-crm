import { useEffect, useMemo, useRef, useState } from "react";
import { useRoute, useLocation, Link } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useUploadJobDocument,
  useDeleteJobDocument,
  useUploadJobPhoto,
  useDeleteJobPhoto,
  ApiError,
  type StaleWriteConflict,
} from "@workspace/api-client-react";
import { invalidateCustomerData } from "@/lib/queryInvalidation";
import { useT, getCurrentLocale, translate } from "@/lib/i18n";
import { suggestedWorkerPayout } from "@/lib/payout";
import { useSubPayoutPercent } from "@/hooks/use-sub-payout-percent";
import { PageHeader } from "@/components/layout";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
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
  Users,
  StickyNote,
  ListChecks,
} from "lucide-react";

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

interface FolderJob {
  id: number;
  title: string;
  clientId: number;
  status: string;
  jobType: string;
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
}
interface InvoiceLineItem {
  description?: string;
  quantity?: number;
  unitPrice?: number;
  total?: number;
}
interface InvoiceMilestone {
  label?: string;
  amount?: number;
  paid?: boolean;
}
interface FolderInvoice {
  id: number;
  invoiceNumber: string;
  title: string;
  status: string;
  total: number;
  balance: number;
  subtotal: number;
  taxRate: number;
  taxAmount: number;
  amountPaid: number;
  notes: string | null;
  lineItems: InvoiceLineItem[];
  paymentMilestones: InvoiceMilestone[];
  createdAt: string;
  clientId: number | null;
  clientName: string | null;
  clientEmail: string | null;
  clientPhone: string | null;
  jobId: number | null;
}
interface JobExpense {
  id: number;
  workerId: number | null;
  workerName: string | null;
  category: string;
  description: string | null;
  amount: number;
  receiptObjectPath: string | null;
  receiptDriveFileId: string | null;
  date: string | null;
  notes: string | null;
  createdAt: string;
}
interface CrewMember {
  workerId: number;
  workerName: string | null;
  isPrimary: boolean;
}
interface InvoiceFolderResponse {
  invoice: FolderInvoice;
  job: FolderJob | null;
  lead: FolderLead | null;
  estimateId: number | null;
  documents: JobDoc[];
  photos: Photo[];
  expenses: JobExpense[];
  assignedWorkers: CrewMember[];
  updatedAt: string | null;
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

const FOLDER_QUERY_KEY = (invoiceId: number) => ["invoice-folder", invoiceId] as const;

const formatCurrency = (v: number) =>
  new Intl.NumberFormat(getCurrentLocale(), { style: "currency", currency: "USD" }).format(v);

function isImage(fileType: string | null) {
  return !!fileType && fileType.startsWith("image/");
}

export default function InvoiceFolder() {
  const [, params] = useRoute<{ invoiceId: string }>("/invoices/:invoiceId/folder");
  const [, setLocation] = useLocation();
  const invoiceId = params ? Number(params.invoiceId) : NaN;
  const validId = Number.isFinite(invoiceId) && invoiceId > 0;
  const subPayoutPercent = useSubPayoutPercent();

  const t = useT();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const { data: folder, isLoading: loadingFolder, refetch: refetchFolder } =
    useQuery<InvoiceFolderResponse>({
      queryKey: FOLDER_QUERY_KEY(invoiceId),
      queryFn: () => apiFetch<InvoiceFolderResponse>(`/invoices/${invoiceId}/folder`),
      enabled: validId,
    });

  const invoice = folder?.invoice ?? null;
  const job = folder?.job ?? null;
  const lead = folder?.lead ?? null;
  const documents = folder?.documents ?? [];
  const photos = folder?.photos ?? [];
  const expenses = folder?.expenses ?? [];
  const crew = folder?.assignedWorkers ?? [];
  const expensesTotal = useMemo(
    () => expenses.reduce((s, e) => s + (Number.isFinite(e.amount) ? e.amount : 0), 0),
    [expenses],
  );

  // The invoice folder writes through the rewriting middleware, which
  // delegates to the same job rows the job folder page edits. The
  // `updatedAt` token returned here is the linked job's row token.
  const latestUpdatedAtRef = useRef<string | null>(null);
  useEffect(() => {
    if (folder?.updatedAt) latestUpdatedAtRef.current = folder.updatedAt;
  }, [folder?.updatedAt]);

  const uploadDocMutation = useUploadJobDocument();
  const deleteDocMutation = useDeleteJobDocument();
  const uploadPhotoMutation = useUploadJobPhoto();
  const deletePhotoMutation = useDeleteJobPhoto();

  const linkedJobId = job?.id ?? null;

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
  const otherDocs = useMemo(
    () =>
      documents.filter(
        (d) => !["signed-quote", "spec-sheet", "drawing", "sub-invoice", "permit"].includes(d.category),
      ),
    [documents],
  );

  const subPayoutBase = lead?.estimatedValue ?? null;
  const subPayout = subPayoutBase != null ? suggestedWorkerPayout(Number(subPayoutBase), subPayoutPercent) : null;

  function refreshAll() {
    refetchFolder();
    invalidateCustomerData(queryClient);
  }
  function notifyStaleConflict(nextUpdatedAt?: unknown) {
    if (typeof nextUpdatedAt === "string") latestUpdatedAtRef.current = nextUpdatedAt;
    toast({
      title: t("invf.folderChanged"),
      description: t("folder.staleDesc"),
      variant: "destructive",
    });
    refreshAll();
  }

  async function uploadDoc(rawFile: File, category: string) {
    if (linkedJobId == null) {
      toast({ title: t("invf.noJobYet"), description: t("invf.notLinkedCompleted"), variant: "destructive" });
      return;
    }
    if (!latestUpdatedAtRef.current) {
      toast({ title: t("invf.folderNotLoaded"), variant: "destructive" });
      return;
    }
    try {
      const file = await compressImage(rawFile);
      const result = await uploadDocMutation.mutateAsync({
        jobId: linkedJobId,
        data: {
          file,
          fileName: rawFile.name,
          category,
          expectedUpdatedAt: latestUpdatedAtRef.current,
        },
      });
      latestUpdatedAtRef.current = result.updatedAt;
      refetchFolder();
      invalidateCustomerData(queryClient);
      toast({ title: t("folder.uploaded") });
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({ title: t("folder.uploadFailed"), description: err instanceof Error ? err.message : t("folder.failed"), variant: "destructive" });
    }
  }

  async function deleteDoc(docId: number) {
    if (linkedJobId == null || !latestUpdatedAtRef.current) return;
    if (!confirm(t("folder.confirmDeleteFile"))) return;
    try {
      const result = await deleteDocMutation.mutateAsync({
        jobId: linkedJobId,
        id: docId,
        params: { expectedUpdatedAt: latestUpdatedAtRef.current },
      });
      latestUpdatedAtRef.current = result.updatedAt;
      refetchFolder();
      invalidateCustomerData(queryClient);
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({ title: t("folder.deleteFailed"), description: err instanceof Error ? err.message : t("folder.failed"), variant: "destructive" });
    }
  }

  async function replaceDoc(rawFile: File, oldDocId: number, category: string) {
    if (linkedJobId == null || !latestUpdatedAtRef.current) return;
    try {
      const file = await compressImage(rawFile);
      const uploaded = await uploadDocMutation.mutateAsync({
        jobId: linkedJobId,
        data: {
          file,
          fileName: rawFile.name,
          category,
          expectedUpdatedAt: latestUpdatedAtRef.current,
        },
      });
      latestUpdatedAtRef.current = uploaded.updatedAt;
      const deleted = await deleteDocMutation.mutateAsync({
        jobId: linkedJobId,
        id: oldDocId,
        params: { expectedUpdatedAt: latestUpdatedAtRef.current },
      });
      latestUpdatedAtRef.current = deleted.updatedAt;
      refetchFolder();
      invalidateCustomerData(queryClient);
      toast({ title: t("folder.replaced") });
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({ title: t("folder.replaceFailed"), description: err instanceof Error ? err.message : t("folder.failed"), variant: "destructive" });
    }
  }

  async function uploadPhotos(rawFiles: File[]) {
    if (linkedJobId == null || rawFiles.length === 0) return;
    if (!latestUpdatedAtRef.current) {
      toast({ title: t("invf.folderNotLoaded"), variant: "destructive" });
      return;
    }
    let succeeded = 0;
    let failed = 0;
    let staleHit = false;
    for (const rawFile of rawFiles) {
      try {
        const file = await compressImage(rawFile);
        const result = await uploadPhotoMutation.mutateAsync({
          jobId: linkedJobId,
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
            notifyStaleConflict(body.current?.updatedAt);
            staleHit = true;
            break;
          }
        }
      }
    }
    refetchFolder();
    invalidateCustomerData(queryClient);
    if (staleHit) return;
    if (succeeded > 0 && failed === 0) {
      toast({ title: succeeded === 1 ? t("folder.photoUploaded") : t("folder.photosUploaded", { n: succeeded }) });
    } else if (failed > 0) {
      toast({ title: t("folder.uploadedPartial", { succeeded, failed }), variant: "destructive" });
    }
  }

  async function updatePhotoCaption(photoId: number, caption: string): Promise<boolean> {
    if (linkedJobId == null || !latestUpdatedAtRef.current) return false;
    try {
      const res = await fetch(`${BASE}/api/invoices/${invoiceId}/photos/${photoId}`, {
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
        notifyStaleConflict(current?.updatedAt);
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
      if (typeof body.updatedAt === "string") latestUpdatedAtRef.current = body.updatedAt;
      refetchFolder();
      toast({ title: t("folder.captionSaved") });
      return true;
    } catch (err) {
      toast({ title: t("folder.captionSaveFailed"), description: err instanceof Error ? err.message : t("folder.failed"), variant: "destructive" });
      return false;
    }
  }

  async function deletePhoto(photoId: number) {
    if (linkedJobId == null || !latestUpdatedAtRef.current) return;
    if (!confirm(t("folder.confirmDeletePhoto"))) return;
    try {
      const result = await deletePhotoMutation.mutateAsync({
        jobId: linkedJobId,
        id: photoId,
        params: { expectedUpdatedAt: latestUpdatedAtRef.current },
      });
      latestUpdatedAtRef.current = result.updatedAt;
      refetchFolder();
      invalidateCustomerData(queryClient);
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.data as StaleWriteConflict | null;
        if (body?.code === "stale_write") {
          notifyStaleConflict(body.current?.updatedAt);
          return;
        }
      }
      toast({ title: t("folder.deleteFailed"), description: err instanceof Error ? err.message : t("folder.failed"), variant: "destructive" });
    }
  }

  const [viewingUrl, setViewingUrl] = useState<string | null>(null);

  if (!validId) {
    return (
      <div className="p-6">
        <p className="text-destructive">{t("invf.invalidId")}</p>
        <Link href="/invoices" className="text-primary underline">{t("invf.backToInvoices")}</Link>
      </div>
    );
  }

  if (loadingFolder || !folder || !invoice) {
    return (
      <div className="p-6 space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  const noJobLinked = linkedJobId == null;

  return (
    <div className="w-full space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="sm" onClick={() => setLocation("/invoices")} data-testid="button-back">
            <ArrowLeft className="h-4 w-4 mr-1" /> {t("btn.back")}
          </Button>
        </div>
      </div>

      <PageHeader
        title={t("invf.invoiceTitle", { number: invoice.invoiceNumber })}
        description={invoice.title}
      />

      <Card className="rounded-2xl border-border/50">
        <div className="bg-primary/5 px-5 py-3 border-b border-border/30 flex flex-wrap items-center gap-2">
          <FolderOpen className="h-5 w-5 text-primary" />
          <h2 className="font-semibold">{t("invf.folderTitle")}</h2>
          <Badge variant="outline" className="ml-2">
            {invoice.status.toUpperCase()}
          </Badge>
          {Number(invoice.balance) > 0 ? (
            <Badge variant="outline" className="text-red-700 border-red-300">
              {t("invf.balanceBadge", { amount: formatCurrency(invoice.balance) })}
            </Badge>
          ) : (
            <Badge variant="outline" className="text-green-700 border-green-300">
              {t("invf.paidInFull")}
            </Badge>
          )}
          {lead?.rccNumber && (
            <Badge variant="outline" className="text-muted-foreground">{t("folder.rccNumber", { number: lead.rccNumber })}</Badge>
          )}
        </div>
        <CardContent className="p-5 grid gap-6 md:grid-cols-2">
          <div className="space-y-2">
            <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">{t("folder.client")}</h3>
            <div className="font-medium">{invoice.clientName ?? "—"}</div>
            {lead?.company && (
              <div className="text-sm text-muted-foreground flex items-center">
                <Building2 className="h-3.5 w-3.5 mr-2 shrink-0" /> {lead.company}
              </div>
            )}
            {(job?.address || lead?.address) && (
              <div className="text-sm text-muted-foreground flex items-center">
                <MapPin className="h-3.5 w-3.5 mr-2 shrink-0" />
                {job?.address || lead?.address}
                {job?.city ? `, ${job.city}` : ""}
                {job?.state ? `, ${job.state}` : ""}
              </div>
            )}
            {(lead?.phone || invoice.clientPhone) && (
              <div className="text-sm text-muted-foreground flex items-center">
                <Phone className="h-3.5 w-3.5 mr-2 shrink-0" /> {lead?.phone || invoice.clientPhone}
              </div>
            )}
            {(lead?.email || invoice.clientEmail) && (
              <div className="text-sm text-muted-foreground flex items-center">
                <Mail className="h-3.5 w-3.5 mr-2 shrink-0" /> {lead?.email || invoice.clientEmail}
              </div>
            )}
            <div className="text-sm flex items-center pt-1">
              <DollarSign className="h-3.5 w-3.5 mr-2 shrink-0 text-green-600" />
              <span className="font-semibold">{formatCurrency(invoice.total)}</span>
              <span className="text-muted-foreground ml-2 text-xs">{t("invf.invoiceTotal")}</span>
            </div>
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">{t("folder.scopeOfWork")}</h3>
            {job?.description?.trim() ? (
              <p className="text-sm whitespace-pre-wrap text-foreground/90 min-h-[80px]">{job.description}</p>
            ) : (
              <p className="text-sm text-muted-foreground italic min-h-[80px]">
                {noJobLinked
                  ? t("invf.notLinkedJob")
                  : t("invf.noScopeLinked")}
              </p>
            )}
            {job && (job.squareFootage || job.concreteDepth || job.concreteMix) && (
              <div className="text-xs text-muted-foreground pt-2 grid grid-cols-3 gap-2">
                {job.squareFootage ? <div><span className="font-medium">{t("folder.sqFt")}</span> {job.squareFootage}</div> : <div />}
                {job.concreteDepth ? <div><span className="font-medium">{t("folder.depth")}</span> {job.concreteDepth}"</div> : <div />}
                {job.concreteMix ? <div><span className="font-medium">{t("folder.mix")}</span> {job.concreteMix}</div> : <div />}
              </div>
            )}
            {job && (
              <div className="pt-2">
                <Link href={`/jobs/${job.id}/folder`} className="text-xs text-primary hover:underline inline-flex items-center gap-1">
                  <FolderOpen className="h-3 w-3" /> {t("invf.openJobFolder")}
                </Link>
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {noJobLinked && (
        <Card className="rounded-2xl border-amber-300 bg-amber-50/40">
          <CardContent className="p-4 text-sm text-amber-800">
            {t("invf.noJobCard")}
          </CardContent>
        </Card>
      )}

      {/* Line items + totals — view of the invoice's billed work. Editing
          lives on the Invoices page dropdown; this section mirrors the
          rendered invoice so the folder can be reviewed end-to-end. */}
      <FolderSection
        icon={<ListChecks className="h-5 w-5 text-primary" />}
        title={t("invf.lineItems")}
        description={t("invf.lineItemsDesc")}
      >
        {invoice.lineItems.length === 0 ? (
          <div className="text-sm text-muted-foreground italic">{t("invf.noLineItems")}</div>
        ) : (
          <div className="overflow-x-auto -mx-5 px-5 sm:mx-0 sm:px-0">
            <table className="w-full text-sm min-w-[480px]">
              <thead className="bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="text-left px-3 py-2">{t("form.description")}</th>
                  <th className="text-right px-3 py-2 w-20">{t("folder.qty")}</th>
                  <th className="text-right px-3 py-2 w-28">{t("folder.unit")}</th>
                  <th className="text-right px-3 py-2 w-28">{t("form.total")}</th>
                </tr>
              </thead>
              <tbody>
                {invoice.lineItems.map((li, i) => (
                  <tr key={i} className="border-t border-border/40" data-testid={`row-lineitem-${i}`}>
                    <td className="px-3 py-2">{li.description ?? "—"}</td>
                    <td className="px-3 py-2 text-right">{li.quantity ?? 0}</td>
                    <td className="px-3 py-2 text-right">{li.unitPrice != null ? formatCurrency(Number(li.unitPrice)) : "—"}</td>
                    <td className="px-3 py-2 text-right font-medium">
                      {li.total != null ? formatCurrency(Number(li.total)) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="mt-4 ml-auto max-w-xs space-y-1 text-sm">
          <div className="flex justify-between"><span className="text-muted-foreground">{t("folder.subtotal")}</span><span>{formatCurrency(invoice.subtotal)}</span></div>
          {invoice.taxAmount > 0 && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">{t("folder.taxPct", { pct: (invoice.taxRate * 100).toFixed(2) })}</span>
              <span>{formatCurrency(invoice.taxAmount)}</span>
            </div>
          )}
          <div className="flex justify-between font-semibold border-t border-border/40 pt-1">
            <span>{t("form.total")}</span><span>{formatCurrency(invoice.total)}</span>
          </div>
          <div className="flex justify-between text-muted-foreground"><span>{t("folder.paid")}</span><span>{formatCurrency(invoice.amountPaid)}</span></div>
          <div className={`flex justify-between font-semibold ${invoice.balance > 0 ? "text-red-700" : "text-green-700"}`}>
            <span>{t("folder.balance")}</span><span>{formatCurrency(invoice.balance)}</span>
          </div>
        </div>
        {invoice.paymentMilestones.length > 0 && (
          <div className="mt-4 space-y-1">
            <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("folder.paymentSchedule")}</div>
            <div className="flex flex-wrap gap-2">
              {invoice.paymentMilestones.map((m, i) => (
                <Badge
                  key={i}
                  variant="outline"
                  className={m.paid ? "border-green-300 bg-green-50 text-green-700" : "border-border"}
                  data-testid={`badge-milestone-${i}`}
                >
                  {m.paid ? "✓ " : "○ "}{m.label ?? t("folder.milestone", { n: i + 1 })}
                  {m.amount != null && <span className="ml-1 opacity-70">— {formatCurrency(Number(m.amount))}</span>}
                </Badge>
              ))}
            </div>
          </div>
        )}
      </FolderSection>

      {/* Crew assigned to the originating lead — mirrors the assignment
          chip strip on the Scheduled Leads card and on job-folder.tsx. */}
      <FolderSection
        icon={<Users className="h-5 w-5 text-primary" />}
        title={t("schedule.crew")}
        description={t("invf.crewDesc")}
      >
        {crew.length === 0 ? (
          <div className="text-sm text-muted-foreground italic">{t("invf.noCrew")}</div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {crew.map((c) => (
              <Badge
                key={c.workerId}
                variant="outline"
                className={c.isPrimary ? "border-primary/40 bg-primary/10 text-primary" : ""}
                data-testid={`badge-crew-${c.workerId}`}
              >
                {c.isPrimary && <span className="mr-1">★</span>}
                {c.workerName ?? t("folder.workerNum", { id: c.workerId })}
              </Badge>
            ))}
          </div>
        )}
      </FolderSection>

      {/* Invoice notes — surfaced read-only here; edits happen on the
          Edit Invoice dialog from the invoices list. */}
      {invoice.notes && (
        <FolderSection
          icon={<StickyNote className="h-5 w-5 text-primary" />}
          title={t("common.notes")}
          description={t("invf.notesDesc")}
        >
          <p className="text-sm whitespace-pre-wrap text-foreground/90">{invoice.notes}</p>
        </FolderSection>
      )}

      {/* Expenses recorded against the linked job — sub-payouts, materials,
          fuel, etc. Same source the Job Folder reads, displayed here for
          a complete invoice-side picture without leaving the page. */}
      <FolderSection
        icon={<DollarSign className="h-5 w-5 text-primary" />}
        title={t("invf.jobExpenses")}
        description={t("invf.jobExpensesDesc")}
        actions={
          job ? (
            <Link href={`/jobs/${job.id}/folder`}>
              <Button variant="outline" size="sm" data-testid="button-manage-expenses">
                <DollarSign className="h-3.5 w-3.5 mr-1" /> {t("invf.manageInJobFolder")}
              </Button>
            </Link>
          ) : null
        }
      >
        {expenses.length === 0 ? (
          <div className="text-sm text-muted-foreground italic">{t("invf.noExpenses")}</div>
        ) : (
          <div className="space-y-2">
            <div className="overflow-x-auto -mx-5 px-5 sm:mx-0 sm:px-0">
              <table className="w-full text-sm min-w-[640px]">
                <thead className="bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="text-left px-3 py-2">{t("folder.date")}</th>
                    <th className="text-left px-3 py-2">{t("form.category")}</th>
                    <th className="text-left px-3 py-2">{t("form.description")}</th>
                    <th className="text-left px-3 py-2">{t("invf.colBy")}</th>
                    <th className="text-right px-3 py-2 w-28">{t("folder.amount")}</th>
                    <th className="px-3 py-2 w-16">{t("invf.colReceipt")}</th>
                  </tr>
                </thead>
                <tbody>
                  {expenses.map((e) => {
                    const receiptUrl = fileUrl(e.receiptDriveFileId, e.receiptObjectPath);
                    return (
                      <tr key={e.id} className="border-t border-border/40" data-testid={`row-expense-${e.id}`}>
                        <td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                          {e.date ? new Date(e.date).toLocaleDateString() : "—"}
                        </td>
                        <td className="px-3 py-2"><Badge variant="outline" className="text-[10px]">{e.category}</Badge></td>
                        <td className="px-3 py-2">{e.description ?? "—"}</td>
                        <td className="px-3 py-2 text-muted-foreground">{e.workerName ?? "—"}</td>
                        <td className="px-3 py-2 text-right font-medium">{formatCurrency(e.amount)}</td>
                        <td className="px-3 py-2 text-center">
                          {receiptUrl ? (
                            <button
                              onClick={() => setViewingUrl(receiptUrl)}
                              className="text-primary hover:underline"
                              data-testid={`button-view-receipt-${e.id}`}
                            >
                              <Eye className="h-3.5 w-3.5 inline" />
                            </button>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t border-border/60 font-semibold">
                    <td colSpan={4} className="px-3 py-2 text-right">{t("form.total")}</td>
                    <td className="px-3 py-2 text-right">{formatCurrency(expensesTotal)}</td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        )}
      </FolderSection>

      {/* Quote */}
      <FolderSection
        icon={<FileText className="h-5 w-5 text-primary" />}
        title={t("folder.quote")}
        description={t("invf.quoteDesc")}
        actions={
          folder.estimateId ? (
            <Link href={`/view-quote/${folder.estimateId}`}>
              <Button variant="outline" size="sm" data-testid="button-view-quote">
                <Eye className="h-3.5 w-3.5 mr-1" /> {t("invf.viewQuote")}
              </Button>
            </Link>
          ) : null
        }
      >
        <DocList
          docs={quoteDocs}
          loading={loadingFolder}
          category="signed-quote"
          uploadLabel={t("folder.uploadSignedQuote")}
          accept=".pdf,image/*"
          onUpload={(f) => uploadDoc(f, "signed-quote")}
          onDelete={deleteDoc}
          onReplace={(f, oldId) => replaceDoc(f, oldId, "signed-quote")}
          onView={setViewingUrl}
          uploading={uploadDocMutation.isPending}
          disabled={noJobLinked}
          emptyText={t("folder.noSignedQuote")}
        />
      </FolderSection>

      {/* Photos */}
      <FolderSection
        icon={<Camera className="h-5 w-5 text-primary" />}
        title={t("folder.photos")}
        description={t("folder.photosDesc")}
      >
        <PhotoGrid
          photos={photos}
          loading={loadingFolder}
          onUpload={uploadPhotos}
          onDelete={deletePhoto}
          onEditCaption={updatePhotoCaption}
          uploading={uploadPhotoMutation.isPending}
          disabled={noJobLinked}
          onView={setViewingUrl}
        />
      </FolderSection>

      {/* Spec sheet */}
      <FolderSection
        icon={<ClipboardList className="h-5 w-5 text-primary" />}
        title={t("folder.specSheet")}
        description={t("folder.specSheetDesc")}
      >
        <DocList
          docs={specSheetDocs}
          loading={loadingFolder}
          category="spec-sheet"
          uploadLabel={t("folder.uploadSpecSheet")}
          accept=".pdf,image/*,.doc,.docx"
          onUpload={(f) => uploadDoc(f, "spec-sheet")}
          onDelete={deleteDoc}
          onReplace={(f, oldId) => replaceDoc(f, oldId, "spec-sheet")}
          onView={setViewingUrl}
          uploading={uploadDocMutation.isPending}
          disabled={noJobLinked}
          emptyText={t("folder.noSpecSheet")}
        />
      </FolderSection>

      {/* Drawings */}
      <FolderSection
        icon={<PenLine className="h-5 w-5 text-primary" />}
        title={t("folder.drawings")}
        description={t("folder.drawingsDesc")}
      >
        <DocList
          docs={drawingDocs}
          loading={loadingFolder}
          category="drawing"
          uploadLabel={t("folder.uploadDrawing")}
          accept=".pdf,image/*"
          onUpload={(f) => uploadDoc(f, "drawing")}
          onDelete={deleteDoc}
          onReplace={(f, oldId) => replaceDoc(f, oldId, "drawing")}
          onView={setViewingUrl}
          uploading={uploadDocMutation.isPending}
          disabled={noJobLinked}
          emptyText={t("folder.noDrawings")}
        />
      </FolderSection>

      {/* Sub pricing */}
      <FolderSection
        icon={<Receipt className="h-5 w-5 text-primary" />}
        title={t("folder.subPricing")}
        description={t("invf.subPricingDesc")}
      >
        <div className="rounded-xl border bg-muted/30 p-4 mb-3">
          {subPayout != null ? (
            <div className="flex items-center justify-between">
              <div>
                <div className="text-xs text-muted-foreground uppercase tracking-wide">{t("folder.subPayout")}</div>
                <div className="text-2xl font-semibold text-green-700">{formatCurrency(subPayout)}</div>
                <div className="text-xs text-muted-foreground">
                  {t("folder.subPayoutBasis", { amount: formatCurrency(subPayoutBase as number) })}
                </div>
              </div>
              <DollarSign className="h-8 w-8 text-green-500/60" />
            </div>
          ) : (
            <div className="text-sm text-muted-foreground">
              {t("invf.noLeadValue")}
            </div>
          )}
        </div>
        <DocList
          docs={subInvoiceDocs}
          loading={loadingFolder}
          category="sub-invoice"
          uploadLabel={t("folder.uploadSubInvoice")}
          accept=".pdf,image/*"
          onUpload={(f) => uploadDoc(f, "sub-invoice")}
          onDelete={deleteDoc}
          onReplace={(f, oldId) => replaceDoc(f, oldId, "sub-invoice")}
          onView={setViewingUrl}
          uploading={uploadDocMutation.isPending}
          disabled={noJobLinked}
          emptyText={t("folder.noSubInvoices")}
        />
      </FolderSection>

      {otherDocs.length > 0 && (
        <FolderSection
          icon={<FileIcon className="h-5 w-5 text-primary" />}
          title={t("invf.otherDocs")}
          description={t("invf.otherDocsDesc")}
        >
          <DocList
            docs={otherDocs}
            loading={false}
            category="other"
            uploadLabel={t("invf.uploadDocument")}
            accept=".pdf,image/*,.doc,.docx,.xls,.xlsx,.txt,.csv"
            onUpload={(f) => uploadDoc(f, "other")}
            onDelete={deleteDoc}
            onReplace={(f, oldId) => replaceDoc(f, oldId, "other")}
            onView={setViewingUrl}
            uploading={uploadDocMutation.isPending}
            disabled={noJobLinked}
            emptyText=""
          />
        </FolderSection>
      )}

      {viewingUrl && (
        <div
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
          onClick={() => setViewingUrl(null)}
        >
          <div className="relative max-w-5xl w-full max-h-[90vh] bg-background rounded-xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <button
              onClick={() => setViewingUrl(null)}
              className="absolute top-2 right-2 z-10 h-8 w-8 rounded-full bg-background/80 flex items-center justify-center hover:bg-background"
              data-testid="button-close-viewer"
            >
              <X className="h-4 w-4" />
            </button>
            <iframe src={viewingUrl} className="w-full h-[85vh] bg-background" title={t("folder.filePreview")} />
          </div>
        </div>
      )}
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
  disabled,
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
  disabled?: boolean;
  emptyText: string;
}) {
  const t = useT();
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
          disabled={uploading || disabled}
          data-testid={`button-upload-${category}`}
        >
          {uploading ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <Upload className="h-3.5 w-3.5 mr-1" />}
          {uploadLabel}
        </Button>
      </div>

      {loading ? (
        <Skeleton className="h-20 w-full" />
      ) : docs.length === 0 ? (
        emptyText ? <div className="text-sm text-muted-foreground italic">{emptyText}</div> : null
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
                    disabled={uploading || disabled}
                    title={t("folder.replace")}
                  >
                    <Upload className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => onDelete(doc.id)}
                    disabled={disabled}
                    title={t("common.delete")}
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
  disabled,
  onView,
}: {
  photos: Photo[];
  loading: boolean;
  onUpload: (files: File[]) => void;
  onDelete: (id: number) => void;
  onEditCaption: (id: number, caption: string) => Promise<boolean>;
  uploading: boolean;
  disabled?: boolean;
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
          disabled={uploading || disabled}
          data-testid="button-upload-photo"
        >
          {uploading ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <Camera className="h-3.5 w-3.5 mr-1" />}
          {t("folder.uploadPhotos")}
        </Button>
        <span className="text-xs text-muted-foreground ml-2">
          {t("folder.multipleImagesHint")}
        </span>
      </div>
      {loading ? (
        <Skeleton className="h-32 w-full" />
      ) : photos.length === 0 ? (
        <div className="text-sm text-muted-foreground italic">{t("folder.noPhotos")}</div>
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
                    disabled={disabled}
                    className="h-6 w-6 rounded-full bg-black/60 text-white flex items-center justify-center disabled:opacity-40"
                    title={t("folder.editCaption")}
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                  <button
                    onClick={() => onDelete(p.id)}
                    disabled={disabled}
                    className="h-6 w-6 rounded-full bg-black/60 text-white flex items-center justify-center disabled:opacity-40"
                    title={t("folder.deletePhoto")}
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
                {editingId === p.id ? (
                  <div className="absolute bottom-0 left-0 right-0 bg-black/80 p-1 flex gap-1">
                    <Input
                      value={editingText}
                      onChange={(e) => setEditingText(e.target.value)}
                      placeholder={t("folder.captionPlaceholder")}
                      className="h-7 text-xs bg-background/90"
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
                      title={t("common.save")}
                    >
                      {savingCaption ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                    </button>
                    <button
                      onClick={cancelEdit}
                      className="h-7 w-7 rounded bg-muted text-foreground flex items-center justify-center"
                      title={t("common.cancel")}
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
